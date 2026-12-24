import { readFileSync } from "node:fs";
import { join } from "node:path";

function json(path: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Whether the operator gave Cursor rules of their own that a `low` run
 * used before the web allowlist existed: an allow rule in
 * `cli-config.json` (`permissions.allow`, for example `Shell(ls)`), or an
 * MCP server in the user's or the working directory's `.cursor/mcp.json`.
 *
 * The web allowlist of `low` (src/cursor-run-command.ts) offers no shell
 * and no MCP tool, and its `--force` would run whatever it did offer
 * without the review those rules ask for. A run on an operator's
 * configuration that has such rules therefore keeps Cursor's own flags at
 * `low`: the rules work as before, and the web tools are denied as before.
 * An unreadable or absent file counts as no rule. */
export function cursorOperatorRules(cursorDir: string, cwd: string): boolean {
  const allow = record(json(join(cursorDir, "cli-config.json"))?.permissions).allow;
  if (Array.isArray(allow) && allow.length > 0) return true;
  return [join(cursorDir, "mcp.json"), join(cwd, ".cursor", "mcp.json")]
    .some((path) => Object.keys(record(json(path)?.mcpServers)).length > 0);
}
