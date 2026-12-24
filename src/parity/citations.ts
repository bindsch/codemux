import type { AgentId } from "../types.js";
import type { BaseFeature, FeatureState, ParityTest } from "./features.js";

const PLAIN: ParityTest = "tests/parity-plain.test.ts";

/** Corrected test citations (2026-12-23). The declarations cited, for
 * these cells, a test file that names the harness and not the feature: a
 * run test for a session cell, an override test for a plain cell.
 * tests/parity-citations.test.ts now requires the cited file to name the
 * feature; each entry here is the file that does. The file was chosen by
 * its content naming the harness and the feature; nobody reran it against
 * the cell's claim. */
export const CITATION_FIXES: Readonly<Record<AgentId, Partial<Record<BaseFeature, ParityTest>>>> = {
  agy: { "session.playwright-mcp": "tests/agy-playwright-run.test.ts" },
  aider: {},
  claude: { "check.provider-override.served-model": "tests/provider-override-mappings-claude.test.ts",
    "session.provider-override": "tests/session-claude-command.test.ts", "session.playwright-mcp": "tests/session-claude-command.test.ts" },
  cline: {},
  codex: {},
  copilot: { "session.provider-override": "tests/session-cli-turn-launch.test.ts",
    "run.hermetic.any-cwd": "tests/hermetic-harness-mappings-aider-droid-copilot.test.ts" },
  cursor: { "session.print-sandbox": "tests/session-cli-command.test.ts", "session.playwright-mcp": "tests/review22-playwright-code-tools.test.ts" },
  droid: { "session.print-sandbox": "tests/session-cli-refusals.test.ts" },
  goose: {},
  gemini: { "session.provider-override": "tests/session-cli-turn-launch.test.ts" },
  kimi: { "run.tools-none.writable-autonomy": "tests/kimi-no-tools-cleanup.test.ts", "check.experiment-mcp": "tests/experiment-kimi-acp.test.ts",
    "tui.model": PLAIN },
  opencode: { "run.tools-none.writable-autonomy": "tests/opencode-plain-no-tools.test.ts",
    "session.experiment-project-settings": "tests/opencode-project-settings.test.ts", "session.usage": "tests/session-opencode.test.ts" },
  openhands: { "run.no-web": PLAIN, "tui.model": PLAIN },
  pi: { "run.hermetic.any-cwd": "tests/cwd-project-settings.test.ts", "session.provider-override": "tests/session-cli-turn-launch.test.ts",
    "session.playwright-mcp": "tests/pi-mcp-extension.test.ts" },
  qwen: { "session.provider-override": "tests/session-cli-turn-launch.test.ts" },
  zai: { "check.provider-override.served-model": "tests/provider-override-mappings-zai.test.ts",
    "session.interrupt": "tests/session-e2e-drain.test.ts", "session.playwright-mcp": "tests/session-claude-command.test.ts" },
};

/** The cells with their corrected citations. A fix applies to a supported
 * cell alone: a limitation keeps the test that pins its refusal. */
export function withCitationFixes<T extends object>(agent: AgentId, cells: T): T {
  const fixed = { ...cells } as Record<string, FeatureState>;
  for (const [feature, test] of Object.entries(CITATION_FIXES[agent]) as [BaseFeature, ParityTest][]) {
    const cell = fixed[feature];
    if (cell !== undefined && cell.state === "supported") fixed[feature] = { ...cell, test };
  }
  return fixed as T;
}
