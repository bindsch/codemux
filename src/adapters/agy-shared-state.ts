// The operator state a plain sandboxed agy launch shares with its private
// home: each existing entry of `~/.gemini` and `~/.gemini/antigravity-cli`
// individually, never a whole directory of the two. One list serves the
// link pass (adapters/agy.ts) and the sandbox grants a session adds for
// the same entries (session/agy-run-home.ts), so the two cannot drift.

import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { AGY_FILE_TOKEN, AGY_UNIFIED_SESSION_MARKER } from "../agy-auth.js";

export interface AgySharedEntry {
  /** The operator's real entry, the link target and the path to grant. */
  source: string;
  /** The entry's path relative to HOME, the link's place in a private home. */
  relative: string;
}

/** The conversation directory relative to HOME: a session creates it before
 * the share pass, so a first session's transcript outlives the private home. */
export const AGY_CONVERSATIONS = ".gemini/antigravity-cli/conversations";

/** agy's global configuration directory relative to HOME, and the MCP
 * server file in it. */
export const AGY_CONFIG_DIR = ".gemini/config";
export const AGY_MCP_CONFIG_NAME = "mcp_config.json";

/**
 * The entries shared for `realHome`, as they exist now. Never shared: the
 * `antigravity-cli` directory itself (its entries are shared one by one),
 * the file token (the login pass links it, in every private home), the
 * sign-in method file (the login pass gives every private home its own
 * empty one; a share link in its place made that pass's create collide),
 * codemux's own private homes, and — when `privateSettings` is set (a
 * medium or Playwright launch writes its own settings.json) — the
 * operator's settings. With `privateMcpConfig` (a Playwright launch writes
 * its own mcp_config.json) the `config` directory is not shared whole: its
 * entries are shared one by one, without the operator's mcp_config.json.
 */
export function agySharedStateEntries(realHome: string, privateSettings: boolean, privateMcpConfig = false): AgySharedEntry[] {
  const entries: AgySharedEntry[] = [];
  if (privateMcpConfig) {
    const config = join(realHome, AGY_CONFIG_DIR);
    // A config path that is not a real directory has no entries to share.
    if (lstatSync(config, { throwIfNoEntry: false })?.isDirectory()) {
      for (const name of readdirSync(config).sort()) {
        if (name !== AGY_MCP_CONFIG_NAME) entries.push({ source: join(config, name), relative: join(AGY_CONFIG_DIR, name) });
      }
    }
  }
  const token = AGY_FILE_TOKEN.slice(AGY_FILE_TOKEN.lastIndexOf("/") + 1);
  const loginOwned = new Set([AGY_FILE_TOKEN, AGY_UNIFIED_SESSION_MARKER]);
  for (const [relative, excluded] of [[".gemini", "antigravity-cli"],
    [".gemini/antigravity-cli", token]] as const) {
    const source = join(realHome, relative);
    if (!existsSync(source)) continue;
    for (const name of readdirSync(source).sort()) {
      if (name === excluded || name === ".codemux-isolation-probes") continue;
      if (privateMcpConfig && relative === ".gemini" && name === "config") continue;
      if (loginOwned.has(join(relative, name))) continue;
      if (privateSettings && relative === ".gemini/antigravity-cli" && name === "settings.json") continue;
      entries.push({ source: join(source, name), relative: join(relative, name) });
    }
  }
  return entries;
}
