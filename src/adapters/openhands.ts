import { shadowsHermeticInstructions } from "../hermetic-shadow.js";
import { join } from "node:path";
import { BaseAdapter, type RunContext } from "./base.js";
import type { LaunchIntent } from "../types.js";
import { appendDiagnostic } from "../result-envelope.js";
import { assertNoOpenHandsProjectExecutionConfig } from "../project-safety.js";
import { UsageRefusalError, validateWorkingDirectory } from "../validation.js";
import { assertNoOpenhandsProjectSkills } from "../openhands-skills.js";
import { createOpenhandsHermeticHome } from "../openhands-hermetic.js";
import { plantOpenhandsPlaywrightMcp } from "../openhands-mcp.js";
import { openhandsStreamAction, plantOpenhandsAgentSettings } from "../openhands-agent-settings.js";
import {
  assertNoOpenhandsProjectSkillDirs, createOpenhandsPlainPersistence, openhandsHermeticLlm, openhandsNeedsSettings, openhandsRunAgentSettings, readOpenhandsStoredAgent,
  type OpenhandsRunSettings,
} from "../openhands-plain-settings.js";
import { readOpenhandsUsage } from "../result-envelope/openhands-usage.js";
import { prepareOpenhandsTuiEffort } from "../openhands-tui-effort.js";
import { writeOpenhandsTaskFile } from "../openhands-task-file.js";
import { validateOpenhandsProjectSettings } from "../openhands-project-settings.js";
import { openOpenhandsExperiment } from "../openhands-experiment-run.js";
import { withExperimentRecording } from "../experiment-chat-run.js";
import { readExperimentRunSpec } from "../experiment-mcp.js";
import { openhandsPlainResult, openhandsResult } from "../result-envelope/openhands.js";
import { withStreamScanSurface } from "../stream-marker-scan.js";
import { assertProviderCap, readProviderOverride, requireProviderOverride, type ProviderOverride } from "../provider-override.js";
import type { AgentId, AutonomyLevel, ReasoningEffort, RunRequest, RunResult, AdapterCapabilities } from "../types.js";
import { envKeyLoginState, loginHome, type LoginState } from "../harness-health.js";
import { brandStateRoot, openhandsDirs } from "../harness-state-roots.js";
import type { SandboxOptions, ScodeTrustLevel } from "../sandbox.js";
import { finalizeAll } from "../run-finalizers.js";

/**
 * OpenHands CLI (`openhands`), audited against 1.16.0.
 *
 * Non-interactive runs require `--headless`, which auto-approves every
 * action: `tui/textual_app.py` selects the NeverConfirm policy whenever
 * `--headless` is set (1.16.0, read 2026-11-08), and the parser carries
 * no tool allowlist. A headless run has no native restraint at any
 * level, so the boundary is entirely scode's. Interactive sessions
 * default to `always-ask`.
 *
 * `--llm-approve` is never emitted: it confirms only the actions an LLM
 * predicts are high-risk, which is a different mechanism from human
 * approval. `--always-approve` is the mapping for `high`.
 *
 * There is no `--model` flag. Model selection exists only through
 * `--override-with-envs`, which makes the CLI read LLM_MODEL,
 * LLM_API_KEY, and LLM_BASE_URL, the channel a provider override rides.
 */
/** The line OpenHands prints before it exits 0 without a task. */
export const OPENHANDS_NO_SETTINGS_MARKER = "Headless mode requires existing settings.";
const OPENHANDS_NO_SETTINGS_HINT =
  "codemux: openhands ran no task: headless mode requires existing settings; run `openhands` once to configure it";
const ANSI_SGR = /\u001b\[[0-9;]*m/g;

/**
 * Whether stdout is OpenHands' complete no-settings startup output: the
 * marker line, then its "Please run: ... --headless" instruction, then a
 * "Goodbye!" line, each a whole line once its color codes are removed. A
 * reply that merely quotes the marker does not match (review round 334).
 */
export function openHandsRanNoTask(stdout: string): boolean {
  const lines = stdout.split("\n").map((line) => line.replace(ANSI_SGR, "").trimEnd());
  const marker = lines.indexOf(OPENHANDS_NO_SETTINGS_MARKER);
  if (marker < 0) return false;
  const instruction = lines[marker + 1] ?? "";
  if (!instruction.startsWith("Please run:") || !instruction.includes("--headless")) return false;
  return lines.slice(marker + 2).includes("Goodbye!");
}

export class OpenHandsAdapter extends BaseAdapter {
  readonly id: AgentId = "openhands";
  readonly binaryName = "openhands";

  constructor(environment: NodeJS.ProcessEnv = process.env) {
    super(environment);
  }

  capabilities(): AdapterCapabilities {
    return {
      supportsNonInteractive: true,
      supportsInteractive: true,
      // Only via --override-with-envs; there is no model flag.
      supportsModel: true,
      supportsAutonomy: true,
      autonomyLevels: ["read-only", "low", "medium", "high"],
      // No effort flag exists at 1.16.0; the carrier is the stored
      // agent's `llm.reasoning_effort`, planted in a private persistence
      // directory (src/openhands-plain-settings.ts). Run only: a TUI
      // owns no private directory.
      supportsEffort: true,
      effortLevels: ["none", "low", "medium", "high", "xhigh"],
      supportsProviderOverride: true, budgetLimit: true, // the limit: codemux's provider meter on an override run
      // Hermetic: a private HOME closes the ~/.openhands channel
      // (src/openhands-hermetic.ts), and the clean-cwd rule closes the
      // working directory's .openhands (setup.py's HookConfig.load,
      // 1.16.0). The private home also empties the settings store, and
      // headless mode starts without settings only when env overrides
      // supply the LLM (AgentStore.load_or_create, 1.16.0), so a hermetic
      // run requires the provider override. Result JSON: `--json` with
      // `--headless` (src/result-envelope/openhands.ts).
      supportsHermetic: true,
      hermeticRequiresProviderOverride: true,
      supportsResultJson: true,
      // `--tools none` plants agent settings with no default tools and a
      // tool filter that matches nothing (src/openhands-agent-settings.ts),
      // in the private persistence directory of a hermetic or plain run.
      supportsToolSelection: true,
    };
  }

  /** The agent settings a run plants: the tool removal and the effort. */
  private runSettings(request: RunRequest): OpenhandsRunSettings {
    return { noTools: request.tools === "none", effort: request.effort };
  }

  /** The operator's persistence and conversations directories (locations.py). */
  private operatorDirs(): { persistence: string; conversations: string } {
    return openhandsDirs(this.environment, loginHome(this.environment)); // the run pins both on its argv
  }

  private hermeticLlm(): Record<string, unknown> | null { return this.validatedProvider() !== null ? null : openhandsHermeticLlm(this.operatorDirs().persistence); } // the stored `llm` block a hermetic run carries
  /** The stored agent, or a refusal. Preparation only: validation reads no operator file. */
  private plainStored(): ReturnType<typeof readOpenhandsStoredAgent> {
    const stored = readOpenhandsStoredAgent(this.operatorDirs().persistence);
    if (stored !== null || this.validatedProvider() !== null) return stored;
    throw new UsageRefusalError("openhands --tools none and --effort need stored settings or a provider override: run `openhands` once to configure it");
  }

  override mapAutonomy(level: AutonomyLevel): string[] {
    // Interactive only. `read-only`, `low`, and `medium` all leave the CLI in
    // its default always-ask mode and are separated by the scode policy that
    // each of them requires.
    return level === "high" ? ["--always-approve"] : [];
  }

  /**
   * The provider override, validated: `--override-with-envs` reads
   * LLM_BASE_URL, LLM_API_KEY and LLM_MODEL (`LLMEnvOverrides.from_env`,
   * 1.16.0), and the model string reaches litellm unchanged, so a custom
   * OpenAI-compatible endpoint needs litellm's `openai/` prefix.
   */
  private validatedProvider(): (ProviderOverride & { baseUrl: string; apiKey: string }) | null {
    const override = readProviderOverride("openhands", this.environment);
    if (override === null) return null;
    const noCapSurface =
      "OpenHands' --override-with-envs reads exactly LLM_API_KEY, LLM_BASE_URL " +
      "and LLM_MODEL (LLMEnvOverrides.from_env, agent_store.py at 1.16.0), so " +
      "no output or context cap can ride it";
    assertProviderCap("openhands", override, "maxOutputTokens", noCapSurface, this.meteredCommand);
    assertProviderCap("openhands", override, "maxContextTokens", noCapSurface, this.meteredCommand);
    return requireProviderOverride("openhands", override, [
      "baseUrl",
      "apiKey",
    ]) as ProviderOverride & { baseUrl: string; apiKey: string };
  }

  /** The LLM_MODEL value: with an override, the openai/ prefix routes to it. */
  private modelFor(model: string | undefined): string | undefined {
    const override = this.validatedProvider();
    const resolved = model ?? override?.model;
    if (resolved === undefined) {
      if (override !== null) {
        throw new UsageRefusalError(
          "openhands needs a model for the provider override; pass --model or set CODEMUX_OPENHANDS_PROVIDER_MODEL"
        );
      }
      return undefined;
    }
    if (override === null) return resolved;
    return resolved.startsWith("openai/") ? resolved : `openai/${resolved}`;
  }

  /**
   * The override key is visible to the model, and the operator is told so
   * on every launch that carries an override. OpenHands has no exclusion
   * knob: its terminals build the shell's environment from the CLI
   * process's own, and the sanitizer in between strips only
   * `SESSION_API_KEY` (`sanitized_env`, openhands.sdk at CLI 1.16.0,
   * verified 2026-10-07), so any command the model runs can read
   * `LLM_API_KEY`. The fix is disclosure plus a scoped, revocable key.
   */
  override beforeLaunch(): void {
    if (this.validatedProvider() === null) return;
    console.error(
      "openhands: provider override active — LLM_API_KEY is visible to the " +
        "model (its terminal inherits the CLI environment; OpenHands has no " +
        "exclusion knob); use a key you can revoke and scope to the endpoint"
    );
  }

  /** The environment is ignored unless --override-with-envs is passed.
   * Ambient `LLM_BASE_URL`/`LLM_API_KEY` (review round 153) are the
   * operator's own OpenHands configuration and stay in the launch
   * environment; a codemux provider override replaces them. */
  override getRunEnv(request: RunRequest): Record<string, string> {
    const override = this.validatedProvider();
    const model = this.modelFor(request.model);
    // The operator's stored key is never exported: terminal tools inherit
    // this environment (openhands-plain-settings.ts, review round 9).
    if (override === null) return model ? { LLM_MODEL: model } : {};
    return {
      LLM_BASE_URL: override.baseUrl,
      LLM_API_KEY: override.apiKey,
      ...(model ? { LLM_MODEL: model } : {}),
    };
  }

  override getTuiEnv(model?: string): Record<string, string> {
    const override = this.validatedProvider();
    const resolved = this.modelFor(model);
    if (override === null) {
      return resolved ? { LLM_MODEL: resolved } : {};
    }
    return {
      LLM_BASE_URL: override.baseUrl,
      LLM_API_KEY: override.apiKey,
      ...(resolved ? { LLM_MODEL: resolved } : {}),
    };
  }

  buildRunCommand(request: RunRequest, context?: RunContext): string[] {
    const cmd: string[] = [];
    // HOME is assigned inside the sandbox command, never the run
    // environment: scode derives its policy from the real home
    // (src/openhands-hermetic.ts). A static preview (verify) passes no
    // context and gets a placeholder path naming no real directory.
    const home = this.ownHome(request, context) ?? (request.hermetic
      ? join(loginHome(this.environment), ".openhands", ".codemux-hermetic", "unprepared") : undefined);
    if (home !== undefined) {
      // The persistence dir is env-relocatable (locations.py), so both
      // variables are pinned to the private home: no ambient value can
      // steer the run back at real state.
      cmd.push("env", `HOME=${home}`, `OPENHANDS_PERSISTENCE_DIR=${join(home, ".openhands")}`,
        `OPENHANDS_CONVERSATIONS_DIR=${join(home, ".openhands", "conversations")}`);
    }
    // A check's experiment control is not a plain run: its settings are in the scratch home.
    const plain = home === undefined && request.experimentMcp === undefined && openhandsNeedsSettings(this.runSettings(request));
    if (plain) {
      const dirs = this.operatorDirs();
      const own = context?.openhandsPlainPersistence ?? { home: request.tools === "none" ? join(dirs.persistence, ".codemux-run", "unprepared") : undefined,
        dir: join(dirs.persistence, ".codemux-run", "unprepared", ".openhands") };
      // A run without tools also gets a private HOME: skills load from HOME.
      cmd.push("env", ...(own.home !== undefined ? [`HOME=${own.home}`] : []), `OPENHANDS_PERSISTENCE_DIR=${own.dir}`,
        `OPENHANDS_CONVERSATIONS_DIR=${dirs.conversations}`);
    }
    // --headless is mandatory for non-interactive use and auto-approves on its
    // own, so no autonomy flag is added here: it would be redundant at `high`
    // and misleading at every other level.
    cmd.push("openhands", "--headless");

    // A resolved model exists only through the environment, so the flag
    // rides along whenever there is one. Without a model the flag is
    // absent and OpenHands reads its stored config only (review round
    // 153). A hermetic run always carries the override. A plain run with
    // settings of its own reads its key from the private file, so it
    // needs no flag (openhands-plain-settings.ts).
    if (this.modelFor(request.model) || request.hermetic || this.ownRouteLocal() !== undefined) {
      cmd.push("--override-with-envs");
    }

    // 1.16.0 entrypoint.py: json_mode = args.json and args.headless; the
    // JSONL event stream replaces the rich UI output. Plain runs ride it
    // too (lane AN1): the answer is assembled from every agent text event
    // and printed in place of the rich UI's text.
    cmd.push("--json");

    // 1.16.0 has no stdin transport; the task is a file via -f on every
    // launch (prepareRun wrote it), with the argv `--task` spelling as
    // the static-preview fallback (no context, nothing spawned).
    if (context?.openhandsTaskFile !== undefined) {
      cmd.push("--file", context.openhandsTaskFile.path);
    } else {
      cmd.push("--task", request.prompt);
    }
    return cmd;
  }

  /** The home a launch owns whole: a hermetic run's private home, or the
   * scratch home of a check's experiment control, where prepareRun planted
   * the relay and the tool filter. Undefined on every other run. */
  private ownHome(request: RunRequest, context?: RunContext): string | undefined {
    if (request.hermetic) return context?.openhandsHermeticHome?.home;
    return request.experimentMcp !== undefined ? request.checkControlHome : undefined;
  }

  /** The real openhands directory the private home's parent lives under. */
  private realOpenhandsDir(): string {
    return brandStateRoot("openhands", loginHome(this.environment));
  }

  override prepareRun(request: RunRequest, _sandboxTrust?: ScodeTrustLevel, _sandboxOptions?: SandboxOptions, launch: LaunchIntent = {}): RunContext {
    if (request.experimentMcp !== undefined && launch.printOnly) throw new UsageRefusalError("OpenHands experiment MCP cannot be prepared for a print-only preview");
    const upstream = request.experimentMcp === undefined ? null : this.validatedProvider();
    // Every launch carries its prompt in a task file (--file): openhands has no
    // stdin transport, and argv would bound the prompt (src/openhands-task-file.ts).
    const taskFile = writeOpenhandsTaskFile(this.realOpenhandsDir(), request.prompt, launch.printOnly);
    const settings = this.runSettings(request);
    // The server file and tool filter live in the persistence directory:
    // the private home's, or on a check's planted control its scratch home's.
    const experiment = (persistenceDir: string): RunContext => openOpenhandsExperiment({ spec: readExperimentRunSpec(request), cwd: request.cwd ?? process.cwd(),
      environment: this.environment, routeKey: this.meterRouteKey(), upstream: upstream!.baseUrl, model: this.modelFor(request.model) ?? "codemux-placeholder", persistenceDir });
    if (!request.hermetic) {
      if (request.experimentMcp === undefined && !openhandsNeedsSettings(settings)) return { openhandsTaskFile: taskFile };
      try {
        if (request.experimentMcp !== undefined) {
          if (upstream === null || request.checkControlHome === undefined) throw new UsageRefusalError("openhands --experiment-mcp requires --hermetic and the provider override");
          return { openhandsTaskFile: taskFile, ...experiment(join(request.checkControlHome, ".openhands")) };
        }
        const dirs = this.operatorDirs(), stored = this.plainStored();
        return { openhandsTaskFile: taskFile, openhandsPlainPersistence: createOpenhandsPlainPersistence(dirs.persistence,
          dirs.conversations, stored, this.modelFor(request.model) ?? "codemux-placeholder", settings, launch.printOnly, this.validatedProvider() !== null) };
      } catch (error) { taskFile.finalize(); throw error; }
    }
    // Rechecked here, not only in validateRunRequest: without an override or a stored LLM the headless gate fails, and prepareRun creates disk state.
    if (this.validatedProvider() === null && this.hermeticLlm() === null) {
      taskFile.finalize();
      throw new UsageRefusalError("openhands --hermetic requires the provider override or stored settings: the private home carries the stored llm block, and none is stored (set CODEMUX_OPENHANDS_PROVIDER_BASE_URL and CODEMUX_OPENHANDS_PROVIDER_API_KEY, or run `openhands` once to configure it)");
    }
    if (request.cwd === undefined && !shadowsHermeticInstructions(request)) {
      taskFile.finalize();
      throw new UsageRefusalError("openhands --hermetic requires an explicit --cwd owned by this run");
    }
    const hermeticHome = createOpenhandsHermeticHome(this.realOpenhandsDir(), launch.printOnly);
    const context: RunContext = { openhandsTaskFile: taskFile, openhandsHermeticHome: hermeticHome };
    // The private persistence dir carries the stored LLM, the tool removal and the trust-checked Playwright server.
    try {
      const persistence = join(hermeticHome.home, ".openhands");
      if (request.experimentMcp !== undefined) return { ...context, ...experiment(persistence) };
      const own = this.hermeticLlm();
      if ((own !== null || openhandsNeedsSettings(settings)) && !launch.printOnly) {
        plantOpenhandsAgentSettings(persistence, openhandsRunAgentSettings(own, this.modelFor(request.model) ?? "codemux-placeholder", settings));
      }
      if (request.enablePlaywrightMcp) {
        context.playwrightMcpCheck = plantOpenhandsPlaywrightMcp(persistence,
          { pathEnv: this.executionPathEnv(), forbiddenRoot: this.executionWorkingDirectory(request), printOnly: launch.printOnly, autonomy: request.autonomy }).check;
      }
    } catch (error) {
      try { finalizeAll(null, [() => hermeticHome.finalize(), () => taskFile.finalize()]); } catch { /* The preparation error is the one reported. */ }
      throw error;
    }
    return context;
  }

  override cleanupRun(context?: RunContext): void | Promise<void> {
    if (context?.experimentChat) return context.experimentChat.close().finally(() => this.cleanupRunSync(context));
    this.cleanupRunSync(context);
  }

  override cleanupRunSync(context?: RunContext): void {
    try { context?.experimentChat?.closeSync(); }
    finally {
      try { context?.openhandsHermeticHome?.finalize(); }
      finally { try { context?.openhandsPlainPersistence?.finalize(); }
        finally { context?.openhandsTaskFile?.finalize(); } }
    }
  }

  /** The prompt never rides argv on a launch: it travels in the task
   * file prepareRun owns, so the shared argv rules (the NUL refusal and
   * the argv byte bound) do not apply. A static preview (verify) builds
   * no context and falls back to `--task` in buildRunCommand — it never
   * spawns, so the argv it prints is advisory. */
  override promptInArgv(_request: RunRequest): boolean {
    return false;
  }

  override getStdinInput(_request: RunRequest): string | null {
    return null;
  }

  /**
   * OpenHands 1.16 without stored settings prints "Headless mode requires
   * existing settings." and exits 0 without running the task (live
   * matrix, 2026-11-07). That is reported as a failed run with exit 1,
   * and only on the complete startup output (openHandsRanNoTask).
   */
  override processRunResult(result: RunResult, request: RunRequest, context?: RunContext): RunResult {
    // Token usage: the conversation's saved state (openhands-usage.ts).
    const home = this.ownHome(request, context);
    const usage = readOpenhandsUsage(result.stdout, home !== undefined ? join(home, ".openhands", "conversations") : this.operatorDirs().conversations);
    if (context?.experimentChat) {
      // The probe server's tool is the run's point; the capture checked the tool list.
      const finished = request.resultJson ? openhandsResult(result, request, usage) : openhandsPlainResult(result, usage) ?? { ...result, reply: "" };
      return withStreamScanSurface(withExperimentRecording(finished, request, context.experimentChat.recordingPath), `${result.stdout}\n${context.experimentChat.scanSurface}`, undefined);
    }
    // Both result paths replace the --json event stream with the answer,
    // and the parser reads agent text alone; the hermetic check scans the
    // whole stream, tool observations included (stream-marker-scan.ts).
    // An action in a `--tools none` stream means the removal did not hold: the run
    // fails. Applied to the finished result, so `--result-json` still gets the envelope.
    const action = request.tools === "none" ? openhandsStreamAction(result.stdout) : null;
    const failing = (finished: RunResult): RunResult => action === null ? finished : { ...finished, success: false,
      exitCode: finished.exitCode || 1,
      stderr: appendDiagnostic(finished.stderr, `codemux: openhands ran the action ${action} in a --tools none run`) };
    if (request.resultJson) return withStreamScanSurface(failing(openhandsResult(result, request, usage)), result.stdout, undefined);
    if (action !== null) {
      return withStreamScanSurface(failing(openhandsPlainResult(result, usage) ?? { ...result, stdout: "", reply: "" }), result.stdout, undefined);
    }
    if (result.exitCode !== 0 || !openHandsRanNoTask(result.stdout)) {
      return withStreamScanSurface(openhandsPlainResult(result, usage) ?? { ...result, reply: "" }, result.stdout, undefined);
    }
    return {
      ...result,
      success: false,
      exitCode: 1,
      stderr: appendDiagnostic(result.stderr, OPENHANDS_NO_SETTINGS_HINT),
    };
  }

  override validateRunRequest(request: RunRequest): void {
    super.validateRunRequest(request);
    const workdir = validateWorkingDirectory(request.cwd) ?? process.cwd();
    // The project-settings mode loads the working directory's .openhands
    // on purpose, so the plain-run guard against project execution
    // config does not apply to it; every other run keeps the guard. The
    // shared agent gate passes openhands (PROJECT_SETTINGS_AGENTS) and
    // the shared request validator dispatches to this arm's validator
    // (src/openhands-project-settings.ts).
    if (request.experimentProjectSettings) {
      validateOpenhandsProjectSettings({
        agent: "openhands",
        hermetic: request.hermetic === true,
        autonomy: request.autonomy ?? "read-only",
        sandbox: request.sandboxed === true,
        cwd: workdir,
        tools: request.tools,
        experimentMcp: request.experimentMcp,
        passthroughEnv: request.passthroughEnv,
      });
    } else {
      assertNoOpenHandsProjectExecutionConfig(workdir);
    }
    // The only per-run MCP channel is the private persistence dir a
    // hermetic run owns (src/openhands-mcp.ts): a plain run shares the
    // operator's, and planting there would outlive the run, so the flag
    // is refused instead of silently attaching nothing.
    if (request.enablePlaywrightMcp && !request.hermetic) {
      throw new UsageRefusalError(
        "openhands --enable-playwright-mcp requires --hermetic: openhands resolves MCP servers only from its persistence dir, and only a hermetic run owns a private one"
      );
    }
    // A skill would attach a tool to a run without tools (openhands-plain-settings.ts).
    if (request.tools === "none" && !request.hermetic) assertNoOpenhandsProjectSkillDirs(workdir);
    // Fail before launch on a half-configured override, and surface the
    // model requirement early: the CLI's stored default model would hit the
    // custom endpoint and fail opaquely.
    this.modelFor(request.model);
    if (request.hermetic) {
      if (this.validatedProvider() === null && this.hermeticLlm() === null) {
        throw new UsageRefusalError(
          "openhands --hermetic requires the provider override or stored settings: the private home carries the stored llm block, and none is stored (set CODEMUX_OPENHANDS_PROVIDER_BASE_URL and CODEMUX_OPENHANDS_PROVIDER_API_KEY, or run `openhands` once to configure it)"
        );
      }
      // Inside scode the project files are hidden instead (src/hermetic-shadow.ts).
      const shadowed = shadowsHermeticInstructions(request);
      if (request.cwd === undefined && !shadowed) {
        throw new UsageRefusalError("openhands --hermetic requires an explicit --cwd owned by this run");
      }
      // The workspace channels the private HOME cannot close: project
      // hooks, skills and instruction files (src/openhands-skills.ts).
      // The project-settings mode is the exception — loading the
      // project's own configuration is its whole point.
      if (!request.experimentProjectSettings && !shadowed) assertNoOpenhandsProjectSkills(validateWorkingDirectory(request.cwd)!);
    }
  }

  override validateTuiRequest(model?: string, cwd?: string, autonomy: AutonomyLevel = "read-only",
    effort?: ReasoningEffort, passthroughEnv: readonly string[] = [], enablePlaywrightMcp = false): void {
    super.validateTuiRequest(model, cwd, autonomy, effort, passthroughEnv, enablePlaywrightMcp);
    // The carrier is a hermetic run's private persistence dir; a TUI owns none.
    if (enablePlaywrightMcp) throw new UsageRefusalError("--enable-playwright-mcp is not available in the openhands TUI: use run --hermetic");
    assertNoOpenHandsProjectExecutionConfig(
      validateWorkingDirectory(cwd) ?? process.cwd()
    );
    this.modelFor(model);
  }

  /** An effort level rides a private persistence directory (openhands-tui-effort.ts). */
  override prepareTuiEnvironment(model?: string, _autonomy?: AutonomyLevel, effort?: ReasoningEffort,
    _sandboxed?: boolean, _passthroughEnv?: readonly string[], printOnly = false) {
    const env = this.getTuiEnv(model);
    if (effort === undefined) return { env, finalize: () => {} };
    const own = prepareOpenhandsTuiEffort(this.operatorDirs(), effort, this.modelFor(model), this.validatedProvider() !== null, printOnly);
    return { env: { ...env, ...own.env }, finalize: own.finalize };
  }

  buildTuiCommand(model?: string, autonomy?: AutonomyLevel, _effort?: ReasoningEffort): string[] {
    const cmd = ["openhands"];
    // An effort launch reads its key from the private settings file and needs no flag.
    if (this.modelFor(model) || this.ownRouteLocal() !== undefined) cmd.push("--override-with-envs");
    if (autonomy) cmd.push(...this.mapAutonomy(autonomy));
    return cmd;
  }

  /** The openhands login read: a credential variable in the environment. */
  override loginState(): LoginState {
    return envKeyLoginState(this.id, this.environment);
  }
}
