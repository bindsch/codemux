/** Cursor at `low` on an operator's own configuration (web lane, item 4,
 * 2026-12-24). The web allowlist of `low` offers no shell and no MCP tool,
 * so it took away an operator's `Shell(...)` allow rules and MCP servers.
 * A run on a configuration that has such rules keeps Cursor's own flags. */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CursorAdapter } from "../src/adapters/cursor.js";
import { cursorOperatorRules } from "../src/cursor-operator-rules.js";
import { cursorAutonomyArgs } from "../src/cursor-run-command.js";

const root = mkdtempSync(join(tmpdir(), "cursor-rules-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
function home(name: string, files: Record<string, unknown> = {}): string {
  const dir = join(root, name);
  mkdirSync(join(dir, ".cursor"), { recursive: true });
  for (const [file, value] of Object.entries(files)) writeFileSync(join(dir, ".cursor", file), typeof value === "string" ? value : JSON.stringify(value));
  return dir;
}
const rules = (dir: string, cwd = dir) => cursorOperatorRules(join(dir, ".cursor"), cwd);

test("an allow rule or an MCP server counts; an empty, absent or broken file does not", () => {
  expect(rules(home("none"))).toBe(false);
  expect(rules(home("empty", { "cli-config.json": { permissions: { allow: [], deny: ["Shell(rm)"] } }, "mcp.json": { mcpServers: {} } }))).toBe(false);
  expect(rules(home("broken", { "cli-config.json": "{not json", "mcp.json": "[]" }))).toBe(false);
  expect(rules(home("shell", { "cli-config.json": { permissions: { allow: ["Shell(ls)"] } } }))).toBe(true);
  expect(rules(home("mcp", { "mcp.json": { mcpServers: { docs: { command: "docs-server" } } } }))).toBe(true);
  // The working directory's own .cursor/mcp.json counts too.
  expect(rules(home("plain"), home("project", { "mcp.json": { mcpServers: { local: { command: "x" } } } }))).toBe(true);
});

test("low with operator rules keeps Cursor's own flags; read-only keeps the web allowlist", () => {
  expect(cursorAutonomyArgs("low", { operatorRules: true })).toEqual([]);
  expect(cursorAutonomyArgs("low", {})).toContain("--force");
  expect(cursorAutonomyArgs("read-only", { operatorRules: true })).toContain("--allowed-tools");
});

test("a run reads the operator's configuration; a hermetic run does not use it", () => {
  const withRules = home("run-rules", { "cli-config.json": { permissions: { allow: ["Shell(ls)"] } } });
  const without = home("run-plain");
  const argv = (dir: string, extra: object = {}) => new CursorAdapter((name) => (name === "agent" ? "/fake/agent" : null), { HOME: dir })
    .buildRunCommand({ agent: "cursor", prompt: "p", autonomy: "low", cwd: dir, ...extra } as never);
  expect(argv(withRules)).not.toContain("--force");
  expect(argv(withRules)).not.toContain("--allowed-tools");
  expect(argv(without)).toContain("--force");
  expect(argv(without)).toContain("--allowed-tools");
  expect(argv(withRules, { hermetic: true })).toContain("--allowed-tools");
  expect(argv(withRules, { autonomy: "read-only" })).toContain("--allowed-tools");
});
