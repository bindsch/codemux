import { buildPlaywrightSandboxMcp, type PlaywrightSandboxMcp } from "./mcp.js";
import { deniesPlaywrightCodeTools, PLAYWRIGHT_CODE_TOOL_NAMES } from "./playwright-code-tools.js";
import type { AutonomyLevel } from "./types.js";

/**
 * The Playwright MCP carrier for codex: the trust-checked stdio server as
 * `-c` config overrides. codex has no `--mcp-config` flag (`codex exec
 * --help`, codex-cli 0.166.0, checked 2026-11-09, lists no MCP option);
 * its MCP servers are config entries — the binary's McpServerConfig
 * carries command/args/env under `mcp_servers.<name>.*` (0.166.0 binary
 * strings) — and `-c KEY=VALUE` applies one for the launch alone, parsed
 * as TOML, the same channel the hermetic flags use. Interactive codex
 * reads the same config, so the run and TUI builders share this carrier.
 *
 * The shared build resolves and trust-checks the binary once
 * (buildPlaywrightSandboxMcp); its `--mcp-config` JSON argument is the
 * only public carrier of the resolved path, so this reads the command
 * back out of it — the agy planted-config carrier's rule — and returns
 * the captured check for the spawn's re-stat, because the path sits
 * inside a config value the argv re-check never scans (review round 110).
 */
export function codexPlaywrightMcpOverrides(
  sandboxed: boolean | undefined,
  options: { enabled?: boolean; pathEnv: string; forbiddenRoot: string; autonomy?: AutonomyLevel }
): { overrides: string[]; check: PlaywrightSandboxMcp["check"] } {
  const built = buildPlaywrightSandboxMcp(sandboxed, { enabled: options.enabled, pathEnv: options.pathEnv, forbiddenRoot: options.forbiddenRoot, autonomy: options.autonomy });
  if (built.args.length === 0) return { overrides: [], check: built.check };
  const config = built.args[built.args.indexOf("--mcp-config") + 1];
  if (typeof config !== "string") throw new Error("playwright MCP config argument is missing");
  const { command, args } = (JSON.parse(config) as { mcpServers: { playwright: { command: string; args: string[] } } })
    .mcpServers.playwright;
  return {
    // A JSON string is a TOML string, so the binary path arrives quoted
    // exactly the way the hermetic flags quote their config values.
    overrides: ["-c", `mcp_servers.playwright.command=${JSON.stringify(command)}`,
      // Below medium the command is codemux's tool filter and these are
      // its arguments, the server's path last (playwright-code-filter.ts).
      // A JSON array of strings is a TOML array.
      ...(args.length === 0 ? [] : ["-c", `mcp_servers.playwright.args=${JSON.stringify(args)}`]),
      // Below medium the code-execution tools are also turned off by name
      // (`disabled_tools` of McpServerConfig, codex-cli 0.169.0 binary
      // strings, read 2026-12-12; playwright-code-tools.ts). A JSON
      // array of strings is a TOML array.
      ...(deniesPlaywrightCodeTools(options.autonomy)
        ? ["-c", `mcp_servers.playwright.disabled_tools=${JSON.stringify(PLAYWRIGHT_CODE_TOOL_NAMES)}`] : [])],
    check: built.check,
  };
}
