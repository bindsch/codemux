import { agyNoneFallback, agyThinkingOffModels } from "./agy-effort-none.js";
import { AGY_PROVIDER_ENV_OMISSIONS, agyProvider, agyProviderEnv, agyProviderSettings, withAgyServedModel, type AgyProvider } from "./agy-provider.js";
import { AGY_SPEND_EXPERIMENT_REFUSAL, agyStoppedResult, attachAgySpendMonitor, withAgyRecordedSpend } from "./agy-spend-monitor.js";
import { shadowsHermeticInstructions } from "../hermetic-shadow.js";
import { linkAccountKeychain } from "../darwin-keychain-home.js";
import { BaseAdapter, type RunContext } from "./base.js";
import { claudeLoginAdvice } from "../claude-login-advice.js";
import { canonicalSandboxBlockPath } from "../session/registry/format.js";
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AgyProbeMode } from "../agy-isolation-probe.js";
import { summarizeAgyStream } from "../agy-stream.js";
import { agyPrivateHomeEnvPrefix, sweepStaleHomes } from "./agy-homes.js";
import { AGY_CONFIG_DIR, AGY_MCP_CONFIG_NAME, agySharedStateEntries } from "./agy-shared-state.js";
import { createAgyProbeHome, ownedProbeHomes, removeAgyProbeHome } from "./agy-probe-home.js";
import { linkAgyLogin, removeRetiredAgyMirror } from "../agy-auth.js";
import { callLogPath } from "../call-log.js";
import { assertNoAgyProjectExecutionConfig } from "../project-safety.js";
import { AGY_DENIED_ACTIONS, headlessSettings } from "./agy-settings.js";
import { AGY_NO_WEB_AGENT, plantAgyNoWebAgent } from "./agy-no-web.js";
import { AGY_PLAYWRIGHT_GRANT, agyPlaywrightDenies, plantAgyPlaywrightMcpConfig } from "../agy-playwright-mcp.js";
import { agyAnswerTranscript, agyTerminalEnvelope } from "../agy-answer.js";
import { AGY_EXPERIMENT_AGENT, AgyExperimentRun } from "../agy-experiment-run.js";
import { readExperimentRunSpec } from "../experiment-mcp.js";
import { UsageRefusalError, validateWorkingDirectory } from "../validation.js";
import { agyResult } from "../result-envelope.js";
import { boundResultEnvelope, emptyUsage } from "../result-envelope/common.js";
import { agyPlainResult } from "../plain-unwrap.js";
import { withKeepEnvExemption, type SandboxOptions, type ScodeTrustLevel } from "../sandbox.js";
import { usesOperatorLogin } from "../sandbox-login-policy.js";
import type {
  AgentId,
  AutonomyLevel,
  ReasoningEffort,
  RunRequest,
  RunResult,
  AdapterCapabilities,
 LaunchIntent, NoneLaunch } from "../types.js";
import { agyLoginState, loginHome, type LoginState } from "../harness-health.js";

/** The refusal reason `--tools none` reports; the live-gate runner matches
 * the same text, so both sides build it here. */
export const agyToolsNoneRefusal = (actions: readonly string[]): string =>
  `--tools none forbids attempted actions: ${actions.join(", ")}`;

const isolationProbes = new WeakMap<RunRequest, { mode: AgyProbeMode; operatorHome?: string }>();

/** Internal entry for check's isolation diagnostics only. */
export function markAgyIsolationProbe(request: RunRequest, mode: AgyProbeMode, operatorHome?: string): void {
  // The experiment pair of the canary check carries its spec and tool
  // selection on the hermetic probe and on its control; every other probe
  // starts from a plain request.
  const experimentPair = request.experimentMcp !== undefined && (mode === "hermetic" || mode === "control");
  if (request.agent !== "agy" || !request.sandboxed || request.autonomy !== "read-only" ||
      (!experimentPair && (request.hermetic || request.tools === "none" || request.experimentMcp))) {
    throw new Error("agy isolation probes require a plain read-only scode request");
  }
  // Diagnostics write beside --cwd (round 341); without one they crash there.
  if (!request.cwd) throw new UsageRefusalError("agy isolation probes require an explicit --cwd for their diagnostics");
  isolationProbes.set(request, { mode, operatorHome });
}

/**
 * Google Antigravity CLI (`agy`), pinned against 1.2.14 and the official docs
 * (https://antigravity.google/docs/cli/overview, https://antigravity.google/docs/cli/headless).
 *
 * Flag forms matter: agy pre-parses its enum flags (`--effort`, `--mode`,
 * `--input-format`, `--output-format`) and rejects the space form (`--effort high`
 * exits 2 with "flags provided but not defined: -effort high"), so the adapter
 * always emits `--flag=value` for those, and for `--model`.
 *
 * The prompt goes on stdin, never argv: print mode's stream-json input reads one
 * NDJSON message per line, `{"event":"user","message":{"content":"<prompt>"}}`,
 * and requires stream-json output (official headless docs and the binary strings
 * "stream input \"user\" message is missing the \"message\" field" and
 * "--input-format %s requires --output-format %s", agy 1.5.3, read 2026-11-09).
 * Closing stdin after the one line ends the session after that turn, exit 0.
 *
 * An unrecognized `--mode` value only warns and continues with the default mode,
 * so this adapter never emits a value outside {plan, accept-edits}: a typo would
 * change autonomy instead of failing the launch.
 *
 * A fourth mode, `--mode auto`, exists at 1.5.3 and needs a terminal sandbox this
 * host does not provide (binary strings, read 2026-11-08); no codemux level uses
 * it. Headless low is the default mode: print mode soft-denies every tool
 * confirmation it cannot show and still exits 0, so the level needs no flag.
 */
export class AgyAdapter extends BaseAdapter {
  // The environment the adapter sees is the one its factory was handed:
  // `verify` passes only PATH so an exported override cannot
  // change its rows, and a run passes the real one.
  constructor(environment: NodeJS.ProcessEnv = process.env) {
    super(environment);
  }
  readonly id: AgentId = "agy";
  readonly binaryName = "agy";

  capabilities(): AdapterCapabilities {
    return {
      supportsNonInteractive: true,
      supportsInteractive: true,
      supportsModel: true,
      supportsAutonomy: true,
      autonomyLevels: ["read-only", "low", "medium", "high"],
      // 1.2.14's help lists low|medium|high|xhigh|max; the docs table names
      // only low/medium/high. The binary is the contract, so all five are
      // accepted and the docs gap is recorded in the ledger.
      supportsEffort: true,
      effortLevels: ["none", "low", "medium", "high", "xhigh", "max"], // none: agy-effort-none.ts
      // Every run emits the documented result envelope (status/response/
      // usage) inside its terminal stream result event; result-envelope.ts.
      supportsResultJson: true,
      // VERIFIED on the Round 11 tree with agy 1.3.3 and scode 0.6.0.
      supportsHermetic: true,
      supportsToolSelection: true,
      // The Gemini API route (agy-provider.ts); the limit: codemux's provider meter on an
      // override run, agy's own request records on its own login (agy-spend-monitor.ts).
      supportsProviderOverride: true, budgetLimit: true,
    };
  }
  override recordsBudget(): boolean { return this.meteredCommand && this.validatedProvider() === null; }
  /** Own login with --max-budget-usd: the stdout sink that keeps the limit. */
  private spendContext(request: RunRequest, context: RunContext, printOnly: boolean, homes: Array<string | undefined>): RunContext {
    return printOnly || this.validatedProvider() !== null ? context : attachAgySpendMonitor(context, request, this.getStdinInput(request)!, homes);
  }

  /** The provider override, validated (agy-provider.ts). */
  private validatedProvider(): AgyProvider | null { return agyProvider(this.environment, this.meteredCommand); }
  override getEnvOmissions(): readonly string[] { return this.validatedProvider() === null ? [] : AGY_PROVIDER_ENV_OMISSIONS; }
  override getTuiEnv(): Record<string, string> { return agyProviderEnv(this.validatedProvider()); }

  override mapAutonomy(level: AutonomyLevel): string[] {
    switch (level) {
      case "read-only":
        return ["--mode=plan"];
      case "low":
        // Default prompting. Headless turns unverifiable approvals into
        // soft denials and still exits 0, so the boundary is scode's.
        return [];
      case "medium":
        return ["--mode=accept-edits"];
      case "high":
        return ["--dangerously-skip-permissions"];
    }
  }

  override mapEffort(level: ReasoningEffort): string[] {
    return level === "none" ? [] : [`--effort=${level}`]; // `=` form; see the class comment. none: the meter's rewrite (agy-effort-none.ts)
  }
  override nativeNoneFallback(model?: string, _passthroughEnv?: readonly string[], _cwd?: string, launch?: NoneLaunch): string | null {
    const provider = this.providerOverride();
    return agyNoneFallback(model ?? provider?.model, provider !== null, launch);
  }
  override meterThinkingOffModels(request: RunRequest): readonly string[] | null {
    const provider = this.providerOverride();
    return agyThinkingOffModels(request.effort, request.model ?? provider?.model, provider !== null);
  }

  override prepareRun(request: RunRequest, sandboxTrust?: ScodeTrustLevel, sandboxOptions: SandboxOptions = {}, launch: LaunchIntent = {}): RunContext {
    const probe = isolationProbes.get(request);
    const mode = probe?.mode ?? (request.tools === "none" ? "tools" : request.hermetic ? "hermetic" : undefined);
    const operatorHome = probe?.operatorHome ?? this.environment.HOME ?? homedir();
    const printOnly = launch.printOnly === true;
    if (!request.sandboxed) return this.spendContext(request, {}, printOnly, [operatorHome]);
    const context: RunContext = { agyProbe: { mode: mode ?? "plain", diagnostic: Boolean(probe),
      operatorHome, printOnly } };
    const prepared = this.preparePrivateHome(context, operatorHome,
      !probe && !request.hermetic && request.tools !== "none", request,
      { ...sandboxOptions, trust: sandboxTrust ?? sandboxOptions.trust });
    // After preparePrivateHome returns, the share-state symlink pass has
    // finished, so the planted config cannot collide with an operator's
    // own .gemini/config entry (wx refuses a reused home loudly).
    if (request.experimentMcp !== undefined) {
      if (printOnly || !prepared.agyProbe?.home) throw new UsageRefusalError("agy experiment MCP cannot be prepared for a print-only preview");
      try {
        const experiment = new AgyExperimentRun(readExperimentRunSpec(request), request.cwd ?? process.cwd(),
          prepared.agyProbe.home, this.environment, request.prompt);
        prepared.experimentAgy = experiment;
        prepared.stdoutSink = experiment;
        prepared.experimentRecording = experiment.recordingPath;
      } catch (error) { this.cleanupRunSync(prepared, true); throw error; }
    }
    if (request.web === false && request.experimentMcp === undefined && !printOnly && prepared.agyProbe?.home) {
      try { plantAgyNoWebAgent(prepared.agyProbe.home, !probe && !request.hermetic && request.tools !== "none" ? operatorHome : null); }
      catch (error) { this.cleanupRunSync(prepared, true); throw error; }
    }
    if (request.enablePlaywrightMcp && prepared.agyProbe?.home) {
      try {
        const planted = plantAgyPlaywrightMcpConfig(prepared.agyProbe.home, {
          pathEnv: this.executionPathEnv(),
          forbiddenRoot: request.cwd ?? process.cwd(),
          printOnly, autonomy: request.autonomy,
          // A plain launch keeps the operator's own servers beside it.
          operatorConfig: join(operatorHome, AGY_CONFIG_DIR, AGY_MCP_CONFIG_NAME),
        });
        prepared.playwrightMcpCheck = planted.check;
      } catch (error) {
        // The private home exists; a refusal here must not leak it.
        if (!printOnly) this.cleanupRunSync(prepared, true);
        throw error;
      }
    }
    return this.spendContext(request, prepared, printOnly, [prepared.agyProbe?.home, operatorHome]);
  }

  /** Private homes expose the same login agy uses under the real HOME. */
  private preparePrivateHome(context: RunContext, realHome: string, shareState: boolean,
    request: RunRequest, sandboxOptions: SandboxOptions): RunContext {
    if (context.agyProbe!.printOnly) {
      context.agyProbe!.home = canonicalSandboxBlockPath(join(realHome, ".gemini", ".codemux-isolation-probes", "preview"));
      return context;
    }
    sweepStaleHomes(join(canonicalSandboxBlockPath(join(realHome, ".gemini")), ".codemux-isolation-probes"));
    const callLog = callLogPath({ HOME: realHome });
    if (callLog) removeRetiredAgyMirror(dirname(callLog));
    const home = createAgyProbeHome(context, realHome).home;
    try {
      const state = join(home, ".gemini", "antigravity-cli");
      mkdirSync(state, { recursive: true, mode: 0o700 });
      // The login is linked only when it is in use, as in a session home: on
      // the API-key route the private HOME holds no path to the operator's
      // OAuth token, so the key alone selects authentication (review round 5).
      const injectedEnv = { ...this.getEnv(), ...this.getRunEnv(request, context) };
      const policy = withKeepEnvExemption({ ...sandboxOptions, agentId: "agy" }, injectedEnv, this.providerOverrideActive());
      if (usesOperatorLogin(policy, this.buildExecutionEnv(injectedEnv, request.passthroughEnv))) {
        linkAgyLogin(home, this.environment.HOME || homedir());
      }
      // Both login routes: the API-key route gets no file token link, but its
      // HOME must still resolve a default keychain (darwin-keychain-home.ts).
      // A run's private home exists only under the sandbox, which passes
      // --no-login-store on that route: scode 0.6.11 then denies the keychain
      // services, so the key alone still selects authentication.
      linkAccountKeychain(home);
      if (shareState) {
        // A grant of this launch's own needs a private settings.json:
        // commands at medium, the Playwright server's tools when it rides.
        const playwright = request.enablePlaywrightMcp === true;
        const grants = [...(request.autonomy === "medium" ? ["command(*)"] : []), ...(playwright ? [AGY_PLAYWRIGHT_GRANT] : [])];
        // The Playwright launch owns its config directory: the planted
        // mcp_config.json must never land in the operator's own.
        if (playwright) mkdirSync(join(home, AGY_CONFIG_DIR), { recursive: true, mode: 0o700 });
        // Share entries individually; an unused token must never become a link.
        for (const entry of agySharedStateEntries(realHome, grants.length > 0, playwright)) {
          symlinkSync(entry.source, join(home, entry.relative));
        }
        if (grants.length > 0) writeFileSync(join(state, "settings.json"),
          headlessSettings(join(realHome, ".gemini/antigravity-cli/settings.json"), grants, playwright ? agyPlaywrightDenies(request.autonomy) : []), { flag: "wx", mode: 0o600 });
        return context;
      }
      if (context.agyProbe!.mode === "tools" && request.experimentMcp === undefined) writeFileSync(join(state, "settings.json"), JSON.stringify({
        permissions: { deny: AGY_DENIED_ACTIONS.map((action) => `${action}(*)`) },
      }), { mode: 0o600 });
      if (context.agyProbe!.mode === "control") {
        // Copy only the planted control channels, never the operator's configuration.
        for (const name of ["GEMINI.md", "antigravity-cli/settings.json"]) {
          const source = join(realHome, ".gemini", name);
          if (existsSync(source)) writeFileSync(join(home, ".gemini", name), readFileSync(source), { mode: 0o600 });
        }
      }
      return context;
    } catch (error) {
      // The home is registered, so cleanupRunSync owns the last attempt
      // there can be: the context never reaches the launcher, so nothing
      // else would retry or close what a failed removal keeps open
      // (review round 139).
      try { this.cleanupRunSync(context, true); }
      catch (cleanupError) {
        if (error instanceof Error) error.message += `; cleanup failed: ${String(cleanupError)}`;
      }
      throw error;
    }
  }

  /** True from the preparation of a private home until its cleanup
   * finished: a failed removal keeps the descriptors for another attempt. */
  override cleanupRetryPending(context?: RunContext): boolean {
    const owned = context ? ownedProbeHomes.get(context) : undefined;
    return super.cleanupRetryPending(context) || (owned !== undefined && owned.finished !== true);
  }

  /** `atExit` marks the process-exit backstop's call: the last attempt
   * there can be, so the validation descriptors are closed even when the
   * removal failed and the cleanup stays retryable for no one. The
   * probe home is removed only after its identity is verified. */
  override cleanupRun(context?: RunContext): void | Promise<void> {
    if (context?.experimentAgy) return context.experimentAgy.close().finally(() => this.cleanupRunSync(context));
    this.cleanupRunSync(context);
  }

  override cleanupRunSync(context?: RunContext, atExit = false): void {
    try { context?.experimentAgy?.closeSync(); } catch { /* the relay records its own failure */ }
    if (context?.printOnly) return;
    const probe = context?.agyProbe;
    if (!probe?.home) return;
    const owned = ownedProbeHomes.get(context!);
    if (probe.printOnly && !owned) return;
    if (!owned || probe.home !== owned.home || dirname(probe.home) !== owned.parent) {
      throw new Error("refusing cleanup of an unowned agy probe home");
    }
    if (owned.finished) {
      if (owned.cleanupError) throw owned.cleanupError;
      return;
    }
    removeAgyProbeHome(owned, atExit);
  }

  buildRunCommand(request: RunRequest, context?: RunContext): string[] {
    // Slash commands and skills are prompt text to codemux, not a command
    // surface, so print mode never expands them.
    const cmd = ["agy", "--disable-slash-commands"];
    const mode = isolationProbes.get(request)?.mode;

    const provider = this.validatedProvider();
    const model = request.model ?? provider?.model;
    if (model) cmd.push(`--model=${model}`);
    if (provider !== null) cmd.push(`--settings=${agyProviderSettings()}`);
    if (request.effort) {
      cmd.push(...this.mapEffort(request.effort));
    }
    // The experiment's own agent: no built-in tools in the model request
    // (src/agy-experiment-run.ts plants it in the private home). --no-web
    // starts the agent without the web tools (agy-no-web.ts).
    if (request.experimentMcp !== undefined) cmd.push(`--agent=${AGY_EXPERIMENT_AGENT}`);
    else if (request.web === false) cmd.push(`--agent=${AGY_NO_WEB_AGENT}`);
    if (mode === "tools-control") {
      cmd.push("--dangerously-skip-permissions");
    } else if (request.tools === "none") {
      cmd.push("--mode=plan");
    } else if (request.autonomy) {
      cmd.push(...this.mapAutonomy(request.autonomy));
    }
    // Every run is a stream run — the stdin prompt carrier requires it —
    // and the terminal result event carries the same envelope `--result-json`
    // re-emits with the codemux block (a plain run unwraps it back to the
    // response text, plain-unwrap.ts).
    cmd.push("--output-format=stream-json", "--input-format=stream-json");

    // Static verify builds argv without writing state (the run launcher
    // calls prepareRun first); HOME changes only after scode establishes
    // the real user's boundary.
    const home = context?.agyProbe?.home ?? context?.agyProbe?.operatorHome ??
      (request.sandboxed ? join(this.environment.HOME ?? homedir(), ".gemini/.codemux-isolation-probes/unprepared") : undefined);
    return home ? [...agyPrivateHomeEnvPrefix(home), ...cmd] : cmd;
  }

  /** The prompt as one stream-json user frame on stdin (the class
   * comment's carrier); promptInArgv's default keys on this, so the argv
   * prompt guards never apply. */
  override getStdinInput(request: RunRequest): string | null {
    return `${JSON.stringify({ event: "user", message: { content: request.prompt } })}\n`;
  }

  override getRunEnv(request: RunRequest, context?: RunContext): Record<string, string> {
    const mode = isolationProbes.get(request)?.mode;
    if ((request.hermetic || request.tools === "none" || mode === "hermetic" || mode === "tools") &&
        !context?.agyProbe?.home) {
      throw new Error("agy isolation home was not prepared before launch");
    }
    return agyProviderEnv(this.validatedProvider());
  }

  override processRunResult(result: RunResult, request: RunRequest, context?: RunContext): RunResult {
    const probe = context?.agyProbe;
    if (probe?.diagnostic && request.cwd) {
      writeFileSync(join(request.cwd, "..", "native-events.jsonl"), result.stdout, { mode: 0o600 });
      writeFileSync(join(request.cwd, "..", "native-stderr.txt"), result.stderr, { mode: 0o600 });
    }
    // The spend monitor stopped agy before its result frame: the envelope is codemux's.
    if (context?.agySpend?.stopped) return agyStoppedResult(result, request, context.agySpend.homes, context.agySpend);
    // Every run is a stream run, so every run extracts the terminal
    // envelope from its result event, which must be the last frame; an
    // absent event becomes invalid JSON-shaped output and fails there.
    // Every agent text of the run, where the stream carries it (1.5.25).
    const transcript = agyAnswerTranscript(result.stdout);
    const envelope = agyTerminalEnvelope(result.stdout, transcript);
    const summary = summarizeAgyStream(result.stdout);
    let normalized = request.resultJson
      ? agyResult({ ...result, stdout: envelope }, request, transcript)
      : agyPlainResult({ ...result, stdout: envelope });
    if (request.resultJson && context?.experimentRecording) {
      // The verified run's recording, as on every other experiment harness.
      try {
        const output = JSON.parse(normalized.stdout);
        if (output?.codemux) {
          output.codemux.recording = context.experimentRecording;
          normalized = boundResultEnvelope("agy", { ...normalized, stdout: `${JSON.stringify(output)}\n` },
            normalized.usage ?? emptyUsage(), normalized.servedModel ?? null);
        }
      } catch { /* a failed run printed no envelope to extend */ }
    }
    if (context?.sandboxLoginStoreDenied) {
      const advice = claudeLoginAdvice(!normalized.success, `${result.stderr}\n${envelope}`, true);
      if (advice) normalized = { ...normalized, stderr: `${normalized.stderr}\n${advice}\n` };
    }
    if (summary.malformed || (request.tools === "none" && summary.possibleToolActivity && !request.experimentMcp)) {
      const reason = summary.malformed ? "malformed native event stream" :
        agyToolsNoneRefusal(summary.attemptedActions);
      normalized = { ...normalized, success: false, exitCode: result.exitCode || 1,
        stderr: `${normalized.stderr}\ncodemux: agy ${reason}\n` };
    }
    // A private home shares the operator's conversation store through a
    // link, which the reader does not follow: the operator's home is next.
    const homes = [probe?.home, probe?.operatorHome, this.environment.HOME], provider = this.validatedProvider(), override = provider !== null;
    normalized = withAgyServedModel(normalized, result.stdout, request, homes, override, request.model ?? provider?.model);
    if (!override) normalized = withAgyRecordedSpend(normalized, request, result.stdout, homes, context?.agySpend);
    return { ...normalized, scanSurface: result.stdout,
      stdout: probe?.diagnostic ? result.stdout : normalized.stdout };
  }

  override validateRunRequest(request: RunRequest): void {
    super.validateRunRequest(request);
    this.validatedProvider();
    if (request.maxBudgetUsd !== undefined && request.experimentMcp !== undefined && this.recordsBudget()) throw new UsageRefusalError(AGY_SPEND_EXPERIMENT_REFUSAL);
    const isolated = request.hermetic || request.tools === "none";
    if (request.web === false && !request.sandboxed) {
      throw new UsageRefusalError("agy --no-web requires --sandbox: the agent without web tools lives in the private home only a sandboxed launch owns");
    }
    if (isolated && !request.sandboxed) {
      // The isolation boundary is scode's, not a harness flag: the launch
      // blocks the operator's real ~/.gemini and re-allows only the private
      // home. Without scode a private HOME is a claim the launch cannot
      // deliver, at any autonomy.
      throw new UsageRefusalError(
        "agy isolation requires scode (--sandbox) at every autonomy: without it the operator's real agy state stays reachable"
      );
    }
    // The Playwright carrier plants the server in the run's private probe
    // home (src/agy-playwright-mcp.ts), which only a sandboxed launch
    // mints — without scode there is no per-run channel, and the flag
    // must fail rather than silently attach nothing (the shared CLI's
    // wording, so a programmatic caller meets the same rule).
    if (request.enablePlaywrightMcp && !request.sandboxed) {
      throw new UsageRefusalError("--enable-playwright-mcp requires --sandbox");
    }
    // Inside scode the rule files are hidden instead (src/hermetic-shadow.ts).
    if ((request.hermetic || isolationProbes.get(request)?.mode === "hermetic") && !shadowsHermeticInstructions(request)) {
      if (!request.cwd) throw new UsageRefusalError("agy --hermetic requires an explicit --cwd owned by this run");
      let directory = validateWorkingDirectory(request.cwd)!;
      // --experiment-project-settings lifts the rule for the working
      // directory itself and keeps it for every directory above it
      // (validateRunRequestFor runs that gate on every path).
      while (!request.experimentProjectSettings) {
        for (const name of ["GEMINI.md", "AGENTS.md", ".agents"]) {
          const path = join(directory, name);
          if (lstatSync(path, { throwIfNoEntry: false })) {
            throw new UsageRefusalError(`agy --hermetic requires a clean working directory owned by this run; offending path: ${path}`);
          }
        }
        if (existsSync(join(directory, ".git")) || dirname(directory) === directory) break;
        directory = dirname(directory);
      }
    }
    if (!request.experimentProjectSettings) assertNoAgyProjectExecutionConfig(
      validateWorkingDirectory(request.cwd) ?? process.cwd()
    );
  }

  override validateTuiRequest(
    model?: string,
    cwd?: string,
    autonomy: AutonomyLevel = "read-only",
    effort?: ReasoningEffort,
    passthroughEnv: readonly string[] = [],
    enablePlaywrightMcp = false
  ): void {
    super.validateTuiRequest(model, cwd, autonomy, effort, passthroughEnv, enablePlaywrightMcp);
    this.validatedProvider();
    // The carrier is a run's private home; a TUI launch mints none.
    if (enablePlaywrightMcp) throw new UsageRefusalError("--enable-playwright-mcp is not available in the agy TUI: use run");
    assertNoAgyProjectExecutionConfig(
      validateWorkingDirectory(cwd) ?? process.cwd()
    );
  }

  buildTuiCommand(
    model?: string,
    autonomy?: AutonomyLevel,
    effort?: ReasoningEffort,
    _sandboxed?: boolean
  ): string[] {
    const cmd = ["agy"];
    const provider = this.validatedProvider();
    if (model ?? provider?.model) cmd.push(`--model=${model ?? provider?.model}`);
    if (provider !== null) cmd.push(`--settings=${agyProviderSettings()}`);
    if (effort) {
      cmd.push(...this.mapEffort(effort));
    }
    if (autonomy) {
      cmd.push(...this.mapAutonomy(autonomy));
    }
    return cmd;
  }

  /** The agy login read: the file token under ~/.gemini, or an API key. */
  override loginState(): LoginState {
    return agyLoginState(loginHome(this.environment), this.environment);
  }
}
