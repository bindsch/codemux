// When a session's turns run over the harness's ACP server, so that its
// permission requests reach the caller (Kimi, OpenCode, Goose, OpenHands).
//
// `--auto low` is the one level at which these harnesses ask. The other
// levels, and the settings that take the question away, keep the headless
// print mode and its carriers unchanged:
// - `read-only` never grants, and `medium` and `high` allow by themselves;
// - `--permission-policy deny` and `--tools none` are carried by the print
//   mode's own settings (deny rules, chat mode, removed tools).
//
// A session with `--enable-playwright-mcp` runs over ACP too. The server
// reaches the ACP process the way each harness takes it: Kimi reads the
// private home's `mcp.json`, OpenCode the turn's `OPENCODE_CONFIG_CONTENT`,
// OpenHands the private home's MCP file, and Goose, whose `acp` command
// has no `--with-extension`, gets it as `mcpServers` of `session/new` and
// `session/load` (goose-acp.ts).
import type { AutonomyLevel, ToolSelection } from "../types.js";

export interface AcpAskMode {
  autonomy: AutonomyLevel;
  denyPolicy?: boolean | undefined;
  tools?: ToolSelection | undefined;
}

/** Whether a session with these settings runs its turns over ACP. */
export function acpAsks(mode: AcpAskMode): boolean {
  return mode.autonomy === "low" && mode.denyPolicy !== true && mode.tools !== "none";
}
