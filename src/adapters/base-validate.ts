/** The request validators of BaseAdapter, split from src/adapters/base.ts:
 * the row-by-row capability validation every adapter shares, written once
 * as free functions over the members they read. BaseAdapter's methods
 * delegate here; subclasses keep overriding and calling super. */

import { METER_BUDGET_AGENTS, RECORD_BUDGET_AGENTS } from "../provider-meter/route.js";
import { validateExperimentRequest } from "../experiment-mcp.js";
import { resolveInstructionDir } from "../claude-family.js";
import { assertProjectSettingsAgent } from "../claude-project-settings.js";
import { cwdProjectSettingsRequest, isCwdProjectSettingsAgent, validateCwdProjectSettings } from "../cwd-project-settings.js";
import { assertNoProjectRedirectFiles, assertProjectCommandsHeld } from "../project-command-keys.js";
import {
  MAX_ARGV_PROMPT_BYTES,
  validateTimeout,
} from "../process-runner.js";
import {
  BUDGET_USD_PATTERN,
  UsageRefusalError,
  validateAutonomy,
  validateEffort,
  validateEnvironmentNames,
  validateModelName,
  validatePrompt,
  validateWorkingDirectory,
} from "../validation.js";
import { playwrightMcpRidesHermetic } from "../mcp.js";
import { TOOL_SELECTIONS, isToolSelection } from "../types.js";
import type {
  AdapterCapabilities,
  AgentId,
  AutonomyLevel,
  ReasoningEffort,
  RunRequest,
} from "../types.js";

/** The BaseAdapter members the validators read — the class satisfies this
 * structurally, so no import cycle and no protected access is needed. */
export interface ValidationAdapter {
  readonly id: AgentId;
  capabilities(): AdapterCapabilities;
  promptInArgv(request: RunRequest): boolean;
  supportsTuiModel(): boolean;
  supportsTuiAutonomy(): boolean;
  supportsTuiEffort(): boolean;
  assertNoUnsupportedProviderOverride(): void;
  /** Set on an adapter whose launch has the provider meter (BaseAdapter.meteredCommand). */
  readonly meteredCommand?: boolean;
  /** The key of the adapter's meter route (BaseAdapter.meterRouteKey). */
  meterRouteKey?(): object;
  carriesProviderKey?(passthroughEnv?: readonly string[]): boolean;
  assertNoPassedCredentialsWithProjectCommands?(request: RunRequest): void;
  defaultRouteUpstream?(request?: RunRequest): string | null;
  /** Why a default-route harness has no meter on this run, when its own config hides the route. */
  defaultRouteRefusal?(request?: RunRequest): string | null;
  providerOverride?(): { baseUrl?: string } | null;
  /** The launch keeps a spend limit from the harness's own request records (BaseAdapter.recordsBudget). */
  recordsBudget?(): boolean;
}

export function validateRunRequestFor(
  adapter: ValidationAdapter,
  request: RunRequest
): void {
  if (typeof request !== "object" || request === null) {
    throw new Error("run request must be an object");
  }
  if (request.agent !== adapter.id) {
    throw new Error(
      `request agent '${request.agent}' does not match adapter '${adapter.id}'`
    );
  }
  validateExperimentRequest(request);
  const caps = adapter.capabilities();
  if (!caps.supportsNonInteractive) {
    throw new UsageRefusalError(`${adapter.id} does not support non-interactive execution`);
  }
  adapter.assertNoUnsupportedProviderOverride();
  // Validated like every other boolean before the agent check reads it
  // (review round 9, edges): a programmatic caller can pass any truthy
  // value, and an unmapped agent's request must be refused on the value.
  if (request.experimentProjectSettings !== undefined && typeof request.experimentProjectSettings !== "boolean") {
    throw new Error("experimentProjectSettings must be a boolean");
  }
  if (request.experimentProjectSettings) {
    assertProjectSettingsAgent(adapter.id);
    // The working-directory harnesses' gate (--hermetic, scode, clean
    // ancestors), here so that no path skips it: agy, goose and droid ran
    // it only in their hermetic branch while lifting their
    // executable-config refusal on the flag alone (review 20).
    if (isCwdProjectSettingsAgent(adapter.id)) validateCwdProjectSettings(cwdProjectSettingsRequest(request));
    // One rule for every harness (src/project-command-keys.ts), on a launch
    // that carries a provider key: a project file that names the endpoint
    // is refused, and project settings that run commands are accepted only
    // while the provider meter holds the key. A harness on its own login
    // carries no such key and loads its project as it natively does.
    if (adapter.carriesProviderKey?.(request.passthroughEnv) !== false) {
      adapter.assertNoPassedCredentialsWithProjectCommands?.(request);
      assertNoProjectRedirectFiles(request);
      assertProjectCommandsHeld(request, adapter.meterRouteKey?.());
    }
  }
  validatePrompt(request.prompt);
  if (request.model !== undefined) {
    validateModelName(request.model);
    if (!caps.supportsModel) {
      throw new UsageRefusalError(`${adapter.id} does not support model selection`);
    }
  }
  const autonomy = validateAutonomy(request.autonomy);
  if (
    autonomy !== undefined &&
    (!caps.supportsAutonomy || !caps.autonomyLevels.includes(autonomy))
  ) {
    throw new UsageRefusalError(`${adapter.id} does not support autonomy level '${autonomy}'`);
  }
  const effort = validateEffort(request.effort);
  if (
    effort !== undefined &&
    (!caps.supportsEffort || !caps.effortLevels.includes(effort))
  ) {
    throw new UsageRefusalError(`${adapter.id} does not support reasoning effort '${effort}'`);
  }
  validateWorkingDirectory(request.cwd);
  validateEnvironmentNames(request.passthroughEnv);
  if (request.web !== undefined && typeof request.web !== "boolean") {
    throw new Error("web must be a boolean");
  }
  if (request.sandboxed !== undefined && typeof request.sandboxed !== "boolean") {
    throw new Error("sandboxed must be a boolean");
  }
  if (request.enablePlaywrightMcp !== undefined && typeof request.enablePlaywrightMcp !== "boolean") {
    throw new Error("enablePlaywrightMcp must be a boolean");
  }
  if (request.enablePlaywrightMcp === true) {
    // The CLI's rules, in the shared validator where a programmatic
    // request meets them too (review round 147). Every adapter builds a
    // carrier for the server (PLAYWRIGHT_MCP_AGENTS), so no agent is
    // refused by name here; an adapter adds its own conditions.
    if (request.sandboxed !== true) {
      throw new UsageRefusalError("--enable-playwright-mcp requires --sandbox");
    }
    // The CLI's third rule, for the same reason: a hermetic run starts
    // the harness with its MCP servers off, and a run with no tools has
    // nothing to call the server with, so either would accept an option
    // that cannot take effect.
    // OpenHands is the exception for --hermetic alone: its carrier is the
    // hermetic run's private persistence directory.
    if ((request.hermetic === true && !playwrightMcpRidesHermetic(adapter.id)) || request.tools === "none") {
      throw new UsageRefusalError("--hermetic and --tools none cannot be combined with --enable-playwright-mcp");
    }
    // On the Claude family a headless run grants the browser's tools, and
    // the browser fetches the pages --no-web is there to deny (review of
    // 2.0.5). The other agents keep their own rule for the pair: Kimi's
    // policy, for one, turns off its web tools and keeps the browser.
    if (request.web === false && (adapter.id === "claude" || adapter.id === "zai")) {
      throw new UsageRefusalError("--no-web cannot be combined with --enable-playwright-mcp: the browser fetches the pages --no-web is there to deny");
    }
  }
  if (request.hermetic !== undefined && typeof request.hermetic !== "boolean") {
    throw new Error("hermetic must be a boolean");
  }
  if (request.resultJson !== undefined && typeof request.resultJson !== "boolean") {
    throw new Error("resultJson must be a boolean");
  }
  if (request.resultJson && !caps.supportsResultJson) {
    // Refuse rather than run and return plain text: a caller that asked for usage and got
    // none would record a run as costing nothing.
    throw new UsageRefusalError(
      `${adapter.id} cannot return a structured result envelope; --result-json is unsupported`
    );
  }
  if (request.maxBudgetUsd !== undefined) {
    // The CLI parses the flag before the request exists, so a programmatic
    // caller is the only one that can hand over a raw value: the same
    // shape rule applies to it before the capability is read.
    // The same shape the CLI accepts (BUDGET_USD_PATTERN): a programmatic
    // 0.001, 1e100, or eleven-digit amount would otherwise reach the
    // harness rounded or as a cap the caller did not write (review round
    // 277).
    if (
      typeof request.maxBudgetUsd !== "number" ||
      !Number.isFinite(request.maxBudgetUsd) ||
      request.maxBudgetUsd <= 0 ||
      !BUDGET_USD_PATTERN.test(String(request.maxBudgetUsd))
    ) {
      throw new UsageRefusalError(
        "maxBudgetUsd must be a positive amount with at most ten integer digits and two fraction digits"
      );
    }
    // A provider-override run's meter keeps the limit for a harness that has none.
    // So does the default-route meter of a harness whose own endpoint can sit behind it.
    const metered = adapter.meteredCommand === true && caps.supportsProviderOverride === true &&
      (adapter.providerOverride?.()?.baseUrl !== undefined || (adapter.defaultRouteUpstream?.(request) ?? null) !== null);
    // A meter-kept limit (METER_BUDGET_AGENTS) exists only where a meter
    // runs: a session, a TUI, or a run whose endpoint is not known has none.
    // agy on its own login keeps the limit from its own request records instead.
    // Cursor keeps it from its own chat record, on run and check only (RECORD_BUDGET_AGENTS).
    if ((!caps.budgetLimit || METER_BUDGET_AGENTS.has(adapter.id) || RECORD_BUDGET_AGENTS.has(adapter.id)) && !metered && adapter.recordsBudget?.() !== true) {
      // A dropped limit would run uncapped under a caller who set one, so
      // the request is refused before any spawn, the same rule
      // --result-json has.
      const hidden = adapter.meteredCommand === true && adapter.providerOverride?.()?.baseUrl === undefined
        ? adapter.defaultRouteRefusal?.(request) ?? null : null;
      // An unmetered run would spend without the limit: refused, with the cause.
      if (hidden !== null) {
        throw new UsageRefusalError(
          `${adapter.id} keeps --max-budget-usd through codemux's provider meter, and this run has none: ${hidden}; ` +
          "remove that setting, or name the endpoint with a provider override"
        );
      }
      throw new UsageRefusalError(
        `${adapter.id} has no spend limit flag; --max-budget-usd is unsupported`
      );
    }
  }
  if (request.hermetic && !caps.supportsHermetic) {
    // Capabilities explicitly opt in; docs/isolation.md records each
    // supported mechanism and its verification evidence, including
    // Antigravity.
    throw new UsageRefusalError(
      `${adapter.id} has no verified hermetic mode; see docs/isolation.md`
    );
  }
  if (request.tools !== undefined) {
    if (typeof request.tools !== "string" || !isToolSelection(request.tools)) {
      throw new Error(`tools must be one of: ${TOOL_SELECTIONS.join(", ")}`);
    }
    if (request.tools === "none" && !caps.supportsToolSelection) {
      throw new UsageRefusalError(
        `${adapter.id} cannot remove its built-in tools; see docs/isolation.md`
      );
    }
  }
  if (request.instructionDirs !== undefined) {
    if (!Array.isArray(request.instructionDirs)) {
      throw new Error("instructionDirs must be an array of directories");
    }
    // A relative instruction directory reaches the harness unchanged
    // (--add-dir, --read), and the harness resolves it against the run's
    // working directory — the same base the spawn uses — so that is the
    // tree it is validated against. Resolving against codemux's own
    // process directory passed or refused for the wrong repository
    // (review round 232).
    const base = request.cwd ?? process.cwd();
    for (const dir of request.instructionDirs) {
      // The raw entry is judged first: resolving an empty string against
      // the base would make it the working directory itself, pass, and
      // reach the harness as an empty argument (review round 241).
      if (typeof dir !== "string" || dir.length === 0 || dir.includes("\0")) {
        throw new UsageRefusalError("instructionDirs entries must be non-empty paths without NUL bytes");
      }
      validateWorkingDirectory(resolveInstructionDir(dir, base));
    }
  }
  if (request.timeoutMs !== undefined) validateTimeout(request.timeoutMs);
  // The argv rules key on where the prompt goes (promptInArgv), not on
  // whether getStdinInput is null: aider's stdin carries canned declines
  // and its prompt rides --message-file, so aider reports false and skips
  // both rules (review round 153). Where the prompt is in argv, the NUL
  // refusal is a usage error before launch, since a NUL cannot survive real
  // argv, and the bound keeps the launch inside the OS limit.
  if (adapter.promptInArgv(request)) {
    if (request.prompt.includes("\0")) {
      throw new UsageRefusalError(`${adapter.id} cannot pass a NUL byte in an argv prompt`);
    }
    if (Buffer.byteLength(request.prompt, "utf8") > MAX_ARGV_PROMPT_BYTES) {
      throw new UsageRefusalError(
        `${adapter.id} passes prompts in argv; prompt exceeds the ${MAX_ARGV_PROMPT_BYTES}-byte safe limit`
      );
    }
  }
}

export interface TuiValidationInput {
  model?: string;
  cwd?: string;
  autonomy?: AutonomyLevel;
  effort?: ReasoningEffort;
  passthroughEnv?: readonly string[];
  enablePlaywrightMcp?: boolean;
}

export function validateTuiRequestFor(
  adapter: ValidationAdapter,
  input: TuiValidationInput
): void {
  const {
    model,
    cwd,
    autonomy = "read-only",
    effort,
    passthroughEnv = [],
    enablePlaywrightMcp = false,
  } = input;
  const caps = adapter.capabilities();
  if (!caps.supportsInteractive) {
    throw new UsageRefusalError(`${adapter.id} does not support interactive execution`);
  }
  adapter.assertNoUnsupportedProviderOverride();
  if (model !== undefined) {
    validateModelName(model);
    if (!adapter.supportsTuiModel()) {
      throw new UsageRefusalError(`${adapter.id} does not support model selection in TUI mode`);
    }
  }
  validateAutonomy(autonomy);
  if (!adapter.supportsTuiAutonomy()) {
    throw new UsageRefusalError(`${adapter.id} does not support autonomy in TUI mode`);
  }
  if (!caps.autonomyLevels.includes(autonomy)) {
    throw new UsageRefusalError(`${adapter.id} does not support autonomy level '${autonomy}'`);
  }
  if (effort !== undefined) {
    validateEffort(effort);
    if (!adapter.supportsTuiEffort() || !caps.effortLevels.includes(effort)) {
      throw new UsageRefusalError(
        `${adapter.id} does not support reasoning effort '${effort}' in TUI mode`
      );
    }
  }
  validateWorkingDirectory(cwd);
  validateEnvironmentNames(passthroughEnv);
  if (typeof enablePlaywrightMcp !== "boolean") {
    throw new Error("enablePlaywrightMcp must be a boolean");
  }
}
