/**
 * The `--no-web` carrier for agy: a custom main agent whose tool list
 * names the built-in tools without the web tool and the subagent tools.
 *
 * agy 1.5.25 has no flag that removes a built-in tool, and no permission
 * rule covers web search (src/agy-experiment-run.ts). A custom main agent
 * (`~/.gemini/config/agents/<name>/agent.md`, started with `--agent`)
 * declares only the tools its `tools` list names, so `search_web` is
 * absent from the model request. The file has no body, so agy's own
 * prompt sections stay.
 *
 * Live on 1.5.25 (Linux, 2026-12-11), read from the conversation
 * database: a default print-mode request declares 15 tools, `search_web`
 * among them; a subagent the model defines declares `search_web` again
 * whatever the main agent's list says. So the three subagent tools are
 * left out as well. `swarm` is declared by default but is not a name the
 * agent registry resolves (agy refuses the agent: `tool "swarm" not found
 * in registry`), so a `--no-web` run has no swarm tool either.
 *
 * The list is an allowlist: a built-in tool a later agy adds is absent
 * until it is added here, and a name agy no longer knows refuses the
 * launch.
 *
 * The agent file lives in the private home a sandboxed launch owns. The
 * operator's own agents are linked beside it one by one.
 */

import { lstatSync, mkdirSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGY_CONFIG_DIR } from "./agy-shared-state.js";

export const AGY_NO_WEB_AGENT = "codemux-no-web";

/** The tools a 1.5.25 print-mode request declares that a `--no-web` run
 * goes without: the web tool, the subagent tools (a subagent declares
 * `search_web` itself), and `swarm` (not an agent registry name). */
export const AGY_NO_WEB_REMOVED: readonly string[] = ["search_web", "invoke_subagent", "define_subagent", "manage_subagents", "swarm"];

/** The remaining built-in tools of a 1.5.25 print-mode request. */
export const AGY_NO_WEB_TOOLS: readonly string[] = [
  "read_file", "write_file", "edit_file", "run_command", "manage_task", "update_steps", "send_message", "schedule",
  "run_workflow", "ask_question",
];

export function agyNoWebAgentFile(): string {
  return ["---", `name: ${AGY_NO_WEB_AGENT}`, "description: The default agent without web and subagent tools.",
    "mainAgent: true", "subagent: false", "inheritMcp: true", "tools:", ...AGY_NO_WEB_TOOLS.map((tool) => `  - ${tool}`), "---", ""].join("\n");
}

/** A real directory at `path`: a link the share pass left there is
 * replaced by a directory holding links to the operator's entries. */
function ownDirectory(path: string, operator: string | null, skip: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isDirectory()) return;
  if (stat !== undefined) unlinkSync(path);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (operator === null || !lstatSync(operator, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const name of readdirSync(operator).sort()) {
    if (name !== skip) symlinkSync(join(operator, name), join(path, name));
  }
}

/** Plants the agent in the private home `home`. `operatorHome` is null
 * when the home shares no operator state (hermetic, tools none). */
export function plantAgyNoWebAgent(home: string, operatorHome: string | null): string {
  const config = join(home, AGY_CONFIG_DIR);
  const operatorConfig = operatorHome === null ? null : join(operatorHome, AGY_CONFIG_DIR);
  ownDirectory(config, operatorConfig, "agents");
  ownDirectory(join(config, "agents"), operatorConfig === null ? null : join(operatorConfig, "agents"), AGY_NO_WEB_AGENT);
  const agent = join(config, "agents", AGY_NO_WEB_AGENT);
  mkdirSync(agent, { mode: 0o700 });
  const path = join(agent, "agent.md");
  writeFileSync(path, agyNoWebAgentFile(), { mode: 0o600, flag: "wx" });
  return path;
}
