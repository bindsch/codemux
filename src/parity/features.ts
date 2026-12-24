import type { AgentId } from "../types.js";
import { NARROW_FEATURES, type NarrowFeature } from "./narrow-features.js";

/** Public capability cells. Conditional support has its own narrower cell. */
export const BASE_FEATURES = [
  "run.sandbox-login-store", "check.sandbox-login-store", "session.sandbox-login-store", "tui.sandbox-login-store",
  "run.sandbox-no-login-store", "check.sandbox-no-login-store", "session.sandbox-no-login-store", "tui.sandbox-no-login-store",
  "run.sandbox-strict", "check.sandbox-strict", "session.sandbox-strict", "tui.sandbox-strict",
  "run.model", "run.autonomy.all-four", "run.effort", "run.effort.none-native",
  "run.hermetic", "run.hermetic.any-cwd",
  "run.tools-none", "run.tools-none.writable-autonomy", "run.tools-none.plain",
  "run.result-json", "run.events-out", "run.empty-answer-fails", "run.answer-complete", "run.served-model-evidence", "run.max-budget-usd",
  "run.provider-override", "run.provider-override.max-output-tokens",
  "run.provider-override.max-context-tokens", "run.no-web",
  "run.experiment-project-settings", "run.experiment-mcp", "run.playwright-mcp",
  "run.prompt-stdin", "run.usage", "run.cost",
  "check.experiment-mcp", "check.hermetic", "check.provider-override.served-model",
  "tui.model", "tui.effort", "tui.provider-override",
  "session.driver", "session.interrupt", "session.resume", "session.rebind-cwd", "session.tools",
  "session.provider-override", "session.experiment-project-settings",
  "session.permission-policy-deny", "session.print-sandbox", "session.playwright-mcp",
  "session.usage", "session.hermetic", "session.final", "session.private-home", "session.harness-home",
  "session.empty-answer-fails",
] as const;

export type BaseFeature = (typeof BASE_FEATURES)[number];
/** Every cell the gate reads: the broad cells, then the narrow ones (narrow-features.ts). */
export const PARITY_FEATURES: readonly (BaseFeature | NarrowFeature)[] = [...BASE_FEATURES, ...NARROW_FEATURES];
export type ParityFeature = BaseFeature | NarrowFeature;
/** Shared sandbox controls are declared once for every harness. */
type HarnessFeature = Exclude<BaseFeature, `${string}.sandbox-no-login-store` | `${string}.sandbox-login-store`>;
export type RunFeature = Extract<HarnessFeature, `run.${string}` | `check.${string}`>;
export type TuiFeature = Extract<HarnessFeature, `tui.${string}`>;
export type SessionFeature = Extract<HarnessFeature, `session.${string}`>;
export type ParityTest = `tests/${string}.test.ts`;

export type FeatureState =
  | { state: "supported"; test: ParityTest; note?: string }
  | { state: "harness-limitation"; reason: string; evidence: string; refusal: string; test: ParityTest };

export type ParityDeclaration = Readonly<Record<AgentId, Readonly<Record<ParityFeature, FeatureState>>>>;

/** The one rule of the Playwright code-execution tools, stated in every
 * Playwright cell (src/playwright-code-tools.ts). */
export const PLAYWRIGHT_CODE_TOOLS_RULE = "At read-only and low the server is attached without its code-execution tools (browser_run_code*): " +
  "codemux's MCP tool filter runs in front of it, removes them from the tool list and refuses a call of one. At medium and high the server is attached with them. " +
  "The same rule holds on run, session turns and the TUI.";
/** A Playwright cell's note: the cell's own text, then the rule. */
export function playwrightNote(note?: string): string {
  return note === undefined ? PLAYWRIGHT_CODE_TOOLS_RULE : `${note} ${PLAYWRIGHT_CODE_TOOLS_RULE}`;
}

/** A supported Playwright cell that is defined elsewhere, with the rule added to its note. */
export function withPlaywrightRule(cell: FeatureState): FeatureState {
  if (cell.state !== "supported") throw new Error("the Playwright rule is stated on a supported cell only");
  return { ...cell, note: playwrightNote(cell.note) };
}

export function supported(test: ParityTest, note?: string): FeatureState {
  return { state: "supported", test, ...(note === undefined ? {} : { note }) };
}

export function limitation(reason: string, evidence: string, refusal: string, test: ParityTest): FeatureState {
  return { state: "harness-limitation", reason, evidence, refusal, test };
}

/** Every session agent opens a caller-owned home; the per-agent recipes are in src/session/harness-home.ts. */
export function sessionHarnessHome(agent: AgentId): FeatureState {
  if (agent === "claude" || agent === "zai" || agent === "codex") {
    return supported("tests/session-cli-harness-home-launch.test.ts");
  }
  if (agent === "cline") {
    return supported("tests/session-cli-cline-harness-home.test.ts",
      "Requires a provider override: Cline's provider settings file stores API keys beside settings. Requested options ride overlay files under <home>/.cline.");
  }
  return supported("tests/session-harness-home-agents.test.ts",
    "Caller-owned native roots preserve settings and login links; mixed credential stores require a provider override.");
}
