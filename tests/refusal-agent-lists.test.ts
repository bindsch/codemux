// Review m3 (scratch/fix/review-owner-integration.md): a refusal that
// names the supporting agents names every agent the table holds, so an
// operator refused for a tenth agent is not told only three can.
import { expect, test } from "bun:test";
import { AGENT_IDS } from "../src/adapters/index.js";
import { assertProjectSettingsAgent, PROJECT_SETTINGS_AGENTS } from "../src/claude-project-settings.js";
import { PLAYWRIGHT_MCP_AGENTS, supportsPlaywrightMcpAgent } from "../src/mcp.js";

const refusal = (run: () => void): string => {
  try { run(); } catch (error) { return error instanceof Error ? error.message : String(error); }
  return "";
};

test("every agent has a Playwright carrier, so no launch is refused by agent name", () => {
  // The "supported only by" refusal was removed when the last agent got
  // a carrier. A new agent without one fails here.
  expect(AGENT_IDS.filter((agent) => !supportsPlaywrightMcpAgent(agent))).toEqual([]);
  expect([...PLAYWRIGHT_MCP_AGENTS].sort()).toEqual([...AGENT_IDS].sort());
});

test("the project-settings refusal names every agent in PROJECT_SETTINGS_AGENTS", () => {
  // Every harness has a mapping now, so the refused name is one no harness has.
  for (const agent of AGENT_IDS) expect(() => assertProjectSettingsAgent(agent), agent).not.toThrow();
  const message = refusal(() => assertProjectSettingsAgent("synthetic-harness"));
  expect(message).toStartWith("--experiment-project-settings applies to the ");
  for (const member of PROJECT_SETTINGS_AGENTS) expect(message, member).toContain(member);
});
