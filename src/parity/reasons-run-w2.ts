import { supported } from "./features.js";
import { AGY_ROUTE_CELLS } from "./reasons-agy-route.js";

/** Closed harness limitations for the W2 agents (openhands, qwen, agy),
 * each with dated upstream evidence and the refusal that fires today. */

export const W2_RUN_LIMITATIONS = {
  openhandsTools: supported("tests/openhands-plain-settings.test.ts",
    "A plain run gets a private HOME and persistence directory: the operator's settings, API key included, plus the two tool fields in a mode 0600 file, links to the operator's other entries except skill sources, and the planted empty public-skill cache. The stored key is never exported: OpenHands' terminal tools inherit the CLI's environment. A tree with project skill directories is refused."),
  openhandsUsage: supported("tests/openhands-usage.test.ts",
    "Read from stats.usage_to_metrics in the saved state of the conversation the run names on stdout (base_state.json); uncached input is the prompt count minus both cache counts. When the state file is unreadable every count is null (run.usage.all-token-fields)."),
  agyNoneEffort: AGY_ROUTE_CELLS.noneEffort,
  agyCost: AGY_ROUTE_CELLS.cost,
  agyBudget: AGY_ROUTE_CELLS.budget,
  agyProvider: AGY_ROUTE_CELLS.provider,
  agySessionProvider: AGY_ROUTE_CELLS.sessionProvider,
  agyTuiProvider: AGY_ROUTE_CELLS.tuiProvider,
  agyOutputCap: AGY_ROUTE_CELLS.outputCap,
  agyContextCap: AGY_ROUTE_CELLS.contextCap,
  agyNoWeb: supported("tests/agy-no-web.test.ts",
    "Needs the sandbox. The run starts a custom main agent whose tool list leaves out search_web, planted in the private home. The subagent tools are left out too, because a subagent declares search_web itself, and so is swarm, which the agent registry does not resolve."),
} as const;
