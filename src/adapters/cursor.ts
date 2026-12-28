import { existsSync } from "node:fs";
import { join } from "node:path";
import { withStreamScanSurface } from "../stream-marker-scan.js";
import { BaseAdapter, type RunContext } from "./base.js";
import { assertNoCursorProjectExecutionConfig, assertNoCursorProjectHooksOrServers } from "../project-safety.js";
import { cursorProjectSettingsRequest, validateCursorProjectSettings } from "../cursor-project-settings.js";
import { appendDiagnostic } from "../result-envelope.js";
import { readProviderOverride } from "../provider-override.js";
import { CURSOR_PROVIDER_REFUSAL } from "../cursor-provider-limitation.js";
import { assertProviderCap } from "../provider-override.js";
import { cursorResult, cursorStreamFailure, parseCursorResultEnvelope } from "../result-envelope/cursor.js";
import { UsageRefusalError, validateWorkingDirectory } from "../validation.js";
import type {
  AdapterCapabilities,
  AgentId,
  AutonomyLevel,
  ReasoningEffort,
  RunRequest,
  RunResult,
} from "../types.js";
import { fileStoreLoginState, loginHome, type LoginState } from "../harness-health.js";
import { brandStateRoot } from "../harness-state-roots.js";
import { CURSOR_MCP_CONFIG_ENV, writeCursorPlaywrightMcp } from "../cursor-mcp.js";
import { preparePlaywrightSocketDir } from "../playwright-sandbox.js";
import { CURSOR_EFFORT_LEVELS, cursorEffortModel, cursorNoneFallback } from "../cursor-effort.js";
import { assertCursorBudgetModel, attachCursorSpendMonitor, cursorStoppedResult, withCursorRecord } from "./cursor-spend.js";
import type { LaunchIntent } from "../types.js";
import { createCursorHermeticHome, cursorHomeAssignments, cursorHermeticLoginEnv, cursorPreviewHome, cursorPrivateStateRoot, withholdCursorLoginStore } from "../cursor-hermetic.js";
import { assertCursorHermeticRequest } from "../cursor-hermetic-rules.js";
import { cursorOperatorRules } from "../cursor-operator-rules.js";
import { cursorAutonomyArgs, cursorAutonomyFacts, cursorNativeAutonomyArgs, cursorRunArgs } from "../cursor-run-command.js";
import { CursorExperimentRun, cursorExperimentResult } from "../cursor-experiment-run.js";
import { readExperimentRunSpec } from "../experiment-mcp.js";
import type { SandboxOptions, ScodeTrustLevel } from "../sandbox.js";
import { cursorAutoReviewStop } from "../cursor-auto-review.js";
import type { StderrStopRule } from "../process-stderr-stop.js";

/**
 * The explicit opt-in for the desktop `cursor agent` entry point: the
 * variable must be set to `cursor` in codemux's environment AND the name
 * must be passed through (`--pass-env CODEMUX_CURSOR_ENTRY`). The passthrough
 * is the authorization: it is argv the operator typed, not something a
 * repository, shell profile, or direnv can inject, and without it the
 * desktop entry is refused at launch validation -- before the version gate
 * could execute anything -- even when the variable itself is set.
 */
export const CURSOR_ENTRY_ENV = "CODEMUX_CURSOR_ENTRY";
const CREDENTIAL_STORE_ENV = "AGENT_CLI_CREDENTIAL_STORE";
// The sandbox cannot reach the macOS Keychain, so the login must land in
// the file store the sandbox reads: the hint names that spelling.
const AUTHENTICATION_HINT = "codemux: cursor reported authentication required; the sandbox cannot reach the macOS Keychain login, " +
  "so log in with the file store (AGENT_CLI_CREDENTIAL_STORE=file cursor-agent login), " +
  "or pass an API key or auth token";

/**
 * One of the entries a launch may run. The standalone `cursor-agent` wins
 * (the name Cursor's installer lays down and scode's known-harness list
 * carries), then the `agent` alias, kept as a fallback only: scode 0.6.0
 * dropped that name, so a sandboxed launch of it warns. The desktop
 * `cursor agent` subcommand is outside that chain: the Cursor.app 3.23.12
 * launcher may download and run the installer or `cursor-agent update`
 * before exec-ing `~/.local/bin/cursor-agent`, outside any sandbox. It
 * runs only under the CURSOR_ENTRY_ENV opt-in; the trust check then
 * applies to the `cursor` binary, and the version gate probes
 * `cursor agent --version` only inside the launch path, never in
 * `isAvailable`, `list`, `doctor`, `verify`, or the contract suite. The
 * flag surface is the same for every entry; the entry decides the argv
 * prefix and the name the gate and trust check resolve.
 */
interface CursorEntry {
  readonly name: "cursor" | "agent" | "cursor-agent";
  readonly prefix: readonly string[];
}

const STANDALONE_ENTRY: CursorEntry = {
  name: "cursor-agent",
  prefix: ["cursor-agent"],
};
const DESKTOP_ENTRY: CursorEntry = {
  name: "cursor",
  prefix: ["cursor", "agent"],
};
const AGENT_ALIAS_ENTRY: CursorEntry = { name: "agent", prefix: ["agent"] };

export class CursorAdapter extends BaseAdapter {
  readonly id: AgentId = "cursor";

  private readonly cursorBinary: string | null;
  private readonly agentBinary: string | null;
  private readonly standaloneBinary: string | null;
  private readonly desktopOptIn: boolean;
  private readonly credentialFile: string | null;

  constructor(
    findBinary: ((name: string) => string | null) | undefined = undefined,
    env: Record<string, string | undefined> = process.env
  ) {
    super(env);
    findBinary ??= (name) => Bun.which(name, { PATH: env.PATH ?? "" });
    this.cursorBinary = findBinary("cursor");
    this.agentBinary = findBinary("agent");
    this.standaloneBinary = findBinary("cursor-agent");
    this.desktopOptIn = env[CURSOR_ENTRY_ENV] === "cursor";
    // Static checks omit HOME and skip file-store selection.
    this.credentialFile = env.HOME === undefined ? null : join(env.HOME, ".cursor", "auth.json");
  }

  get binaryName(): string {
    return this.entry().name;
  }

  private entry(): CursorEntry {
    // The opt-in selects the desktop entry outright, standalone builds
    // included: an operator who set it asked for the wrapper's entry, not
    // the binary the wrapper would forward to. When the opt-in names a
    // `cursor` that does not resolve, the default chain answers instead.
    if (this.desktopOptIn && this.cursorBinary !== null) {
      return DESKTOP_ENTRY;
    }
    if (this.standaloneBinary !== null) return STANDALONE_ENTRY;
    if (this.agentBinary !== null) return AGENT_ALIAS_ENTRY;
    // The name the "harness not found" error reports.
    return STANDALONE_ENTRY;
  }

  override isAvailable(): boolean {
    // Spawn-free: `list`, `doctor`, and `verify` ask this for every adapter
    // and must not launch anything. The desktop `cursor` counts as installed
    // only under the opt-in; without it a desktop-only machine reports
    // cursor as not installed, exactly as before the desktop entry existed.
    return (
      this.standaloneBinary !== null ||
      this.agentBinary !== null ||
      (this.desktopOptIn && this.cursorBinary !== null)
    );
  }

  capabilities(): AdapterCapabilities {
    return {
      supportsNonInteractive: true,
      supportsInteractive: true,
      supportsModel: true,
      supportsAutonomy: true,
      autonomyLevels: ["read-only", "low", "medium", "high"],
      // The effort rides the model id (src/cursor-effort.ts): the account
      // lists one id per tier, and an id it does not offer ends the run
      // before any request. The bracket overrides of the --model help are
      // not used: an invalid combination falls back without an error.
      supportsEffort: true,
      effortLevels: [...CURSOR_EFFORT_LEVELS],
      // Hermetic: a private HOME closes every user-level channel, and the
      // saved session token rides the environment (src/cursor-hermetic.ts).
      supportsHermetic: true,
      supportsResultJson: true,
      // `--allowed-tools <tool>` is an allowlist validated against the
      // proto's tool names: an unknown or renamed name aborts with exit 1
      // before any run, so `reflect_tool_call` (a no-op answer tool in
      // the 2026.11.05 descriptor, "|32 reflect_tool_call #25 tool") is a
      // fail-closed `--tools none` carrier.
      supportsToolSelection: true,
      supportsProviderOverride: false,
      // The limit: codemux's own monitor on the run's usage frames, at list prices (cursor-spend.ts).
      budgetLimit: true,
    };
  }
  override recordsBudget(): boolean { return this.meteredCommand; }
  override nativeNoneFallback(model?: string): string | null { return cursorNoneFallback(model); }

  /**
   * Refuse provider overrides before launch. Both token caps also lack
   * a carrier: the model string's bracket
   * overrides carry `context`, `effort` and `fast` only — no output or
   * context cap key — and their values are server-defined per model with
   * a silent fallback on invalid combinations (the effort evidence
   * above), so no cap can ride the override verifiably.
   */
  private validatedProvider(): null {
    const override = readProviderOverride("cursor", this.environment);
    if (override === null) return null;
    const noCapSurface =
      "cursor 2026.11.05 carries no token-budget surface: the model string's bracket " +
      "overrides accept context, effort and fast only, and an invalid combination is " +
      "silently dropped server-side, so no cap can ride the override";
    assertProviderCap("cursor", override, "maxOutputTokens", noCapSurface);
    assertProviderCap("cursor", override, "maxContextTokens", noCapSurface);
    throw new UsageRefusalError(CURSOR_PROVIDER_REFUSAL);
  }

  override assertNoUnsupportedProviderOverride(): void {
    this.validatedProvider();
  }

  /** Validate the environment even when the request supplies a model.
   * With an effort, the id that carries the tier (src/cursor-effort.ts). */
  private modelFor(model: string | undefined, effort?: ReasoningEffort): string | undefined {
    this.validatedProvider();
    return cursorEffortModel(model, effort);
  }

  override mapAutonomy(level: AutonomyLevel): string[] {
    // Low builds no flag because the default state IS low: in --print with
    // neither --force ("Force allow commands unless explicitly denied")
    // nor --auto-review, a command that needs approval is rejected
    // ("User Rejected"; headless asks are skipped — "Questions skipped in
    // headless mode" — and "Switch mode requires approval",
    // cursor-agent 2026.11.05 index.js/1706.index.js, read 2026-11-08).
    // Read-only and low add --force with a tool allowlist, which is what
    // approves the web tools on a headless run (src/cursor-run-command.ts).
    return cursorAutonomyArgs(level);
  }

  /** Medium rides `--auto-review`, which Cursor may refuse after launch
   * and replace with Allowlist: stop that run (src/cursor-auto-review.ts). */
  override stderrStopRule(request: RunRequest): StderrStopRule | undefined {
    return cursorAutoReviewStop(request.autonomy, request.model);
  }

  /**
   * The desktop entry runs only when the operator named the opt-in on the
   * command line. The variable being set is not enough, however it was
   * populated: a shell profile or repository-controlled environment must not
   * turn codemux into something that executes an installer-capable wrapper,
   * so a launch whose request did not pass the name through is refused with
   * both fixes named rather than silently falling back. Launch validation
   * runs before the version gate on every launch path, so this refusal also
   * precedes the gate's `cursor agent --version` probe -- the wrapper cannot
   * execute against an invocation the operator did not authorize. Static
   * diagnostics never see the refusal at all: verify constructs its
   * adapters against a PATH-only environment view (see
   * staticWiringEnv in src/verify.ts), so the desktop entry is not even
   * selected there and an exported variable cannot fail a wiring check.
   */
  private assertDesktopEntryAuthorized(
    passthroughEnv: readonly string[] = []
  ): void {
    if (this.entry().name !== "cursor") return;
    if (passthroughEnv.includes(CURSOR_ENTRY_ENV)) return;
    // A caller mistake (the missing --pass-env opt-in), so the 64 every
    // other pre-launch refusal of this class carries — a plain Error here
    // read as a launch failure (exit 1) to any script following the docs.
    throw new UsageRefusalError(
      `CODEMUX_CURSOR_ENTRY=cursor selects Cursor's desktop entry, whose wrapper may install or ` +
        `update the agent on first use; codemux runs it only when the operator names it: ` +
        `add --pass-env ${CURSOR_ENTRY_ENV}, or unset ${CURSOR_ENTRY_ENV} to use the standalone entries`
    );
  }

  buildRunCommand(request: RunRequest, context?: RunContext): string[] {
    return [
      // A static preview (verify) passes no context and prints a placeholder.
      ...(request.hermetic || context?.experimentCursor ? cursorHomeAssignments(context?.cursorHermeticHome?.home ?? cursorPreviewHome(this.realCursorDir())) : []),
      ...this.entry().prefix,
      ...cursorRunArgs(request, this.modelFor(request.model, request.effort),
        request.autonomy ? cursorAutonomyArgs(request.autonomy, { ...cursorAutonomyFacts(request), operatorRules: request.autonomy === "low" && !request.hermetic && cursorOperatorRules(this.realCursorDir(), request.cwd ?? process.cwd()) }) : [], context?.experimentCursor !== undefined),
    ];
  }

  override prepareRun(request: RunRequest, _trust?: ScodeTrustLevel, sandbox?: SandboxOptions, launch: LaunchIntent = {}): RunContext {
    const context: RunContext = {};
    // An experiment's control run is not hermetic, and still needs the
    // private home: it is the only place a server file for one run can live.
    const experiment = request.experimentMcp ? readExperimentRunSpec(request) : undefined;
    if (experiment && launch.printOnly) throw new UsageRefusalError("Cursor experiment MCP cannot be prepared for a print-only preview");
    if (request.hermetic || experiment) {
      if (!launch.printOnly) cursorHermeticLoginEnv({ home: "", finalize: () => {} }, this.realCursorDir(), this.environment);
      withholdCursorLoginStore(sandbox);
      context.cursorHermeticHome = createCursorHermeticHome(this.realCursorDir(), launch.printOnly);
    }
    if (request.enablePlaywrightMcp) {
      // The socket directory first: its grant rides the sandbox options,
      // and the server file names it (src/playwright-sandbox.ts).
      context.playwrightSocketDir = preparePlaywrightSocketDir(request, sandbox, launch.printOnly);
      try {
        const cwd = this.executionWorkingDirectory(request);
        context.cursorMcpConfig = writeCursorPlaywrightMcp(this.realCursorDir(),
          { pathEnv: this.executionPathEnv(), forbiddenRoot: cwd, cwd, printOnly: launch.printOnly, autonomy: request.autonomy,
            socketDir: context.playwrightSocketDir?.path });
        context.playwrightMcpCheck = context.cursorMcpConfig.check;
      } catch (error) { this.cleanupRunSync(context); throw error; }
    }
    if (experiment) {
      try {
        // Both features read the run's stdout through its one sink.
        if (request.maxBudgetUsd !== undefined) throw new UsageRefusalError("cursor --experiment-mcp cannot be combined with --max-budget-usd");
        context.experimentCursor = new CursorExperimentRun(experiment, request.cwd ?? process.cwd(),
          context.cursorHermeticHome!.home, this.environment, request.prompt);
        context.stdoutSink = context.experimentCursor;
        context.experimentRecording = context.experimentCursor.recordingPath;
      } catch (error) { this.cleanupRunSync(context); throw error; }
    }
    return launch.printOnly ? context : attachCursorSpendMonitor(context, request, this.modelFor(request.model, request.effort),
      this.getStdinInput(request), this.chatStateRoot(context));
  }

  /** Where the run's chat record lives: the private home's state root on a
   * hermetic run, else the login's. */
  private chatStateRoot(context?: RunContext): string {
    const home = context?.cursorHermeticHome;
    return home && !home.preview ? cursorPrivateStateRoot(home.home) : brandStateRoot("cursor", loginHome(this.environment));
  }

  override cleanupRunSync(context?: RunContext): void {
    try { context?.experimentCursor?.closeSync(); }
    finally {
      try { context?.cursorMcpConfig?.finalize(); }
      finally {
        try { context?.playwrightSocketDir?.finalize(); }
        finally { context?.cursorHermeticHome?.finalize(); }
      }
    }
  }

  override cleanupRun(context?: RunContext): void | Promise<void> {
    if (context?.experimentCursor) return context.experimentCursor.close().finally(() => this.cleanupRunSync(context));
    this.cleanupRunSync(context);
  }

  override getStdinInput(request: RunRequest): string | null {
    return request.prompt;
  }

  override getRunEnv(request: RunRequest, context?: RunContext): Record<string, string> {
    this.validatedProvider();
    const env = request.hermetic || context?.experimentCursor ? cursorHermeticLoginEnv(context?.cursorHermeticHome, this.realCursorDir(), this.environment)
      : this.credentialStoreEnv(request.sandboxed, request.passthroughEnv);
    if (!request.enablePlaywrightMcp) return env;
    if (context?.cursorMcpConfig === undefined) throw new Error("cursor MCP config was not prepared before launch");
    return { ...env, [CURSOR_MCP_CONFIG_ENV]: context.cursorMcpConfig.path };
  }

  override getTuiEnv(
    _model?: string,
    _autonomy?: AutonomyLevel,
    _effort?: ReasoningEffort,
    sandboxed?: boolean,
    passthroughEnv?: readonly string[]
  ): Record<string, string> {
    // The sandboxed TUI needs the same file-store selection as the run
    // path: the sandbox blocks cursor's Keychain login either way (review
    // round 381 — the TUI built its environment from getEnv + getTuiEnv
    // alone and failed authentication inside the sandbox).
    this.validatedProvider();
    return this.credentialStoreEnv(sandboxed, passthroughEnv);
  }

  private credentialStoreEnv(
    sandboxed?: boolean,
    passthroughEnv?: readonly string[]
  ): Record<string, string> {
    if (
      !sandboxed || process.platform !== "darwin" ||
      // The passthrough is the authorization (argv the operator typed, the
      // desktop-entry rule above): a passed-through name set to ANY value,
      // an empty string included, is the operator's hand on this name and
      // suppresses the file-store selection (review round 361). A name
      // passed through but not set carries nothing to preserve.
      (passthroughEnv?.includes(CREDENTIAL_STORE_ENV) &&
        this.environment[CREDENTIAL_STORE_ENV] !== undefined) ||
      this.credentialFile === null ||
      !existsSync(this.credentialFile)
    ) return {};
    return { [CREDENTIAL_STORE_ENV]: "file" };
  }

  override validateRunRequest(request: RunRequest): void {
    this.validatedProvider();
    super.validateRunRequest(request);
    const cwd = validateWorkingDirectory(request.cwd) ?? process.cwd();
    if (request.experimentProjectSettings) {
      // A programmatic caller that skips the CLI meets the same refusals.
      validateCursorProjectSettings(cursorProjectSettingsRequest({ ...request, cwd }));
      assertNoCursorProjectHooksOrServers(cwd);
    } else assertNoCursorProjectExecutionConfig(cwd);
    this.assertDesktopEntryAuthorized(request.passthroughEnv);
    // Refused here, before any launch step, with the carrier's own text.
    const model = cursorEffortModel(request.model, request.effort);
    if (request.maxBudgetUsd !== undefined) assertCursorBudgetModel(model);
    assertCursorHermeticRequest(request);
    if (request.enablePlaywrightMcp && request.autonomy !== "high") {
      // Live on 2026-12-11 (2026.12.10): at low the headless run answered
      // the call itself, "User rejected MCP: playwright-browser_navigate".
      throw new UsageRefusalError(
        "cursor --enable-playwright-mcp requires --auto high: a headless Cursor run rejects every MCP tool call that needs an approval");
    }
  }

  override processRunResult(result: RunResult, request: RunRequest, context?: RunContext): RunResult {
    // The spend monitor stopped cursor before its result line: the envelope is codemux's.
    if (context?.cursorSpend?.stopped) return cursorStoppedResult(result, request, context.cursorSpend);
    // Both paths replace the stream-json capture with the answer; the
    // hermetic check scans the whole capture (stream-marker-scan.ts).
    // The chat record then names the served model (cursor-chat-record.ts).
    const processed = withCursorRecord(this.processStreamResult(result, request), request, result.stdout,
      this.chatStateRoot(context), context?.cursorSpend);
    const experiment = context?.experimentCursor;
    if (experiment) return { ...cursorExperimentResult(processed, request, experiment.recordingPath), scanSurface: experiment.capturedOutput };
    return withStreamScanSurface(processed, result.stdout, context?.stdoutSink);
  }

  private processStreamResult(result: RunResult, request: RunRequest): RunResult {
    if (request.resultJson) {
      // Every run launches with --output-format stream-json, so stdout
      // ends in the result object; cursorResult re-emits it with the
      // codemux block. The authentication hint rides the same failure
      // diagnostics.
      const envelope = cursorResult(result, request);
      if (
        !request.sandboxed || process.platform !== "darwin" ||
        result.exitCode === 0 || !result.stderr.includes("Authentication required")
      ) return envelope;
      return {
        ...envelope,
        stderr: appendDiagnostic(envelope.stderr, AUTHENTICATION_HINT),
      };
    }
    // A plain run launched on the same stream-json wire, so its stdout
    // also ends in the result line: rewrite it to the complete answer —
    // every assistant segment, the ones before tool calls included, a
    // blank line between two (lane AN1), where the text format printed
    // only the trailing buffer — and
    // record the usage so the ledger is never empty. An absent result
    // keeps stdout as diagnostics but proves no reply. Structured
    // failure flags apply to plain runs too.
    const parsed = parseCursorResultEnvelope(result.stdout);
    let rewritten: RunResult = parsed === null
      ? result.exitCode === 0 ? { ...result, reply: "" } : result
      : {
        ...result,
        stdout: `${parsed.answer ?? ""}\n`,
        usage: parsed.usage,
        servedModel: null,
      };
    if (parsed !== null && cursorStreamFailure(parsed) !== null) { // also a frame after the result line
      rewritten = { ...rewritten, success: false, exitCode: result.exitCode || 1,
        stderr: appendDiagnostic(rewritten.stderr, `codemux: cursor reported ${cursorStreamFailure(parsed)}`) };
    }
    if (
      !request.sandboxed || process.platform !== "darwin" ||
      result.exitCode === 0 || !result.stderr.includes("Authentication required")
    ) return rewritten;
    return { ...rewritten, stderr: appendDiagnostic(rewritten.stderr, AUTHENTICATION_HINT) };
  }

  override validateTuiRequest(
    model?: string,
    cwd?: string,
    autonomy: AutonomyLevel = "read-only",
    effort?: ReasoningEffort,
    passthroughEnv: readonly string[] = [],
    enablePlaywrightMcp = false
  ): void {
    this.validatedProvider();
    super.validateTuiRequest(model, cwd, autonomy, effort, passthroughEnv, enablePlaywrightMcp);
    // Refused before the launch, with the carrier's own text (src/cursor-effort.ts).
    cursorEffortModel(model, effort);
    assertNoCursorProjectExecutionConfig(
      validateWorkingDirectory(cwd) ?? process.cwd()
    );
    this.assertDesktopEntryAuthorized(passthroughEnv);
    if (enablePlaywrightMcp) throw new UsageRefusalError("cursor --enable-playwright-mcp is available on run and session only: the TUI carries no per-launch server file");
  }

  buildTuiCommand(
    requested?: string,
    autonomy?: AutonomyLevel,
    effort?: ReasoningEffort,
    sandboxed?: boolean
  ): string[] {
    const cmd: string[] = [...this.entry().prefix];
    if (sandboxed) cmd.push("--trust", "--sandbox", "disabled");
    // The effort rides the model id, as on a run (src/cursor-effort.ts).
    const model = cursorEffortModel(requested, effort);
    if (model) cmd.push("--model", model);
    // Cursor's own flags: the operator answers the web approval in the TUI.
    if (autonomy) cmd.push(...cursorNativeAutonomyArgs(autonomy));
    return cmd;
  }

  /** The state root that holds this login's chat records (cursor-record-budget.ts). */
  recordStateRoot(): string { return this.realCursorDir(); }
  private realCursorDir(): string {
    return brandStateRoot("cursor", loginHome(this.environment));
  }

  /** The cursor login read: the file store the sandbox needs. */
  override loginState(): LoginState {
    return fileStoreLoginState(join(this.realCursorDir(), "auth.json"), "~/.cursor/auth.json");
  }
}
