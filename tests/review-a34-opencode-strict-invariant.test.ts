/** Review a34 (security, minor): the comment of
 * src/opencode-strict-runtime.ts said that nothing a strict OpenCode run
 * writes is read later by an unsandboxed OpenCode. That does not hold:
 * scode's strict detection grants OpenCode's configuration and data
 * directories read-write (scode 0.7.2: `strict+opencode: auto-allowing
 * ~/.config/opencode ~/.local/share/opencode`, read from its dry run),
 * and the data directory holds the snapshot repositories OpenCode runs
 * git on. Codemux does not narrow those grants, so the statement is
 * corrected in the source and in docs/isolation.md. This test keeps the
 * corrected statement and the facts it rests on. No harness is started. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { OPENCODE_STRICT_DIR, opencodeStrictRuntimeEnv } from "../src/opencode-strict-runtime.js";

const root = join(import.meta.dir, "..");
const read = (path: string): string => readFileSync(join(root, path), "utf8");

test("review a34: the strict OpenCode comment no longer claims that no strict write is read by a later run", () => {
  const source = read("src/opencode-strict-runtime.ts").replace(/\s*\n \* /g, " ");
  expect(source).not.toContain("nothing a strict run writes may be read later");
  expect(source).toContain("It is not the rule that nothing a strict run writes is read by a later unsandboxed OpenCode");
});

test("review a34: the strict directories live inside the data directory that scode keeps writable", () => {
  const data = join("/home", "operator", ".local", "share", "opencode");
  const assignments = opencodeStrictRuntimeEnv(data, join("/home", "operator", ".local", "state", "opencode"), true);
  expect(assignments).toEqual([
    `XDG_CACHE_HOME=${join(data, OPENCODE_STRICT_DIR, ".cache")}`,
    `XDG_STATE_HOME=${join(data, OPENCODE_STRICT_DIR, ".local", "state")}`,
  ]);
});

test("review a34: the isolation doc says which harness state stays writable under strict", () => {
  const doc = read("docs/isolation.md");
  expect(doc).toContain("Detected harness state stays writable under strict.");
  for (const path of ["`~/.claude`", "`~/.codex`", "`~/.config/opencode` and `~/.local/share/opencode`", "`~/.local/share/opencode/snapshot`"]) {
    expect(doc).toContain(path);
  }
  expect(doc).toContain("it is not a boundary between a run and later runs of the same harness on the same home");
  expect(doc).toContain("beyond the configuration and data directories that scode's detection grants");
});
