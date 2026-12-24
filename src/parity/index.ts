import { AGENT_IDS, type AgentId } from "../types.js";
import { RUN_DECLARATIONS } from "./declarations-run.js";
import { SESSION_DECLARATIONS } from "./declarations-session.js";
import { TUI_DECLARATIONS } from "./declarations-tui.js";
import type { ParityDeclaration, ParityFeature } from "./features.js";
import { supported } from "./features.js";
import { withCitationFixes } from "./citations.js";
import { narrowDeclaration } from "./narrow.js";

const LOGIN_STORE_NOTE = "The option is accepted on every harness, is off by default, and --sandbox-no-login-store wins over it. Which harnesses it grants the login store of the operating system to is in run.sandbox-login-store.grants-os-store.";
const LOGIN_STORE_DECLARATIONS = {
  "run.sandbox-login-store": supported("tests/sandbox-login-store-parity.test.ts", LOGIN_STORE_NOTE),
  "check.sandbox-login-store": supported("tests/sandbox-login-store-parity.test.ts", LOGIN_STORE_NOTE),
  "session.sandbox-login-store": supported("tests/sandbox-login-store-parity.test.ts", LOGIN_STORE_NOTE),
  "tui.sandbox-login-store": supported("tests/sandbox-login-store-parity.test.ts", LOGIN_STORE_NOTE),
  "run.sandbox-no-login-store": supported("tests/sandbox-no-login-store-parity.test.ts"),
  "check.sandbox-no-login-store": supported("tests/sandbox-no-login-store-parity.test.ts"),
  "session.sandbox-no-login-store": supported("tests/sandbox-no-login-store-parity.test.ts"),
  "tui.sandbox-no-login-store": supported("tests/sandbox-no-login-store-parity.test.ts"),
};

function declaration(agent: AgentId) {
  return { ...withCitationFixes(agent, { ...RUN_DECLARATIONS[agent], ...SESSION_DECLARATIONS[agent], ...TUI_DECLARATIONS[agent] }), ...LOGIN_STORE_DECLARATIONS, ...narrowDeclaration(agent) };
}

/** Every adapter and feature is explicit: additions must pass type checking. */
export const PARITY = {
  agy: declaration("agy"), aider: declaration("aider"), claude: declaration("claude"),
  cline: declaration("cline"), codex: declaration("codex"), copilot: declaration("copilot"),
  cursor: declaration("cursor"), droid: declaration("droid"), goose: declaration("goose"),
  gemini: declaration("gemini"), kimi: declaration("kimi"), opencode: declaration("opencode"),
  openhands: declaration("openhands"), pi: declaration("pi"), qwen: declaration("qwen"),
  zai: declaration("zai"),
} satisfies ParityDeclaration;

export function agentsSupporting(feature: ParityFeature): AgentId[] {
  return AGENT_IDS.filter((agent) => PARITY[agent][feature].state === "supported");
}

export { BASE_FEATURES, PARITY_FEATURES } from "./features.js";
export { NARROW_FEATURES } from "./narrow-features.js";
export { NARROW_CELLS } from "./narrow.js";
export type { BaseFeature, FeatureState, ParityDeclaration, ParityFeature } from "./features.js";
export type { NarrowFeature } from "./narrow-features.js";
