/**
 * The Playwright MCP carrier for droid: the trust-checked stdio server
 * written as `mcp.json` in the private brand home of a hermetic run.
 *
 * Droid 0.221.0 has no flag that names a server. It reads its servers
 * from two files (binary strings, read 2026-12-11 on Linux:
 * `g.join(R(),P(),"mcp.json"),g.join(r,".factory","mcp.json")`): the
 * brand home's `mcp.json` and the project's `.factory/mcp.json`. A
 * hermetic run gives the child a private HOME (src/droid-hermetic.ts), so
 * `<private home>/.factory/mcp.json` is a file only that run reads, and
 * it is removed with the home. A plain run shares the operator's brand
 * home, so the option requires `--hermetic`: codemux does not write the
 * operator's server list.
 *
 * The entry is the one buildPlaywrightSandboxMcp emits for the argv
 * carriers, with droid's `type: "stdio"` added.
 *
 * A session's private home is writable by the turn child, so each
 * directory is checked before the file is written or removed: a real
 * directory of this user, never a link.
 */

import { lstatSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildPlaywrightSandboxMcp, PLAYWRIGHT_MCP_SERVER, type PlaywrightSandboxMcp } from "./mcp.js";
import type { AutonomyLevel } from "./types.js";

/** The tool selector that adds every tool of the server to a run
 * (`droid exec --help`: "MCP:<server>[/<tool>] selectors"). */
export const DROID_PLAYWRIGHT_SELECTOR = `MCP:${PLAYWRIGHT_MCP_SERVER}`;

export function droidMcpConfigPath(brandHome: string): string {
  return join(brandHome, "mcp.json");
}

function assertOwnDirectory(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`the droid private home holds something other than a real directory at ${path}`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) throw new Error(`the droid private home directory ${path} belongs to another user`);
}

/** The private brand home `<home>/.factory`, checked; created when
 * `create` is set, else null when it is missing. */
function brandHomeOf(home: string, create: boolean): string | null {
  assertOwnDirectory(home);
  const brandHome = join(home, ".factory");
  if (lstatSync(brandHome, { throwIfNoEntry: false }) === undefined) {
    if (!create) return null;
    mkdirSync(brandHome, { mode: 0o700 });
  }
  assertOwnDirectory(brandHome);
  return brandHome;
}

function removeFile(path: string): void {
  const old = lstatSync(path, { throwIfNoEntry: false });
  if (old?.isDirectory()) throw new Error(`the droid private home holds a directory where the server file belongs: ${path}`);
  if (old) unlinkSync(path);
}

/** Writes the server file into the private HOME's brand home. The old
 * file is unlinked first, never written through. Throws when the
 * playwright-mcp binary is missing or fails the trust check. */
export function plantDroidPlaywrightMcp(
  home: string,
  options: { pathEnv: string; forbiddenRoot: string; printOnly?: boolean; autonomy?: AutonomyLevel | undefined }
): { path: string; check: PlaywrightSandboxMcp["check"] } {
  // Below medium the entry's command is codemux's tool filter (playwright-code-filter.ts).
  const built = buildPlaywrightSandboxMcp(true, { enabled: true, pathEnv: options.pathEnv, forbiddenRoot: options.forbiddenRoot, autonomy: options.autonomy });
  const config = built.args[built.args.indexOf("--mcp-config") + 1];
  if (typeof config !== "string") throw new Error("playwright MCP config argument is missing");
  const parsed = JSON.parse(config) as { mcpServers: Record<string, { command: string; args: string[] }> };
  const entry = parsed.mcpServers[PLAYWRIGHT_MCP_SERVER];
  if (entry === undefined) throw new Error("playwright MCP server entry is missing");
  const text = JSON.stringify({ mcpServers: { [PLAYWRIGHT_MCP_SERVER]: { type: "stdio", command: entry.command, args: entry.args, disabled: false } } });
  if (options.printOnly) return { path: droidMcpConfigPath(join(home, ".factory")), check: built.check };
  const brandHome = brandHomeOf(home, true)!;
  const path = droidMcpConfigPath(brandHome);
  removeFile(path);
  writeFileSync(path, `${text}\n`, { mode: 0o600, flag: "wx" });
  return { path, check: built.check };
}

/** The checked path of the private brand home's server file, with any
 * earlier file removed, for a run that writes its own entry
 * (src/droid-experiment-run.ts). */
export function droidExperimentConfigPath(home: string): string {
  const path = droidMcpConfigPath(brandHomeOf(home, true)!);
  removeFile(path);
  return path;
}

/** Removes the server file for a session turn whose command does not ask
 * for the server, so a resumed session does not keep an earlier turn's. */
export function removeDroidPlaywrightMcp(home: string): void {
  const brandHome = brandHomeOf(home, false);
  if (brandHome !== null) removeFile(droidMcpConfigPath(brandHome));
}
