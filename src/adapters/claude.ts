import type { RunContext } from "./base.js";
import type { LaunchIntent } from "../types.js";
import type { SandboxOptions, ScodeTrustLevel } from "../sandbox.js";
import { UsageRefusalError } from "../validation.js";
import { claudeEffortFlags, claudeNoneFallback, claudeSettingsFiles, validateClaudeEffort } from "../claude-effort.js";
import { validatedClaudeProvider, claudeProviderModel, claudeProviderEnv } from "../claude-provider.js";
import { ClaudeCredentialAdapter } from "./claude-credentials.js";
import { PROJECT_SETTING_SOURCES, validateProjectSettingsRunRequest } from "../claude-project-settings.js";
import {
  copyClaudeCredentialMirror,
  createProjectSettingsConfigDir,
  projectSettingsOrHermeticHome,
} from "../claude-project-config.js";
import { ExperimentBridge } from "../experiment-bridge.js";
import { readExperimentRunSpec } from "../experiment-mcp.js";
import { buildPlaywrightSandboxMcp, PLAYWRIGHT_MCP_CODE_TOOLS, PLAYWRIGHT_MCP_GRANT } from "../mcp.js";
import { preparePlaywrightSocketDir } from "../playwright-sandbox.js";
import type { ExecutableCheck } from "../executable-security.js";
import { claudeFamilyRunResult, claudeFamilyStdoutSink } from "../claude-family-run.js";
import { canonicalWorkingDirectory, projectName } from "../experiment-spill.js";
import { join as joinPath } from "node:path";
import {
  claudeAutonomyFlags,
  claudeNativeAutonomyFlags,
  WEB_TOOL_GRANTS,
} from "../claude-autonomy.js";
import {
  assertAbsoluteClaudeConfigDir,
  assertExperimentConfigRootSingleLine,
  canonicalInstructionDir,
  claudeChildProject,
  claudeGatewayOmissions,
  claudeModelArgv,
  claudeModelNeedsPickerSettings,
  claudeProviderPickerSettings,
  resolveInstructionDir,
} from "../claude-family.js";
import {
  readProviderOverride,
  type ProviderOverride,
} from "../provider-override.js";
import type {
  AgentId,
  AutonomyLevel,
  ReasoningEffort,
  RunRequest,
  RunResult,
  AdapterCapabilities,
} from "../types.js";
import { claudeLoginState, loginHome, type LoginState } from "../harness-health.js";
import { alignClaudeSecureStorage, claudeSecureStorageEnv } from "../claude-login.js";

/**
 * What the CHILD Claude sees that shapes an oversize-result spill, for the
 * experiment bridge's check: its config directory, a project-directory
 * override, its MCP output token limit, and its MCP truncation prompt
 * choice (claudeChildProject, claude-family.ts).
 */

export class ClaudeAdapter extends ClaudeCredentialAdapter {
  readonly id: AgentId = "claude";
  readonly binaryName = "claude";

  // Seam so tests can point the provider override at a scratch environment;
  // the view is forwarded to the base, whose checks read it.
  constructor(environment: NodeJS.ProcessEnv = process.env) {
    super(environment);
  }

  /**
   * The provider override, validated: the same gateway mechanism zai rides
   * (claude-family.ts), pointed at the operator's endpoint. The endpoint
   * must serve the Anthropic Messages API (`/v1/messages`) — the binary
   * speaks no other wire format — and the override needs a base URL and a
   * key. The token wins over the on-disk login, so the run bills the
   * operator's endpoint, never the Claude subscription.
   */
  private validatedProvider(): (ProviderOverride & { baseUrl: string; apiKey: string }) | null {
    return validatedClaudeProvider("claude", this.environment);
  }

  /**
   * The model the run uses: the request's, else the override's. With an
   * override one must exist — the binary's default model would hit the
   * operator's endpoint with a name it may not serve.
   */
  private modelFor(model: string | undefined): string | undefined {
    return claudeProviderModel("claude", model, this.validatedProvider());
  }

  override resultModel(request: RunRequest): string | undefined { return this.modelFor(request.model); }

  override getEnv(): Record<string, string> {
    const provider = this.validatedProvider();
    return { ...claudeProviderEnv(provider), ...(provider === null ? claudeSecureStorageEnv(this.environment) : {}) };
  }

  /** The login selection follows the environment the child receives
   * (alignClaudeSecureStorage): the sandbox grants read the same map. */
  override buildExecutionEnv(extraEnv: Record<string, string> = {}, passthroughEnv: readonly string[] = [],
    launch: LaunchIntent = {}): Record<string, string> {
    const env = super.buildExecutionEnv(extraEnv, passthroughEnv, launch);
    alignClaudeSecureStorage(env, this.environment);
    return env;
  }

  override getEnvOmissions(): readonly string[] {
    // With an override the token is the credential and Claude Code's own
    // login must play no part: the operator's API key and OAuth token stay
    // out of the child environment. Without one, both keep forwarding as
    // before (ALLOWED_CREDENTIAL_ENV.claude).
    return this.validatedProvider() === null ? [] : claudeGatewayOmissions();
  }

  capabilities(): AdapterCapabilities {
    return {
      supportsNonInteractive: true,
      supportsInteractive: true,
      supportsModel: true,
      supportsAutonomy: true,
      autonomyLevels: ["read-only", "low", "medium", "high"],
      supportsEffort: true,
      // `none` is --thinking disabled where validateClaudeEffort verifies it;
      // elsewhere the CLI sends no effort setting and warns (nativeNoneFallback).
      effortLevels: ["none", "low", "medium", "high", "xhigh", "max"],
      supportsHermetic: true,
      supportsToolSelection: true,
      supportsResultJson: true,
      supportsProviderOverride: true,
      // Claude Code 2.1.317 takes --max-budget-usd (a headless --print
      // flag — exactly this adapter's spawn shape), so run carries it.
      budgetLimit: true,
    };
  }

  override mapAutonomy(level: AutonomyLevel): string[] {
    // The TUI has a human to approve; write grants ride only on headless
    // runs (see buildRunCommand).
    return claudeNativeAutonomyFlags(level);
  }

  override mapEffort(level: ReasoningEffort): string[] {
    return claudeEffortFlags(level);
  }

  override nativeNoneFallback(model?: string, passthroughEnv?: readonly string[], cwd?: string): string | null {
    const resolved = this.modelFor(model);
    return claudeNoneFallback({ agent: "claude", model: resolved, passthroughEnv, settingsFiles: claudeSettingsFiles(this.environment, cwd ?? process.cwd()),
      providerSettings: resolved !== undefined && claudeModelNeedsPickerSettings(resolved) ? claudeProviderPickerSettings(resolved) : undefined });
  }

  private validateEffort(effort?: ReasoningEffort, model?: string, passthroughEnv?: readonly string[], cwd?: string): void {
    const resolved = this.modelFor(model);
    validateClaudeEffort({ agent: "claude", effort, model: resolved, passthroughEnv,
      settingsFiles: effort === "none" ? claudeSettingsFiles(this.environment, cwd ?? process.cwd()) : undefined,
      providerSettings: resolved !== undefined && claudeModelNeedsPickerSettings(resolved)
        ? claudeProviderPickerSettings(resolved) : undefined });
  }

  override validateRunRequest(request: RunRequest): void {
    super.validateRunRequest(request);
    // The adapter pins no CLAUDE_CONFIG_DIR, so a passed-through one is the
    // only redirect -- and a relative one would resolve against the child's
    // working directory, landing the config store somewhere --cwd decides.
    assertAbsoluteClaudeConfigDir(request.passthroughEnv, this.environment);
    if (request.experimentMcp) assertExperimentConfigRootSingleLine(this.environment, request.passthroughEnv);
    // Fail before launch on a half-configured override, and surface the
    // model requirement early: the binary's default model would hit the
    // operator's endpoint with a name it may not serve. The context-cap
    // refusal lives in validatedProvider, so this call covers it too.
    this.modelFor(request.model);
    this.validateEffort(request.effort, request.model, request.passthroughEnv, request.cwd);
  }

  override validateTuiRequest(
    model?: string,
    cwd?: string,
    autonomy?: AutonomyLevel,
    effort?: ReasoningEffort,
    passthroughEnv: readonly string[] = [],
    enablePlaywrightMcp = false
  ): void {
    super.validateTuiRequest(model, cwd, autonomy, effort, passthroughEnv, enablePlaywrightMcp);
    assertAbsoluteClaudeConfigDir(passthroughEnv, this.environment);
    // The override is environment-only, so an interactive session carries
    // it too -- with the same model requirement as a headless run.
    this.modelFor(model);
    this.validateEffort(effort, model, passthroughEnv, cwd);
  }

  override prepareRun(request: RunRequest, _trust?: ScodeTrustLevel, sandbox?: SandboxOptions, launch: LaunchIntent = {}): RunContext {
    if (launch.printOnly && request.experimentMcp) throw new UsageRefusalError("Claude experiment MCP cannot be prepared for a print-only preview");
    const context: RunContext = {};
    if (request.experimentProjectSettings) {
      // The launch-path gate, from the request's own fields (review
      // round 2, edges 1): a programmatic caller cannot reach the config
      // directory or the spawn without sandbox and low autonomy.
      validateProjectSettingsRunRequest(request);
      // The private config directory must exist before anything else this
      // run prepares reads the child's config root (the bridge below).
      context.claudeProjectConfigDir =
        createProjectSettingsConfigDir(request.cwd ?? process.cwd(), this.environment, launch.printOnly);
    }
    // The browser's socket directory comes after every step that can refuse
    // the run without a context to clean up, and its own refusal removes
    // what those steps created.
    try { context.playwrightSocketDir = preparePlaywrightSocketDir(request, sandbox, launch.printOnly); }
    catch (error) { this.cleanupRunSync(context); throw error; }
    if (!request.experimentMcp) {
      context.stdoutSink = claudeFamilyStdoutSink();
      return context;
    }
    // A bridge that fails to build (a spec it refuses, a recording root it
    // cannot create) must not strand the private config directory created
    // above: cleanup first, then rethrow (review round 14, edges 12).
    try {
      context.experimentBridge = new ExperimentBridge(readExperimentRunSpec(request),
        request.cwd ?? process.cwd(), request.prompt, this.environment,
        claudeChildProject(this.environment, request.passthroughEnv, context.claudeProjectConfigDir?.dir));
      context.stdoutSink = context.experimentBridge;
      context.experimentRecording = context.experimentBridge.recordingPath;
    } catch (error) { this.cleanupRunSync(context); throw error; }
    return context;
  }

  /**
   * The per-run environment of a hermetic launch or session:
   * CLAUDE_CONFIG_DIR pointed at the private directory (a run's own, or
   * the session-keyed one the CLI opened — plain --hermetic and the
   * project-settings mode share the divider in claude-project-config.ts),
   * plus the existing native login namespace on macOS. Other platforms
   * copy an access token unless a pre-claim probe defers that copy.
   * Provider overrides and Z.AI use their gateway token exclusively.
   */
  override getRunEnv(request: RunRequest, context?: RunContext): Record<string, string> {
    const env = projectSettingsOrHermeticHome(request, context?.claudeProjectConfigDir);
    if (env === null) return {};
    if (
      readProviderOverride("claude", this.environment) === null &&
      context?.claudeProjectConfigDir?.deferCredentialCopy !== true
    ) {
      copyClaudeCredentialMirror(env.CLAUDE_CONFIG_DIR, this.credentialTarget());
    }
    return { ...env, ...(readProviderOverride("claude", this.environment) === null
      ? claudeSecureStorageEnv(this.environment) : {}) };
  }

  override async cleanupRun(context?: RunContext): Promise<void> {
    try {
      await context?.experimentBridge?.close();
    } finally {
      // The non-macOS access-token copy dies with the directory.
      try { context?.claudeProjectConfigDir?.finalize(); }
      finally { context?.playwrightSocketDir?.finalize(); }
    }
  }

  override cleanupRunSync(context?: RunContext): void {
    try {
      context?.experimentBridge?.closeSync();
    } finally {
      try { context?.claudeProjectConfigDir?.finalize(); }
      finally { context?.playwrightSocketDir?.finalize(); }
    }
  }

  buildRunCommand(request: RunRequest, context?: RunContext): string[] {
    this.validateEffort(request.effort, request.model, request.passthroughEnv, request.cwd);
    // The Playwright build is decided first, because the settings branch
    // reads it: the Playwright binary's trust check rides the context
    // (review round 110) — its path is embedded in the --mcp-config JSON
    // argument, where the spawn's command re-check cannot see it, so the
    // launcher re-stats it through the recorded check instead.
    const playwright = buildPlaywrightSandboxMcp(request.sandboxed, {
      enabled: request.enablePlaywrightMcp, forbiddenRoot: request.cwd ?? process.cwd(),
      pathEnv: this.executionPathEnv(), autonomy: request.autonomy,
      launch: { headless: true, socketDir: context?.playwrightSocketDir?.path },
    });
    // True when the request asked for the Playwright server and none can
    // be attached (an unsandboxed launch: the build returns no
    // arguments). The validators refuse that combination first; this is
    // the fail-closed command a caller that reaches the builder directly
    // gets — the every-customization-off baseline, not the user settings
    // source the server needs (review round 147). Project settings keep
    // their own branch, which the experiment validation guards instead.
    const playwrightRefused = !request.experimentProjectSettings &&
      request.enablePlaywrightMcp === true && playwright.args.length === 0;
    const cmd = ["claude", "-p"];
    // Project settings replace --safe-mode, which would ignore their rules.
    if ((request.hermetic || playwrightRefused) && !request.experimentProjectSettings) {
      // --safe-mode starts with every customization disabled: CLAUDE.md
      // (user and project), skills, plugins, hooks, MCP servers, custom
      // commands and agents. Auth, model selection, built-in tools and
      // permissions work normally. --bare would go further but never reads
      // the OAuth login, so a subscription run would silently bill an API
      // key instead.
      cmd.push("--safe-mode");
    }
    if (request.experimentProjectSettings) {
      cmd.push("--disable-slash-commands");
    }
    // Kept under --safe-mode too: it costs nothing and settles whether a
    // repository's own settings file could still reach the run. Project
    // instruction files load only with the project source, so a request
    // that names instruction directories (the hermetic check's control)
    // enables it; under --safe-mode that is exactly the channel being
    // proven closed.
    // The project source is enabled only when the working directory is one
    // of the named instruction directories, so a repository's own settings
    // file can never ride in on an unrelated instruction directory. Both
    // sides compare in the same canonical form (canonicalInstructionDir,
    // review round 87): raw strings let equivalent spellings of one
    // directory silently disable the project source.
    const instructionDirs = request.instructionDirs ?? [];
    const base = request.cwd ?? process.cwd();
    const cwd = canonicalInstructionDir(base);
    const cwdIsInstructionDir = instructionDirs.some((dir) => canonicalInstructionDir(resolveInstructionDir(dir, base)) === cwd);
    if (!playwrightRefused) {
      cmd.push(
        "--setting-sources",
        request.experimentProjectSettings ? PROJECT_SETTING_SOURCES : cwdIsInstructionDir ? "user,project" : "user",
        "--strict-mcp-config"
      );
    }
    // No run of this adapter persists a session, so the harness is told so
    // explicitly: nothing a later run could resume is left behind.
    cmd.push("--no-session-persistence");
    // The run's spend cap, Claude Code's own flag: it applies to --print
    // runs only, which is exactly this spawn (-p), and it survives every
    // branch above (--safe-mode, project settings) because none of them
    // touches billing. The one spelling of the parsed number, so the cap
    // the harness enforces is the cap the caller wrote.
    if (request.maxBudgetUsd !== undefined) {
      cmd.push("--max-budget-usd", String(request.maxBudgetUsd));
    }
    // stream-json on every run, plain runs included (lane AN1): the json
    // format's `result` is the last assistant message alone, and the answer
    // is every message. The stream ends in the same result object (usage,
    // modelUsage, total_cost_usd); `--result-json` re-emits it with the
    // complete answer and the codemux block, and a plain run prints the
    // answer (src/claude-family-run.ts).
    cmd.push("--output-format", "stream-json");
    if (!request.experimentMcp) cmd.push("--verbose");
    if (request.experimentMcp) {
      const spec = context?.experimentBridge?.spec ?? readExperimentRunSpec(request);
      cmd.push("--input-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-prompt-tool", "stdio",
        "--mcp-config", JSON.stringify({ mcpServers: { [spec.name]: { type: "sdk", name: spec.name } } }));
    }
    if (request.tools === "none") {
      // An empty --tools list removes every built-in tool definition.
      cmd.push("--tools", "");
    }
    for (const dir of instructionDirs) {
      cmd.push("--add-dir", dir);
    }

    // The Playwright arguments and their trust check, from the build the
    // settings branch above already read (see the top of this method).
    cmd.push(...playwright.args);
    if (context !== undefined) context.playwrightMcpCheck = playwright.check;

    // With an override the model is always explicit — the request's or the
    // override's — because the binary's default model is a subscription
    // name the operator's endpoint may not serve (the same rule as zai).
    // The picker mapping rides with it (modelFlags) so the binary's own
    // catalog check accepts the id before the first request.
    cmd.push(...this.modelFlags(request.model));

    if (request.autonomy) {
      // scode enforces read-only for the harness. The host authorizes only
      // experiment tools, whose separate process owns its writes; plan mode
      // must not suppress those before they reach the control callback.
      cmd.push(...(request.experimentMcp ? ["--permission-mode", "default"] :
        claudeAutonomyFlags(request.autonomy, request.cwd ?? process.cwd(), { web: request.web === false ? "deny" : "grant",
          // The caller asked for the browser: its tools must be callable headless.
          extraGrants: playwright.args.length > 0 && request.web !== false ? [PLAYWRIGHT_MCP_GRANT] : [],
          shellOnlyDenies: playwright.args.length > 0 ? PLAYWRIGHT_MCP_CODE_TOOLS : [] })));
    } else if (playwright.args.length > 0 && request.web !== false) {
      // A request without a level still asked for the browser, without a shell.
      cmd.push("--allowedTools", PLAYWRIGHT_MCP_GRANT, "--disallowedTools", ...PLAYWRIGHT_MCP_CODE_TOOLS);
    }
    if (request.web === false && !cmd.includes("--disallowedTools")) {
      cmd.push("--disallowedTools", ...WEB_TOOL_GRANTS);
    }
    if (request.effort) {
      cmd.push(...this.mapEffort(request.effort));
    }

    return cmd;
  }

  /**
   * The model flags every launch shares: `--model` (always explicit under
   * an override — modelFor's rule), plus the modelPicker `--settings`
   * payload when the id needs it — a provider-format id under an override,
   * without which 2.1.280's client catalog check rejects it before any
   * request leaves the binary. The needs-it predicate is the family's one
   * rule (claudeModelArgv in claude-family.ts), shared with zai and the
   * session builder. No model resolved: no flags.
   */
  private modelFlags(model: string | undefined): string[] {
    const resolved = this.modelFor(model);
    if (resolved === undefined) return [];
    return claudeModelArgv(resolved);
  }

  override getStdinInput(request: RunRequest): string | null {
    return request.prompt;
  }

  override processRunResult(result: RunResult, request: RunRequest, context?: RunContext): RunResult {
    // The stream is read back to the complete answer, then the plain unwrap
    // or the --result-json envelope runs on it (src/claude-family-run.ts).
    // An override run always launched with --model resolved, so the
    // envelope's model fallback sees the model codemux actually selected.
    return claudeFamilyRunResult(result, request, this.id, context, this.resultModel(request));
  }

  /** Where Claude Code keeps the conversation records of a launch in this directory
   * (`<config dir>/projects/<cwd name>`); null when nothing names a config directory. */
  recordProjectDir(cwd: string | undefined, passthroughEnv: readonly string[]): string | null {
    const child = claudeChildProject(this.environment, passthroughEnv);
    if (child.configDir === undefined) return null;
    return joinPath(child.configDir, "projects", child.projectDirName ?? projectName(canonicalWorkingDirectory(cwd ?? process.cwd())));
  }

  buildTuiCommand(
    model?: string,
    autonomy?: AutonomyLevel,
    effort?: ReasoningEffort,
    sandboxed?: boolean,
    enablePlaywrightMcp?: boolean,
    cwd?: string,
    nestedChecks?: ExecutableCheck[],
    _printOnly?: boolean,
    playwrightSocketDir?: string
  ): string[] {
    this.validateEffort(effort, model);
    // The TUI's default launch carries --safe-mode: the same every-
    // customization-off baseline as a hermetic run (see buildRunCommand),
    // and the only verified way to keep an interactive session from
    // loading the operator's own hooks and MCP servers. The Playwright
    // branch needs the user settings source instead, so the MCP client
    // configuration is reachable — and it is selected by what the MCP
    // build attached, never by the flag alone (review round 147): an
    // unsandboxed launch attaches nothing, and user settings with no MCP
    // configuration to load from them is the baseline lost for nothing.
    const playwright = buildPlaywrightSandboxMcp(sandboxed, {
      enabled: enablePlaywrightMcp, forbiddenRoot: cwd ?? process.cwd(),
      pathEnv: this.executionPathEnv(), autonomy,
      // A person is watching: the browser window stays visible.
      launch: { headless: false, socketDir: playwrightSocketDir },
    });
    const cmd = playwright.args.length > 0
      ? ["claude", "--setting-sources", "user", "--strict-mcp-config"]
      : ["claude", "--safe-mode"];
    cmd.push(...playwright.args);
    if (playwright.check !== null) nestedChecks?.push(playwright.check);
    // The override's model fallback, same as buildRunCommand: an override
    // launch never runs the binary's default model, and the picker
    // mapping rides with it (modelFlags) for the same catalog reason.
    // (The tui launch this command builds; the session path wires its
    // override through the providerSettings seam instead, session/cli.ts.)
    cmd.push(...this.modelFlags(model));
    if (autonomy) {
      // The TUI has a human to approve; write grants ride only on
      // headless runs.
      cmd.push(...this.mapAutonomy(autonomy));
    }
    if (effort) {
      cmd.push(...this.mapEffort(effort));
    }
    return cmd;
  }

  /** File evidence or unknown native login state; never a Keychain query. */
  override loginState(): LoginState {
    return claudeLoginState(loginHome(this.environment), this.environment);
  }
}
