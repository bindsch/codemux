/**
 * The Playwright MCP carrier for openhands: the trust-checked stdio
 * server planted as the private persistence dir's mcp.json.
 *
 * openhands 1.16.0 has no argv MCP flag — the run parser's whole option
 * list carries none — but it resolves MCP servers from
 * `<persistence dir>/mcp.json` (locations.py: `MCP_CONFIG_FILE =
 * "mcp.json"` and `_get_mcp_config_path()` returning
 * `get_persistence_dir() / mcp.json`; the conversation agent loads it
 * through `load_agent_specs(..., mcp_servers=...)` and its own error
 * help names "~/.openhands/mcp.json", read 2026-11-09). The persistence
 * dir is env-relocatable (OPENHANDS_PERSISTENCE_DIR), and a hermetic
 * run already pins it to the private home
 * (src/adapters/openhands.ts buildRunCommand), so the planted file is
 * the only mcp.json the run resolves.
 *
 * A plain sandboxed run shares the operator's persistence dir, so it has
 * no per-run channel: the adapter refuses `--enable-playwright-mcp`
 * without `--hermetic` rather than touching operator state — the honest
 * split, since planting into the operator's ~/.openhands would outlive
 * the run.
 *
 * The server entry is the trust-checked one buildPlaywrightSandboxMcp
 * emits for the argv carriers (qwen, the Claude family), so the planted
 * file and the argv carriers cannot drift.
 */

import { lstatSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ownDirectoryUnder } from "./openhands-private-dirs.js";
import { buildPlaywrightSandboxMcp, type PlaywrightSandboxMcp } from "./mcp.js";
import { deniesPlaywrightCodeTools, PLAYWRIGHT_CODE_TOOL_NAMES } from "./playwright-code-tools.js";
import type { AutonomyLevel } from "./types.js";

/** The mcp.json path inside a persistence dir (locations.py's
 * MCP_CONFIG_FILE). */
export function openhandsMcpConfigPath(persistenceDir: string): string {
  return join(persistenceDir, "mcp.json");
}

/** The config with the code-execution tools hidden on every server entry.
 * OpenHands reads mcp.json as a fastmcp MCPConfig
 * (openhands_cli/mcp/mcp_utils.py load_mcp_config), whose server entries
 * take `tools`, a map from tool name to a transform; `enabled: false`
 * hides the tool from the client, and a name the server does not have is
 * ignored (fastmcp 4.2.8 mcp_config.py and tools/tool_transform.py, read
 * 2026-12-12 in the OpenHands 1.16.0 install). Headless OpenHands
 * approves every action, so below medium nothing else would stop the
 * call (playwright-code-tools.ts). */
function withoutCodeTools(config: string): string {
  const parsed = JSON.parse(config) as { mcpServers: Record<string, Record<string, unknown>> };
  const tools = Object.fromEntries(PLAYWRIGHT_CODE_TOOL_NAMES.map((tool) => [tool, { enabled: false }]));
  return JSON.stringify({ mcpServers: Object.fromEntries(Object.entries(parsed.mcpServers).map(([name, entry]) => [name, { ...entry, tools }])) });
}

/**
 * Plants the Playwright server entry in the persistence dir's mcp.json.
 * Throws (never returns a half-written dir) when the playwright-mcp
 * binary is absent or fails the trust check — the same refusal the argv
 * carriers raise. `flag: "wx"` so a reused dir with an existing mcp.json
 * fails loudly instead of merging silently; `replace` is for a session's
 * own private home, where the existing file is an earlier turn's plant.
 */
export function plantOpenhandsPlaywrightMcp(
  persistenceDir: string,
  options: { pathEnv: string; forbiddenRoot: string; printOnly?: boolean; replace?: boolean; autonomy?: AutonomyLevel }
): { path: string; check: PlaywrightSandboxMcp["check"] } {
  const built = buildPlaywrightSandboxMcp(true, {
    enabled: true,
    pathEnv: options.pathEnv,
    forbiddenRoot: options.forbiddenRoot,
    // Below medium the entry's command is codemux's tool filter (playwright-code-filter.ts).
    autonomy: options.autonomy,
  });
  const argument = built.args[built.args.indexOf("--mcp-config") + 1];
  if (typeof argument !== "string") throw new Error("playwright MCP config argument is missing");
  const config = deniesPlaywrightCodeTools(options.autonomy) ? withoutCodeTools(argument) : argument;
  // The private home arrives empty: openhands itself would create the
  // persistence dir at startup, and the plant must not depend on that.
  const path = openhandsMcpConfigPath(persistenceDir);
  if (!options.printOnly) {
    // The home and the persistence dir are checked first: neither may be
    // a link, which a turn child could have put there (openhands-private-dirs.ts).
    ownDirectoryUnder(dirname(persistenceDir), [basename(persistenceDir)]);
    if (options.replace) {
      // A session home outlives a turn: each turn replaces the entry the
      // turn before planted. The old entry is unlinked, never written
      // through, so a link left there cannot redirect the write.
      const old = lstatSync(path, { throwIfNoEntry: false });
      if (old?.isDirectory()) throw new Error(`the openhands Playwright server file cannot replace the directory ${path}`);
      if (old) unlinkSync(path);
    }
    writeFileSync(path, `${config}\n`, { mode: 0o600, flag: "wx" });
  }
  return { path, check: built.check };
}

/** Removes the server file from a session's private persistence dir, for
 * a turn whose command does not ask for the Playwright server: the file
 * an earlier turn planted would otherwise keep the browser tool on. The
 * directories are checked first, as for the plant, and a missing
 * directory has nothing to remove. A directory in the file's place refuses. */
export function removeOpenhandsPlaywrightMcp(persistenceDir: string): void {
  if (ownDirectoryUnder(dirname(persistenceDir), [basename(persistenceDir)], false) === null) return;
  const path = openhandsMcpConfigPath(persistenceDir);
  const old = lstatSync(path, { throwIfNoEntry: false });
  if (old?.isDirectory()) throw new Error(`the openhands private home holds a directory where the server file belongs: ${path}`);
  if (old) unlinkSync(path);
}
