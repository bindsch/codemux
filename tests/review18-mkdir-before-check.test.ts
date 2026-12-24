/** Review 18: a directory was created with a recursive mkdir before the
 * check that it sits where its name says. A recursive mkdir follows a
 * link at any component, so a link planted by a sandboxed harness had
 * empty directories created behind it, outside the private home, before
 * the check refused. Each test plants such a link and expects nothing
 * behind it. */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAiderHistoryFile } from "../src/aider-history.js";
import { ensureDirectoriesNoFollow } from "../src/nofollow-tree.js";
import { copyKimiSession, kimiWorkspaceId } from "../src/session/kimi-rebind.js";
import { copyQwenSession, qwenChatsDir } from "../src/session/qwen-rebind.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review18-mkdir-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("qwen: a link at `projects` gets no directory created behind it", () => {
  const dir = mkdtempSync(join(root, "qwen-"));
  const runtimeDir = join(dir, "qwen"), from = join(dir, "old"), to = join(dir, "new"), outside = join(dir, "outside");
  const id = "3e2a3c12-073a-4ea0-a156-1380981ade97";
  mkdirSync(from); mkdirSync(to);
  mkdirSync(qwenChatsDir(runtimeDir, from), { recursive: true });
  writeFileSync(join(qwenChatsDir(runtimeDir, from), `${id}.jsonl`), `${JSON.stringify({ sessionId: id, cwd: from })}\n`);
  // The sandboxed turn moved its projects away and left a link in their place.
  renameSync(join(runtimeDir, "projects"), outside);
  symlinkSync(outside, join(runtimeDir, "projects"));
  const before = readdirSync(outside);
  expect(() => copyQwenSession({ sourceRuntimeDir: runtimeDir, runtimeDir, sessionId: id, from, to })).toThrow("not a plain directory");
  expect(readdirSync(outside)).toEqual(before);
});

test("kimi: a link put at `sessions` while the session is copied gets no directory created behind it", () => {
  const dir = mkdtempSync(join(root, "kimi-"));
  const home = join(dir, "kimi-home"), from = join(dir, "old"), to = join(dir, "new"), outside = join(dir, "outside");
  const id = "session_11111111-2222-3333-4444-555555555555";
  mkdirSync(from); mkdirSync(to); mkdirSync(outside);
  const source = join(home, "sessions", kimiWorkspaceId(from), id);
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "state.json"), JSON.stringify({ id, version: 2, cwd: from, workDir: from, environmentCwd: from, environmentId: "local",
    createdAt: 1, updatedAt: 2, agents: { main: { homedir: join(source, "agents", "main"), type: "main" } } }));
  writeFileSync(join(source, "note.txt"), "x");
  let swapped = false;
  expect(() => copyKimiSession({ brandHome: home, sessionId: id, cwd: to, newId: "session_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    beforeOpen: () => {
      if (swapped) return;
      swapped = true;
      renameSync(join(home, "sessions"), join(dir, "moved"));
      symlinkSync(outside, join(home, "sessions"));
    } })).toThrow("not a plain directory");
  expect(swapped).toBe(true);
  expect(readdirSync(outside)).toEqual([]);
});

test("aider: a link at `.aider` gets no history parent and no history file behind it", () => {
  const dir = mkdtempSync(join(root, "aider-"));
  const home = join(dir, "home"), outside = join(dir, "outside");
  mkdirSync(home); mkdirSync(outside);
  symlinkSync(outside, join(home, ".aider"));
  expect(() => createAiderHistoryFile(home)).toThrow("not a real directory");
  expect(readdirSync(outside)).toEqual([]);
});

test("the helper creates missing components, accepts existing ones, and refuses a link at any of them", () => {
  const dir = mkdtempSync(join(root, "helper-"));
  const outside = join(dir, "outside");
  mkdirSync(outside);
  expect(ensureDirectoriesNoFollow(dir, ["a", "b", "c"])).toBe(join(dir, "a", "b", "c"));
  expect(ensureDirectoriesNoFollow(dir, ["a", "b", "c"])).toBe(join(dir, "a", "b", "c"));
  symlinkSync(outside, join(dir, "a", "link"));
  expect(() => ensureDirectoriesNoFollow(dir, ["a", "link", "d"])).toThrow("not a real directory");
  symlinkSync(join(dir, "nowhere"), join(dir, "a", "dangling"));
  expect(() => ensureDirectoriesNoFollow(dir, ["a", "dangling", "d"])).toThrow("not a real directory");
  expect(() => ensureDirectoriesNoFollow(dir, ["a", "..", "d"])).toThrow("not an entry name");
  expect(readdirSync(outside)).toEqual([]);
  expect(readdirSync(dir).sort()).toEqual(["a", "outside"]);
});
