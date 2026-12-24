import type { AgentId } from "../types.js";
import type { ParityTest } from "./features.js";
import { MORE_NARROW_FEATURES } from "./narrow-more-features.js";

/** Narrow cells: one condition of a broader feature each. A broader cell
 * says the feature works on some route; a narrow cell says it works on the
 * plain route as well (the harness's own login, no --hermetic, no special
 * autonomy, any model, any directory), or on one more surface. A harness
 * that refuses there, or reports nothing there, is a gap in that cell and
 * blocks the release like any other gap. */
export const FIRST_NARROW_FEATURES = [
  // run: spend limit
  "run.max-budget-usd.own-login", "run.max-budget-usd.provider-override", "run.max-budget-usd.restricted-network",
  "run.max-budget-usd.with-experiment-mcp", "run.max-budget-usd.every-model",
  // run: reporting
  "run.cost.own-login", "run.served-model-evidence.own-login", "run.usage.all-token-fields",
  "run.answer-complete.truncation-signal", "run.result-json.session-id", "run.result-json.common-answer-field",
  "run.result-json.restricted-network", "run.events-out.tool-events",
  // run: isolation and tools
  "run.hermetic.own-login", "run.hermetic.unsandboxed", "run.hermetic.without-cwd", "run.tools-none.writable-autonomy.plain", "run.hermetic.any-cwd.unsandboxed", "run.hermetic.keeps-model-preference",
  "run.tools-none.own-login", "run.playwright-mcp.plain", "run.no-web.unsandboxed",
  "run.effort.without-model", "run.effort.none.every-model", "run.prompt.any-text", "run.every-installed-binary",
  // run: sandbox network and trust
  "run.sandbox-provider-net.own-login", "run.sandbox-trust-untrusted.own-login",
  // run: experiment and provider override
  "run.experiment-mcp.own-login", "run.experiment-mcp.unchanged-schema", "run.experiment-project-settings.every-autonomy",
  "run.provider-override.single-token-cap", "run.provider-override.max-context-tokens.compacts",
  // check
  "check.hermetic.with-options", "check.hermetic.session", "check.tools-none.print-sandbox",
  // session
  "session.effort", "session.tools.plain", "session.permission-policy-deny.plain",
  "session.permission-policy-deny.with-project-settings", "session.playwright-mcp.plain",
  "session.permission-channel", "session.permission-channel.every-low-session", "session.permission-channel.same-asking-rule", "session.steer", "session.steer.first-turn", "session.user-during-turn", "session.deltas", "session.file-changes",
  "session.usage-stream", "session.usage-stream.own-login", "session.deltas.own-login", "session.max-budget-usd", "session.hermetic.own-login", "session.hermetic.any-cwd",
  "session.private-home.created", "session.final.removes-home", "session.resume.repeated",
  "session.interrupt.keeps-work", "session.interrupt.first-turn", "session.rebind-cwd.keeps-native-id", "session.harness-home.own-login",
  "session.provider-override.max-output-tokens", "session.provider-override.max-context-tokens",
  "session.sandbox-provider-net.own-login",
  // tui
  "tui.playwright-mcp", "tui.effort.without-model", "tui.max-budget-usd", "tui.operator-customization",
  "tui.provider-override.max-output-tokens", "tui.provider-override.max-context-tokens",
] as const;

export type FirstNarrowFeature = (typeof FIRST_NARROW_FEATURES)[number];
/** Every narrow cell: the first set, then narrow-more-features.ts. */
export const NARROW_FEATURES = [...FIRST_NARROW_FEATURES, ...MORE_NARROW_FEATURES] as const;
export type NarrowFeature = (typeof NARROW_FEATURES)[number];

/** Where the current behavior is written in codemux's own source: the
 * narrow test reads the file and requires the text. */
export interface NarrowPin { file: string; text: string }

export interface NarrowGap {
  agents: readonly AgentId[];
  /** What happens on these harnesses, and why the code says so. */
  reason: string;
  /** The refusal text, or the reported value, a caller sees. */
  refusal: string;
  pin: NarrowPin;
}

export interface NarrowCell {
  /** What `supported` means in this cell. */
  means: string;
  gaps: readonly NarrowGap[];
}

export const NARROW_TEST: ParityTest = "tests/parity-narrow.test.ts";
/** The day the pins were read. */
export const NARROW_READ = "2026-12-23";

export function gap(agents: readonly AgentId[], reason: string, refusal: string, file: string, text: string): NarrowGap {
  return { agents, reason, refusal, pin: { file, text } };
}
