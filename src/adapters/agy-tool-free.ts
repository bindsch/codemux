/**
 * The agent an agy launch with `--tools none` runs: it has no tools.
 *
 * agy has no flag that removes a built-in tool, and no permission rule
 * codemux sets covers its web search: under the deny rules alone the model
 * searched, and codemux could only fail the run afterwards (1.6.6,
 * 2026-12-30). A custom main agent
 * (`~/.gemini/config/agents/<name>/agent.md`, started with `--agent`)
 * offers the model only the tools its `tools` list names. With an empty
 * list the model named `manage_task` alone, which acts on background
 * commands, and there are none.
 *
 * The file is written into the private home of the launch. agy names the
 * agent it runs in its first event, and codemux checks that name.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const AGY_TOOL_FREE_AGENT = "codemux-no-tools";

export function plantAgyToolFreeAgent(home: string): string {
  const directory = join(home, ".gemini", "config", "agents", AGY_TOOL_FREE_AGENT);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, "agent.md");
  writeFileSync(path, ["---", `name: ${AGY_TOOL_FREE_AGENT}`, "description: The default agent without tools.",
    "mainAgent: true", "subagent: false", "inheritMcp: false", "tools: []", "---", ""].join("\n"), { mode: 0o600, flag: "wx" });
  return path;
}

/** Whether agy's first event says that it runs the agent. */
export function ranToolFreeAgent(init: unknown): boolean {
  return typeof init === "object" && init !== null && (init as { agent?: unknown }).agent === AGY_TOOL_FREE_AGENT;
}
