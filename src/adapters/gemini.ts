import { shadowsHermeticInstructions } from "../hermetic-shadow.js";
import { sandboxIsStrict } from "../sandbox.js";
import { assertNoCallerBlockOverStateDirs } from "../sandbox-block-conflicts.js";
import { BaseAdapter } from "./base.js";
import { previewHome, previewFinalize } from "../run-preview.js";
import { assertNoGeminiProjectExecutionConfig, assertNoGeminiRepositoryEnv } from "../project-safety.js";
import { validateWorkingDirectory, UsageRefusalError } from "../validation.js";
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertCleanInstructionFiles,
} from "../clean-cwd.js";
import { GEMINI_EFFORT_LEVELS, assertGeminiNoneModel, geminiNoneFallback, type GeminiEffort } from "../gemini-settings.js";
import { createGeminiHermeticHome } from "../gemini-hermetic.js";
import { GEMINI_POLICY_FILENAME, GEMINI_WEB_GRANT_PATH, geminiToolPolicy, geminiWebGrant, writeGeminiToolPolicy } from "../gemini-policy.js";
import { validateGeminiProjectSettings } from "../gemini-project-settings.js";
import { geminiPlaywrightSettings } from "../gemini-mcp.js";
import { GEMINI_ANSWER_FIELD, geminiStreamResult } from "../result-envelope/gemini.js";
import { geminiStreamFold } from "../gemini-stream-answer.js";
import { assertGeminiRecordBudget, geminiRecordBudgetTried, geminiSpendSink } from "./gemini-spend.js";
import { streamSpendResult, StreamSpendSink } from "../stream-spend.js";
import type { StdoutSink } from "../process-runner.js";
import { withStreamScanSurface } from "../stream-marker-scan.js";
import { readExperimentRunSpec } from "../experiment-mcp.js";
import { GeminiExperimentRun, type GeminiExperimentContext } from "../gemini-experiment-run.js";
import { geminiTelemetryEnvironment, prepareGeminiTelemetry } from "../gemini-telemetry.js";
import { loginHome, geminiLoginState, type LoginState } from "../harness-health.js";
import { brandStateRoot } from "../harness-state-roots.js";
import { childEnvironment } from "../own-route.js";
import { geminiGatewayLogin, onGoogleFrontEnd } from "../own-route-gemini.js";
import {
  readProviderOverride,
  requireProviderOverride,
  type ProviderOverride,
} from "../provider-override.js";
import type {
  AgentId,
  AutonomyLevel,
  ReasoningEffort,
  RunRequest,
  RunResult,
  AdapterCapabilities,
  LaunchIntent,
} from "../types.js";
import type { SandboxOptions, ScodeTrustLevel } from "../sandbox.js";

export const GEMINI_SYSTEM_SETTINGS_PATH = fileURLToPath(
  new URL("../../resources/gemini-system-settings.json", import.meta.url)
);

/** The file reads behind the loadability check, injectable for tests. */
export const geminiSettingsHost = {
  statSync,
  platform: (): NodeJS.Platform => process.platform,
};

/**
 * Whether the Gemini CLI will load codemux's system settings file. The CLI
 * loads the file `GEMINI_CLI_SYSTEM_SETTINGS_PATH` names only when it and
 * every ancestor directory are owned by root; otherwise it prints "Skipping
 * system settings file ... is not owned by root" and loads none of it. A
 * checkout and a Homebrew prefix are user-owned, so the layer, and the
 * `advanced.ignoreLocalEnv` protection it carries, never load there (live
 * matrix, 2026-11-07). An unreadable path counts as not loadable.
 */
export function geminiSystemSettingsLoadable(path: string = GEMINI_SYSTEM_SETTINGS_PATH): boolean {
  if (geminiSettingsHost.platform() === "win32") return true;
  try {
    let current = path;
    for (;;) {
      if (geminiSettingsHost.statSync(current).uid !== 0) return false;
      const parent = dirname(current);
      if (parent === current) return true;
      current = parent;
    }
  } catch {
    return false;
  }
}

export class GeminiAdapter extends BaseAdapter {
  // The environment the adapter sees is the one its factory was handed:
  // `verify` passes only PATH so an exported override cannot
  // change its rows, and a run passes the real one.
  constructor(environment: NodeJS.ProcessEnv = process.env) {
    super(environment);
  }
  readonly id: AgentId = "gemini";
  readonly binaryName = "gemini";

  override getEnv(): Record<string, string> {
    // Named only when the CLI will load it: on a user-owned prefix the
    // variable bought a warning on every run and no protection, and the
    // repository .env it was meant to shut out is refused instead
    // (validateRunRequest, assertNoGeminiRepositoryEnv).
    return geminiSystemSettingsLoadable()
      ? { GEMINI_CLI_SYSTEM_SETTINGS_PATH: GEMINI_SYSTEM_SETTINGS_PATH }
      : {};
  }

  capabilities(): AdapterCapabilities {
    return {
      supportsNonInteractive: true,
      supportsInteractive: true,
      supportsModel: true,
      supportsAutonomy: true,
      autonomyLevels: ["read-only", "low", "medium", "high"],
      // No effort flag: the carrier is modelConfigs.customOverrides in
      // the private settings file (src/gemini-settings.ts). Run only.
      supportsEffort: true,
      effortLevels: [...GEMINI_EFFORT_LEVELS],
      // GEMINI_CLI_HOME isolates operator settings; workspace settings
      // still require the clean-cwd guard. Tool denial is independent:
      // --policy accepts a private TOML file in plain and hermetic runs.
      // Installed Gemini 0.60.0 bundle, read 2026-11-09.
      supportsHermetic: true,
      supportsToolSelection: true,
      toolsNoneRequiresHermetic: false,
      // The stream-json wire rebuilt into the JsonFormatter envelope shape
      // (src/gemini-stream-answer.ts and src/result-envelope/gemini.ts hold
      // the field evidence).
      supportsResultJson: true,
      // The GATEWAY auth route: GOOGLE_GEMINI_BASE_URL selects it
      // (chunk-M6NSK26M.js, getBaseUrl/getEnv) and GEMINI_API_KEY carries
      // the key; read in the installed 0.60.0 bundle, 2026-11-09.
      supportsProviderOverride: true, budgetLimit: true, // the limit: codemux's provider meter on an override run
    };
  }

  /**
   * The provider override, validated: gemini's env delivery needs a base
   * URL and a key (the model may come from `-m` instead of the variable).
   */
  private validatedProvider(): (ProviderOverride & { baseUrl: string; apiKey: string }) | null {
    const override = readProviderOverride("gemini", this.environment);
    if (override === null) return null;
    if (override.maxContextTokens !== undefined && !this.meteredCommand) {
      throw new UsageRefusalError(
        "gemini cannot set provider max-context-tokens: Gemini CLI 0.60.0 uses its hard-coded tokenLimit(model) table"
      );
    }
    return requireProviderOverride("gemini", override, [
      "baseUrl",
      "apiKey",
    ]) as ProviderOverride & { baseUrl: string; apiKey: string };
  }

  /** The endpoint --sandbox-provider-net keeps an own-login run to: the one an API-key login names, and none
   * on Google's own hosts, which the proxy cannot keep a run to (src/provider-net.ts). */
  override ownEndpoint(request?: RunRequest): string | string[] | null {
    const endpoint = super.ownEndpoint(request);
    return typeof endpoint === "string" && !onGoogleFrontEnd(endpoint) ? endpoint : null;
  }

  /** The model the gateway routes: the request's, else the override's. */
  override nativeNoneFallback(model?: string): string | null { return geminiNoneFallback(this.modelFor(model)); }

  private modelFor(model: string | undefined): string | undefined {
    const override = this.validatedProvider();
    const resolved = model ?? override?.model;
    if (resolved === undefined && override !== null) {
      throw new UsageRefusalError(
        "gemini needs a model for the provider override; pass --model or set CODEMUX_GEMINI_PROVIDER_MODEL"
      );
    }
    return resolved;
  }

  private providerEnv(model: string | undefined): Record<string, string> {
    const override = this.validatedProvider();
    if (override === null) return {};
    this.modelFor(model);
    return {
      GOOGLE_GEMINI_BASE_URL: override.baseUrl,
      GEMINI_API_KEY: override.apiKey,
    };
  }

  /** The request whose route recordsBudget reads; validateRunRequest and prepareRun set it. */
  private budgetRequest: RunRequest | undefined;
  /** On a login without a route for a meter, a Google account login first, a run or check keeps the limit from Gemini's chat record (gemini-spend.ts). */
  override recordsBudget(): boolean {
    return this.meteredCommand && this.validatedProvider() === null && geminiRecordBudgetTried() && this.defaultRouteUpstream(this.budgetRequest) === null;
  }

  /** The run's sink: the stream fold, and under a limit the record keeps, the watch beside it. `home` is the run's private home. */
  private runSink(request: RunRequest, limited: boolean, home?: string): StdoutSink {
    const fold = geminiStreamFold();
    if (!limited) return fold;
    const roots = [join(this.realGeminiDir(), "tmp"), ...(home === undefined ? [] : [join(home, ".gemini", "tmp")])];
    return geminiSpendSink({ ...request, maxBudgetUsd: request.maxBudgetUsd! }, this.providerPrice(), fold, roots);
  }

  /** The real gemini directory the private home's parent lives under. */
  private realGeminiDir(): string {
    return brandStateRoot("gemini", loginHome(this.environment));
  }

  override prepareRun(
    request: RunRequest,
    sandboxTrust?: ScodeTrustLevel,
    sandboxOptions?: SandboxOptions,
    launch: LaunchIntent = {}
  ): GeminiExperimentContext {
    const printOnly = launch.printOnly === true;
    if (printOnly && request.experimentMcp) throw new UsageRefusalError("Gemini experiment MCP cannot be prepared for a print-only preview");
    this.budgetRequest = request;
    const limited = request.maxBudgetUsd !== undefined && this.recordsBudget() && this.ownRouteLocal() === undefined;
    if (limited) assertGeminiRecordBudget(request, this.providerPrice());
    const experimentSpec = request.experimentMcp ? readExperimentRunSpec(request) : undefined;
    if (experimentSpec && !request.hermetic && !experimentSpec.control) throw new UsageRefusalError("Gemini experiment requires a private hermetic home");
    const override = this.validatedProvider();
    const tokens = override?.maxOutputTokens;
    const mcp = geminiPlaywrightSettings(request.sandboxed, request.enablePlaywrightMcp, this.executionPathEnv(), request.cwd, request.autonomy);
    // A strict sandbox reaches nothing under the operator's .gemini
    // directory, so every strict launch runs from a private home that
    // inherits the settings file and hard-links the login files.
    // The untrusted preset implies strict, so it takes the same home: the
    // directory is codemux's own, like a hermetic run's, not harness state.
    const strict = sandboxOptions !== undefined && sandboxIsStrict(sandboxOptions, sandboxTrust);
    const effort = request.effort as GeminiEffort | undefined;
    // The run's own-login meter, and a gateway login (src/own-route-gemini.ts), are delivered like an override: API-key authentication in a private home.
    const metered = override === null && (this.ownRouteLocal() !== undefined || geminiGatewayLogin(request, childEnvironment("gemini", request, this.environment)));
    if (metered || request.hermetic || request.resultJson || experimentSpec || geminiToolPolicy(request) !== null || override !== null || mcp.check !== null || strict || effort !== undefined) {
      const home = createGeminiHermeticHome(this.realGeminiDir(), {
          toolsNone: request.tools === "none" || experimentSpec !== undefined,
          apiKeyAuth: override !== null || metered || (!strict && !experimentSpec && !request.hermetic && !request.resultJson && request.tools !== "none" && tokens === undefined && mcp.check === null && effort === undefined),
          printOnly,
          preserveCustomization: !request.hermetic && !experimentSpec && (metered || request.resultJson || request.tools === "none" || override !== null || mcp.check !== null || strict || effort !== undefined),
          providerAuth: override !== null || metered,
          operatorLinks: !strict,
          environment: this.environment,
          outputLimit: tokens === undefined ? undefined : { model: this.modelFor(request.model)!, tokens },
          effort: effort === undefined ? undefined : { level: effort, model: this.modelFor(request.model) },
          mcpServers: mcp.servers,
        });
      try {
        // Strict grants nothing under the operator's .gemini directory, so
        // the private home this launch owns is granted by its own path.
        if (strict && sandboxOptions !== undefined) {
          const directories = [...(sandboxOptions.harnessStateDirs ?? []), home.home];
          assertNoCallerBlockOverStateDirs(sandboxOptions.blockPaths ?? [], directories);
          sandboxOptions.harnessStateDirs = directories;
        }
        if (!printOnly) writeGeminiToolPolicy(home.home, request);
        const context: GeminiExperimentContext = { geminiHermeticHome: home, playwrightMcpCheck: mcp.check, ...(strict ? { geminiStrictHome: true } : {}), ...(metered ? { geminiKeyHome: true } : {}) };
        if (experimentSpec) {
          const experiment = new GeminiExperimentRun(experimentSpec, request.cwd ?? process.cwd(), home.home, this.environment, request.prompt);
          context.experimentGemini = experiment;
          context.stdoutSink = experiment;
          context.experimentRecording = experiment.recordingPath;
        } else {
          context.stdoutSink = this.runSink(request, limited, home.home);
          if (request.resultJson) context.geminiTelemetryPath = prepareGeminiTelemetry(home.home, printOnly);
        }
        return context;
      } catch (error) {
        home.finalize();
        throw error;
      }
    }
    return { stdoutSink: this.runSink(request, limited) };
  }

  override cleanupRunSync(context?: GeminiExperimentContext): void {
    try { context?.experimentGemini?.closeSync(); }
    finally { context?.geminiHermeticHome?.finalize(); }
  }

  override cleanupRun(context?: GeminiExperimentContext): void | Promise<void> {
    if (context?.experimentGemini) return context.experimentGemini.close().finally(() => this.cleanupRunSync(context));
    this.cleanupRunSync(context);
  }

  override getRunEnv(request: RunRequest, context?: GeminiExperimentContext): Record<string, string> {
    if ((request.hermetic || request.resultJson || request.tools === "none" || request.experimentMcp || request.enablePlaywrightMcp || request.effort !== undefined || geminiToolPolicy(request) !== null || this.validatedProvider() !== null) && context?.geminiHermeticHome === undefined) {
      throw new Error("gemini hermetic home was not prepared before launch");
    }
    return { ...this.providerEnv(request.model), ...(context?.geminiTelemetryPath ? geminiTelemetryEnvironment(context.geminiTelemetryPath) : {}),
      ...context?.experimentGemini?.environment };
  }


  override mapAutonomy(level: AutonomyLevel): string[] {
    switch (level) {
      case "read-only":
        return ["--approval-mode", "plan"];
      case "low":
        return ["--approval-mode", "default"];
      case "medium":
        // auto_edit denies shell commands headless; scode is the boundary.
        return ["--approval-mode", "yolo"];
      case "high":
        return ["--approval-mode", "yolo"];
    }
  }

  buildRunCommand(request: RunRequest, context?: GeminiExperimentContext): string[] {
    if (request.experimentMcp && !context?.experimentGemini) throw new Error("Gemini experiment was not prepared");
    const isolated = context?.geminiKeyHome === true || request.hermetic || request.resultJson || request.experimentMcp || request.tools === "none" || request.enablePlaywrightMcp || request.effort !== undefined || this.validatedProvider() !== null || context?.geminiStrictHome === true;
    // Run and session commands carry the native home redirect in argv.
    // The interactive lifecycle carries it in its prepared environment.
    // Both keep HOME unchanged and put mirrors under the real .gemini root.
    const unprepared = join(this.realGeminiDir(), ".codemux-hermetic", "unprepared");
    const cmd = isolated
      ? ["env", `GEMINI_CLI_HOME=${context?.geminiHermeticHome?.home ?? unprepared}`, "gemini"]
      : ["gemini"];
    cmd.push("--sandbox=false");
    // Gemini 0.60.0 refuses a headless run in a folder its own trust list
    // does not hold (folderTrustCheck, exit 55) and otherwise downgrades
    // the approval mode to default. The caller chose this directory and
    // scode is the boundary, so a sandboxed run trusts it for this one
    // process. An unsandboxed run keeps Gemini's own trust check.
    if (request.sandboxed) cmd.push("--skip-trust");
    if (request.experimentMcp || geminiToolPolicy(request) !== null || (context?.geminiHermeticHome !== undefined && geminiWebGrant(request) !== null)) {
      cmd.push("--policy", join(context?.geminiHermeticHome?.home ?? unprepared, GEMINI_POLICY_FILENAME));
    } else if (geminiWebGrant(request) !== null) {
      cmd.push("--policy", GEMINI_WEB_GRANT_PATH);
    }

    const model = this.modelFor(request.model);
    if (model) {
      cmd.push("-m", model);
    }

    if (request.autonomy) {
      cmd.push(...this.mapAutonomy(request.autonomy));
    }

    // Every run reads the stream-json wire: the json format drops the text
    // written before the last tool request, and the text format glues
    // messages together (src/gemini-stream-answer.ts, lane AN1).
    cmd.push("--output-format", "stream-json");

    // The empty flag selects headless mode; the exact prompt arrives on stdin.
    // Gemini 0.60.0 readStdin() uses piped input verbatim (2026-11-09).
    cmd.push("-p", "");

    return cmd;
  }

  override getStdinInput(request: RunRequest): string {
    return request.prompt;
  }

  override getTuiEnv(model?: string): Record<string, string> {
    return this.providerEnv(model);
  }

  /** Both interactive launch paths own this environment until finalize.
   * Gemini 0.60.0 reads GEMINI_CLI_HOME before global settings discovery
   * (bundle/chunk-M6NSK26M.js homedir/getGlobalGeminiDir, 2026-11-09).
   * The mirror stays under the real .gemini state root; scode selects that
   * root through HOME, which this hook leaves intact (scode:2058). */
  override prepareTuiEnvironment(
    model?: string, _autonomy?: AutonomyLevel, effort?: ReasoningEffort,
    _sandboxed?: boolean, _passthroughEnv?: readonly string[], printOnly = false
  ) {
    const env = this.providerEnv(model);
    const override = this.validatedProvider();
    // An effort level rides the same settings carrier as on a run
    // (gemini-settings.ts), in a private home that lives until the TUI exits.
    const level = effort as GeminiEffort | undefined;
    // Every override launch selects API-key authentication in a private
    // settings file (see providerAuth in gemini-hermetic.ts).
    if (override === null && level === undefined) return { env, finalize: () => {} };
    if (printOnly) return { env: { ...env, GEMINI_CLI_HOME: previewHome(this.realGeminiDir()) }, finalize: previewFinalize };
    const home = createGeminiHermeticHome(this.realGeminiDir(), {
      apiKeyAuth: override !== null, preserveCustomization: true, printOnly, providerAuth: override !== null,
      environment: this.environment,
      outputLimit: override?.maxOutputTokens === undefined ? undefined : { model: this.modelFor(model)!, tokens: override.maxOutputTokens },
      effort: level === undefined ? undefined : { level, model: this.modelFor(model) },
    });
    return { env: { ...env, GEMINI_CLI_HOME: home.home }, finalize: home.finalize };
  }

  override processRunResult(result: RunResult, request: RunRequest, context?: GeminiExperimentContext): RunResult {
    const model = { ...request, model: this.modelFor(request.model) };
    if (context?.experimentGemini) return geminiStreamResult(result, model, context.experimentRecording ?? undefined, context.experimentGemini.evidencePath);
    // The fold shed tool results; the scan covers them (stream-marker-scan.ts).
    const sink = context?.stdoutSink;
    const processed = (): RunResult => withStreamScanSurface(geminiStreamResult(result, model, undefined, context?.geminiTelemetryPath), result.stdout, sink);
    return sink instanceof StreamSpendSink ? streamSpendResult(result, request, sink.watch, GEMINI_ANSWER_FIELD, processed) : processed();
  }

  override validateRunRequest(request: RunRequest): void {
    this.budgetRequest = request;
    super.validateRunRequest(request);
    assertGeminiNoneModel(request.effort, this.modelFor(request.model));
    const workdir = validateWorkingDirectory(request.cwd) ?? process.cwd();
    if (request.experimentProjectSettings) {
      if (this.validatedProvider()?.maxOutputTokens !== undefined) {
        throw new UsageRefusalError("gemini project settings can override provider output token caps; omit one of these options");
      }
      validateGeminiProjectSettings({
        agent: "gemini", hermetic: request.hermetic === true,
        autonomy: request.autonomy ?? "read-only", sandbox: request.sandboxed === true,
        cwd: workdir, tools: request.tools, experimentMcp: request.experimentMcp,
        passthroughEnv: request.passthroughEnv,
      });
    } else {
      assertNoGeminiProjectExecutionConfig(workdir);
    }
    if (!geminiSystemSettingsLoadable()) assertNoGeminiRepositoryEnv(workdir);
    if (request.hermetic) {
      // Inside scode the workspace files are hidden instead (src/hermetic-shadow.ts).
      const shadowed = shadowsHermeticInstructions(request);
      if (request.cwd === undefined && !shadowed) {
        throw new UsageRefusalError("gemini isolation requires an explicit --cwd owned by this run");
      }
      if (request.passthroughEnv?.includes("GEMINI_CLI_HOME")) {
        throw new UsageRefusalError("gemini isolation owns GEMINI_CLI_HOME; remove --pass-env GEMINI_CLI_HOME");
      }
      // The workspace channels the private home cannot close: the context
      // file GEMINI.md (DEFAULT_CONTEXT_FILENAME, chunk-VCAJDPDX.js) and
      // the .gemini/ workspace settings and policy directory. A dangling
      // symlink counts (lstat): the harness resolves it.
      if (!request.experimentProjectSettings && !shadowed) {
        assertCleanInstructionFiles("gemini", validateWorkingDirectory(request.cwd)!, [
          "GEMINI.md",
          ".gemini",
          ".agents/skills",
        ]);
      }
    }
    // Fail before launch on a half-configured override, and surface the
    // model requirement early: gemini's own default would otherwise
    // silently answer through the operator's gateway.
    this.modelFor(request.model);
  }

  override validateTuiRequest(
    model?: string,
    cwd?: string,
    autonomy: AutonomyLevel = "read-only",
    effort?: ReasoningEffort,
    passthroughEnv: readonly string[] = [],
    enablePlaywrightMcp = false
  ): void {
    this.validateTuiSettingsRequest(model, cwd, autonomy, effort, passthroughEnv, enablePlaywrightMcp);
    if (enablePlaywrightMcp) {
      throw new UsageRefusalError("gemini Playwright MCP requires a run settings context; TUI delivery is not implemented");
    }
  }

  /** Validate workspace settings before creating any private mirror.
   * The MCP helper also uses this entry point while public attachment
   * still depends on the unapplied shared whitelist/lifecycle patch. */
  validateTuiSettingsRequest(
    model?: string, cwd?: string, autonomy: AutonomyLevel = "read-only", effort?: ReasoningEffort,
    passthroughEnv: readonly string[] = [], enablePlaywrightMcp = false
  ): void {
    // The helper carries MCP itself; the public CLI's shared whitelist
    // remains a separate gate until its integration patch is applied.
    super.validateTuiRequest(model, cwd, autonomy, effort, passthroughEnv, false);
    assertGeminiNoneModel(effort, this.modelFor(model));
    if (typeof enablePlaywrightMcp !== "boolean") throw new Error("enablePlaywrightMcp must be a boolean");
    const workdir = validateWorkingDirectory(cwd) ?? process.cwd();
    assertNoGeminiProjectExecutionConfig(workdir);
    if (!geminiSystemSettingsLoadable()) assertNoGeminiRepositoryEnv(workdir);
    this.modelFor(model);
  }

  buildTuiCommand(
    model?: string,
    autonomy?: AutonomyLevel,
    _effort?: ReasoningEffort,
    _sandboxed?: boolean
  ): string[] {
    const cmd = ["gemini", "--sandbox=false"];
    const resolvedModel = this.modelFor(model);
    if (resolvedModel) {
      cmd.push("-m", resolvedModel);
    }
    if (autonomy) {
      cmd.push(...this.mapAutonomy(autonomy));
    }
    return cmd;
  }

  /** The gemini login read: the oauth creds file, or an API key. */
  override loginState(): LoginState {
    return geminiLoginState(loginHome(this.environment), this.environment);
  }
}
