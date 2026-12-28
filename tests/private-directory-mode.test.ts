// A private directory's mode is set without a chmod by path: a directory
// swapped for a link between the mkdir and the chmod had its target's mode
// changed (review of 2.3.3, and of 2026-12-28).
import { afterAll, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { ensureAgyLinkParent } from "../src/agy-auth.js";
import { makePrivateDirectory, tightenOwnDirectory } from "../src/own-directory.js";
import { openCallerHarnessHome } from "../src/session/harness-home.js";
import { tightenUnreadableDirectory } from "../src/unreadable-directory.js";

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/private-directory-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const mode = (path: string): number => statSync(path).mode & 0o7777;

test.each([0o022, 0o077, 0o277, 0o777])("a new directory gets mode 0700 under umask %p, and the umask is restored", (umask) => {
  const before = process.umask(umask);
  const path = join(root, `made-${umask}`);
  try {
    makePrivateDirectory(path);
    makePrivateDirectory(join(path, "a", "b"), true);
    expect(process.umask()).toBe(umask);
    expect(() => makePrivateDirectory(path)).toThrow("EEXIST");
    expect(process.umask()).toBe(umask);
    ensureAgyLinkParent(join(path, "home"), "Library/Preferences/x");
  } finally { process.umask(before); }
  for (const made of [path, join(path, "a"), join(path, "a", "b"), join(path, "home"), join(path, "home", "Library", "Preferences")]) expect(mode(made)).toBe(0o700);
});

test("tightening a directory never follows a link in its place", () => {
  const outside = join(root, "outside"), link = join(root, "link"), own = join(root, "own");
  for (const path of [outside, own]) mkdirSync(path, { mode: 0o755 });
  symlinkSync(outside, link, "dir");
  expect(() => tightenOwnDirectory(link)).toThrow();
  expect(mode(outside)).toBe(0o755);
  tightenOwnDirectory(own);
  expect(mode(own)).toBe(0o700);
});

// Review of 2026-12-28: a directory without the read bit cannot be opened for
// reading, so tightening it failed with a bare EACCES.
test.each([0o300, 0o200, 0o100, 0])("a directory of this user with mode %p is repaired", (unreadable) => {
  const path = join(root, `unreadable-${unreadable}`);
  mkdirSync(path);
  chmodSync(path, unreadable);
  tightenOwnDirectory(path);
  expect(mode(path)).toBe(0o700);
});

test("a caller-owned home and a directory in it with mode 0300 are repaired", () => {
  const dir = join(root, "caller"), cwd = join(root, "caller-work"), operator = join(root, "caller-operator");
  for (const path of [dir, join(dir, ".codex"), cwd, operator]) mkdirSync(path, { mode: 0o700 });
  for (const path of [join(dir, ".codex"), dir]) chmodSync(path, 0o300);
  openCallerHarnessHome({ agent: "codex", dir, cwd, blockedPaths: [operator], sourceHome: operator, sourceEnv: { HOME: operator }, apiKeyAuth: true });
  for (const path of [dir, join(dir, ".codex")]) expect(mode(path)).toBe(0o700);
});

test("the repair of an unreadable directory never follows a link in its place, and names the command when it fails", () => {
  const outside = join(root, "outside-unreadable"), link = join(root, "link-unreadable");
  mkdirSync(outside);
  chmodSync(outside, 0o755);
  symlinkSync(outside, link, "dir");
  expect(() => tightenUnreadableDirectory(link)).toThrow(`run: chmod 700 '${link}'`);
  expect(mode(outside)).toBe(0o755);
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
});

test("no module that prepares a directory a child or a caller can change sets a mode by path", () => {
  for (const file of ["agy-auth", "kimi-oauth-link", "darwin-keychain-home", "own-directory", "session/openhands-home", "session/harness-home"]) {
    const text = readFileSync(join(import.meta.dir, `../src/${file}.ts`), "utf8");
    expect([file, /(?<!f)chmodSync\(/.test(text)]).toEqual([file, false]);
  }
  // The one module that may: with lchmod, or by the name of a descriptor it opened.
  const repair = readFileSync(join(import.meta.dir, "../src/unreadable-directory.ts"), "utf8");
  expect([...repair.matchAll(/\w*chmodSync\([^,]*/gi)].map(String)).toEqual(["lchmodSync(path", "chmodSync(`/proc/self/fd/${fd}`"]);
});
