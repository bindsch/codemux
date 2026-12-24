import { PROJECT_SETTING_SOURCES, validateProjectSettingsRunRequest } from "../claude-project-settings.js";
import type { SandboxOptions, ScodeTrustLevel } from "../sandbox.js";
import { UsageRefusalError } from "../validation.js";
import { claudeEffortFlags, claudeNoneFallback, claudeSettingsFiles, validateClaudeEffort } from "../claude-effort.js";
import { createProjectSettingsConfigDir, projectSettingsOrHermeticHome } from "../claude-project-config.js";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { type RunContext } from "./base.js";
import { ClaudeCredentialAdapter } from "./claude-credentials.js";
import { ExperimentBridge } from "../experiment-bridge.js";
import { readExperimentRunSpec } from "../experiment-mcp.js";
import { buildPlaywrightSandboxMcp, PLAYWRIGHT_MCP_CODE_TOOLS, PLAYWRIGHT_MCP_GRANT } from "../mcp.js";
import { preparePlaywrightSocketDir } from "../playwright-sandbox.js";
import type { ExecutableCheck } from "../executable-security.js";
import {
  claudeAutonomyFlags,
  claudeNativeAutonomyFlags,
  WEB_TOOL_GRANTS,
} from "../claude-autonomy.js";
import { readUtf8FileBounded } from "../file-io.js";
import { claudeFamilyRunResult, claudeFamilyStdoutSink } from "../claude-family-run.js";
import {
  assertAbsoluteClaudeConfigDir,
  assertExperimentConfigRootSingleLine,
  canonicalInstructionDir,
  claudeChildProject,
  claudeGatewayEnv,
  claudeGatewayOmissions,
  claudeModelArgv,
  claudeModelNeedsPickerSettings,
  claudeProviderPickerSettings,
  resolveInstructionDir,
} from "../claude-family.js";
import type {
  AgentId,
  LaunchIntent,
  AutonomyLevel,
  ReasoningEffort,
  RunRequest,
  RunResult,
  AdapterCapabilities,
} from "../types.js";
import { zaiLoginState, loginHome, type LoginState } from "../harness-health.js";
import { validatedClaudeProvider, claudeProviderModel, claudeProviderEnv } from "../claude-provider.js";
import { defaultMeterUrl } from "../provider-meter/route.js";

export const ZAI_BASE_URL = "https://api.z.ai/api/anthropic";
const PREVIEW_API_KEY = "codemux-preview";
const MAX_KEY_FILE_BYTES = 16 * 1024;
const DEFAULT_API_TIMEOUT_MS = 3_000_000;
const MAX_API_TIMEOUT_MS = 86_400_000;
// Run, TUI, and result fallback use this when neither request nor override names a model.
export const ZAI_DEFAULT_MODEL = "opus";

export class ZaiAdapter extends ClaudeCredentialAdapter {
  readonly id: AgentId = "zai";
  readonly binaryName = "claude";

  constructor(
    environment: NodeJS.ProcessEnv = process.env,
    private readonly homeDirectory?: string
  ) {
    super(environment);
  }

  capabilities(): AdapterCapabilities {
    return {
      supportsNonInteractive: true,
      supportsInteractive: true,
      supportsModel: true,
      supportsAutonomy: true,
      autonomyLevels: ["read-only", "low", "medium", "high"],
      // Native none needs the same version/model-override checks as Claude.
      supportsEffort: true,
      effortLevels: ["none", "low", "medium", "high", "xhigh", "max"],
      supportsHermetic: true,
      supportsToolSelection: true,
      supportsProviderOverride: true,
      // Same binary as claude, so the same stream-json result object.
      supportsResultJson: true,
      // Same binary as claude, so the same --max-budget-usd spend cap
      // (Claude Code 2.1.317, a headless --print flag).
      budgetLimit: true,
    };
  }

  override mapEffort(level: ReasoningEffort): string[] {
    return claudeEffortFlags(level);
  }

  override nativeNoneFallback(model?: string, passthroughEnv?: readonly string[], cwd?: string): string | null {
    const resolved = this.modelFor(model);
    return claudeNoneFallback({ agent: "zai", model: resolved, passthroughEnv, settingsFiles: claudeSettingsFiles(this.environment, cwd ?? process.cwd()),
      providerSettings: claudeModelNeedsPickerSettings(resolved) ? claudeProviderPickerSettings(resolved) : undefined });
  }

  private validateEffort(effort?: ReasoningEffort, model?: string, passthroughEnv?: readonly string[], cwd?: string): void {
    const resolved = this.modelFor(model);
    validateClaudeEffort({ agent: "zai", effort, model: resolved, passthroughEnv,
      settingsFiles: effort === "none" ? claudeSettingsFiles(this.environment, cwd ?? process.cwd()) : undefined,
      providerSettings: claudeModelNeedsPickerSettings(resolved) ? claudeProviderPickerSettings(resolved) : undefined });
  }

  private validatedProvider() { return validatedClaudeProvider("zai", this.environment); }

  private modelFor(model?: string): string {
    return claudeProviderModel("zai", model, this.validatedProvider()) || ZAI_DEFAULT_MODEL;
  }

  override resultModel(request: RunRequest): string { return this.modelFor(request.model); }

  /** The user home a run sees: the seam, else $HOME, else the account home. */
  private effectiveHome(): string {
    if (this.homeDirectory !== undefined && !isAbsolute(this.homeDirectory)) {
      throw new Error("Z.AI home directory must be an absolute path");
    }
    const configuredHome =
      this.homeDirectory ||
      this.environment.HOME ||
      this.environment.USERPROFILE;
    return configuredHome && isAbsolute(configuredHome)
      ? configuredHome
      : homedir();
  }

  private getZaiApiKey(launch: LaunchIntent = {}): string {
    const environmentKey = this.environment.ZAI_API_KEY?.trim();
    if (environmentKey) {
      return this.validateCredential(environmentKey, "ZAI_API_KEY");
    }
    if (launch.printOnly) return PREVIEW_API_KEY;

    const zaiFile = join(this.effectiveHome(), ".zai");
    try {
      const content = readUtf8FileBounded(zaiFile, {
        maxBytes: MAX_KEY_FILE_BYTES,
        label: zaiFile,
        noFollow: true,
        validate: (stat) => {
          if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
            throw new Error(`${zaiFile} permissions must be 0600 or stricter`);
          }
          if (
            process.platform !== "win32" &&
            typeof process.getuid === "function" &&
            stat.uid !== process.getuid()
          ) {
            throw new Error(`${zaiFile} must be owned by the current user`);
          }
        },
      }).trim();
      if (content) {
        return this.validateCredential(content, zaiFile);
      }
      throw new Error(`${zaiFile} is empty`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        throw error;
      }
    }

    throw new Error(
      "Z.AI API key not found.\n" +
      "Either create ~/.zai with your API key, or set ZAI_API_KEY env var.\n" +
      "Get your API key from: https://z.ai/manage-apikey/apikey-list"
    );
  }

  private validateCredential(value: string, source: string): string {
    if (value.includes("\0") || /[\r\n]/.test(value)) {
      throw new Error(`${source} must contain exactly one credential line`);
    }
    if (Buffer.byteLength(value, "utf8") > MAX_KEY_FILE_BYTES) {
      throw new Error(`${source} exceeds ${MAX_KEY_FILE_BYTES} bytes`);
    }
    return value;
  }

  private getApiTimeout(): string {
    const raw = this.environment.API_TIMEOUT_MS?.trim();
    if (raw === undefined || raw === "") return String(DEFAULT_API_TIMEOUT_MS);
    if (!/^\d+$/.test(raw)) {
      throw new Error("API_TIMEOUT_MS must be a positive integer in milliseconds");
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_API_TIMEOUT_MS) {
      throw new Error(
        `API_TIMEOUT_MS must be between 1 and ${MAX_API_TIMEOUT_MS}`
      );
    }
    return String(value);
  }

  override getEnv(launch: LaunchIntent = {}): Record<string, string> {
    const override = this.validatedProvider();
    if (override !== null) return { ...claudeProviderEnv(override), API_TIMEOUT_MS: this.getApiTimeout() };
    const apiKey = this.getZaiApiKey(launch);
    return {
      // The shared gateway mechanism (claude-family.ts): the token wins over
      // the operator's on-disk login, and the endpoint serves the Anthropic
      // Messages API.
      // Behind a TUI launch's or a session's meter the endpoint is the meter's (provider-meter/launch.ts, ownUpstream).
      ...claudeGatewayEnv(apiKey, defaultMeterUrl(this.meterRouteKey(), "zai") ?? ZAI_BASE_URL),
      API_TIMEOUT_MS: this.getApiTimeout(),
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
    };
  }

  override getEnvOmissions(): readonly string[] {
    return ["ZAI_API_KEY", ...claudeGatewayOmissions()];
  }

  override beforeLaunch(): void {
    const override = this.validatedProvider();
    if (override === null) this.getZaiApiKey();
    if (process.stderr.isTTY) {
      console.error(override === null ? "Z.AI mode: using api.z.ai/api/anthropic" : "Z.AI mode: using provider override");
    }
  }

  override configurationIssues(): string[] {
    try {
      this.getEnv();
      return [];
    } catch (error) {
      return [error instanceof Error ? error.message.split("\n")[0]! : String(error)];
    }
  }

  override mapAutonomy(level: AutonomyLevel): string[] {
    // The TUI has a human to approve; write grants ride only on headless
    // runs (see buildRunCommand).
    return claudeNativeAutonomyFlags(level);
  }

  override validateRunRequest(request: RunRequest): void {
    super.validateRunRequest(request);
    this.modelFor(request.model);
    this.validateEffort(request.effort, request.model, request.passthroughEnv, request.cwd);
    // The adapter pins no CLAUDE_CONFIG_DIR, so a passed-through one is the
    // only redirect -- and a relative one would resolve against the child's
    // working directory, landing the config store somewhere --cwd decides.
    assertAbsoluteClaudeConfigDir(request.passthroughEnv, this.environment);
    if (request.experimentMcp) assertExperimentConfigRootSingleLine(this.environment, request.passthroughEnv);
  }

  // The experiment bridge as claude's: same binary, same SDK control
  // protocol, same recordings and result envelope. The private config
  // directory of a project-settings run is the same mechanism too.
  override prepareRun(request: RunRequest, _trust?: ScodeTrustLevel, sandbox?: SandboxOptions, launch: LaunchIntent = {}): RunContext {
    if (launch.printOnly && request.experimentMcp) throw new UsageRefusalError("Z.AI experiment MCP cannot be prepared for a print-only preview");
    const context: RunContext = {};
    if (request.experimentProjectSettings) {
      // The launch-path gate, from the request's own fields (review
      // round 2, edges 1): the CLI's early check is a duplicate, so a
      // programmatic caller cannot reach the config directory — or the
      // spawn — without the sandbox, low autonomy, and hermetic mode.
      validateProjectSettingsRunRequest(request);
      context.claudeProjectConfigDir = createProjectSettingsConfigDir(
        request.cwd ?? process.cwd(),
        this.environment, launch.printOnly
      );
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
   * the session-keyed one the CLI opened). No credential copy — the
   * gateway token (getEnv) is this run's credential, so the operator's
   * Claude login stays out of a Z.AI run entirely.
   */
  override getRunEnv(request: RunRequest, context?: RunContext): Record<string, string> {
    return projectSettingsOrHermeticHome(request, context?.claudeProjectConfigDir) ?? {};
  }

  override async cleanupRun(context?: RunContext): Promise<void> {
    try {
      await context?.experimentBridge?.close();
    } finally {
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

  override validateTuiRequest(
    model?: string,
    cwd?: string,
    autonomy?: AutonomyLevel,
    _effort?: ReasoningEffort,
    passthroughEnv: readonly string[] = [],
    enablePlaywrightMcp = false
  ): void {
    super.validateTuiRequest(model, cwd, autonomy, _effort, passthroughEnv, enablePlaywrightMcp);
    this.modelFor(model);
    this.validateEffort(_effort, model, passthroughEnv, cwd);
    assertAbsoluteClaudeConfigDir(passthroughEnv, this.environment);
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
    // Enable the project source only when the canonical cwd is a named
    // instruction directory. An unrelated directory must not load it.
    // The user source uses the same Claude Code store as the Claude adapter.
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
    // No run of this adapter persists a session (same binary and rule as
    // claude): nothing a later run could resume is left behind.
    cmd.push("--no-session-persistence");
    // The run's spend cap (same binary and flag as claude): the one
    // spelling of the parsed number, on every branch above.
    if (request.maxBudgetUsd !== undefined) {
      cmd.push("--max-budget-usd", String(request.maxBudgetUsd));
    }
    // The stream-json wire on every run, the same rule as claude's (lane
    // AN1; src/claude-family-run.ts).
    // The experiment bridge drives the SDK control protocol over stream-json
    // and registers the one experiment server, exactly as claude's run does.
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
    // Non-catalog ids (glm-5.3, glm-4.5-air — the clerk/worker/judge
    // tiers) need the picker --settings or the 2.1.280+ catalog check
    // rejects them client-side (claude-family.ts); the default `opus`
    // carries none.
    cmd.push(...claudeModelArgv(this.resultModel(request)));

    if (request.autonomy) {
      // scode enforces read-only for the harness; the host authorizes only
      // experiment tools, whose separate process owns its writes, so plan
      // mode must not suppress those before they reach the control callback.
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
    // Playwright needs the user source; other TUI launches use --safe-mode.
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
    // Same rule as the run path: a non-catalog model id rides the picker
    // --settings (claude-family.ts) or the binary rejects it before any
    // request.
    cmd.push(...claudeModelArgv(this.modelFor(model)));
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
  /** The zai login read: the key file's existence and mode, or the env key. */
  override loginState(): LoginState {
    return zaiLoginState(loginHome(this.environment), this.environment);
  }
}
