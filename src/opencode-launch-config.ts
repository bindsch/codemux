import { buildPlaywrightSandboxMcp, PLAYWRIGHT_MCP_SERVER } from "./mcp.js";
import { deniesPlaywrightCodeTools, PLAYWRIGHT_CODE_TOOL_PREFIX } from "./playwright-code-tools.js";
import { UsageRefusalError } from "./validation.js";
import type { AutonomyLevel } from "./types.js";

/** A fresh primary agent prevents an operator's per-agent or deprecated mode
 * permissions from overriding the denial. Its rules merge after global rules.
 * Task is denied because a subagent has independent permission overrides. */
export function opencodeNoWebConfig(autonomy: AutonomyLevel = "read-only") {
  const agent = `codemux_noweb_${crypto.randomUUID().replaceAll("-", "")}`;
  const permission = {
    ...(autonomy === "read-only" ? { edit: "deny" } : {}),
    webfetch: "deny", websearch: "deny", task: "deny",
  };
  return { agent, config: { agent: { [agent]: { mode: "primary", permission } } } };
}

/** A plain `--tools none` run: a fresh primary agent whose own rule denies
 * every tool. The global `OPENCODE_PERMISSION` deny alone does not hold on
 * a plain run, because an operator's per-agent or mode permissions are
 * appended after the global rules and the last matching rule wins
 * (src/adapters/opencode-env.ts). No operator or remote entry can name an
 * agent created for this run, and an agent's own rules are the last ones
 * appended to it, so its `*` deny is the last matching rule for every
 * tool. `task` is covered by `*`: no subagent, with permissions of its
 * own, can be started. */
export function opencodeNoToolsConfig() {
  const agent = `codemux_notools_${crypto.randomUUID().replaceAll("-", "")}`;
  return { agent, config: { agent: { [agent]: { mode: "primary", permission: { "*": "deny" } } } } };
}

/** Reuse the shared binary trust check, then translate only the native MCP schema. */
export function opencodePlaywrightConfig(
  sandboxed: boolean | undefined,
  enabled: boolean | undefined,
  pathEnv: string,
  cwd?: string,
  autonomy?: AutonomyLevel
) {
  // Below medium the command is codemux's tool filter (playwright-code-filter.ts).
  const mcp = buildPlaywrightSandboxMcp(sandboxed, { enabled, pathEnv, forbiddenRoot: cwd, autonomy });
  if (!mcp.check) return { config: {}, check: null };
  const source = JSON.parse(mcp.args[1]!) as {
    mcpServers: { playwright: { command: string; args: string[] } };
  };
  const server = source.mcpServers.playwright;
  if ([server.command, ...server.args].some((word) => /[{}]/.test(word))) {
    throw new UsageRefusalError("opencode Playwright MCP binary path cannot contain braces: native config substitutes {env:...} and {file:...}");
  }
  return {
    // Below medium a permission rule also denies the code-execution tools.
    // OpenCode names an MCP tool `<server>_<tool>` and matches rules as
    // patterns (playwright-code-tools.ts). As for `--tools none`, an
    // operator's own per-agent rule that matches the tool is appended
    // later and wins (src/adapters/opencode-env.ts).
    config: { mcp: { playwright: { type: "local", command: [server.command, ...server.args], enabled: true } },
      ...(deniesPlaywrightCodeTools(autonomy) ? { permission: { [`${PLAYWRIGHT_MCP_SERVER}_${PLAYWRIGHT_CODE_TOOL_PREFIX}*`]: "deny" } } : {}) },
    check: mcp.check,
  };
}
