// Synthetic Cline cli-v3.0.74 NDJSON; no provider or network access.
import { fstatSync } from "node:fs";

const argv = process.argv.slice(2);
if (!argv.includes("--json") || argv.at(-1) !== " ") process.exit(23);
// The installed 3.0.74 binary reads piped input only when descriptor 0 is
// a FIFO or a regular file; a socket is ignored. It then joins the argv
// prompt and the piped text, and a blank result ends the run with this
// error line and exit 1 (observed live on 2026-12-09).
const descriptor = fstatSync(0);
const piped = descriptor.isFIFO() || descriptor.isFile() ? (await Bun.stdin.text()).trim() : "";
const prompt = piped ? `${argv.at(-1)}\n\n${piped}`.trim() : argv.at(-1)!.trim();
if (!prompt) {
  process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), type: "error", message: "prompt cannot be empty" }) + "\n");
  process.exit(1);
}
if (process.env.FIXTURE_TOOLS_NONE === "1") {
  const settings = await Bun.file(process.env.CLINE_GLOBAL_SETTINGS_PATH!).json();
  const mcp = await Bun.file(process.env.CLINE_MCP_SETTINGS_PATH!).json();
  if (!["run_commands", "editor", "spawn_agent", "skills", "fetch_web_content", "team_run_task"].every((name) => settings.disabledTools.includes(name)) ||
      settings.tools.web_search.enabled !== false || Object.keys(mcp.mcpServers).length !== 0 ||
      !argv.includes("codemux-override") || process.env.CLINE_SESSION_BACKEND_MODE !== "local") process.exit(24);
}
process.stdout.write(JSON.stringify({ type: "run_start", sessionId: "session_fixture" }) + "\n");
process.stdout.write(JSON.stringify({ type: "run_result", finishReason: "completed", text: prompt,
  model: { id: "configured-model", provider: "fixture" },
  usage: { inputTokens: 13, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 0, totalCost: 0.25 },
}) + "\n");
