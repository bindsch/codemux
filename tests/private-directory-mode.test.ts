// A private directory's mode is set without a chmod by path: a directory
// swapped for a link between the mkdir and the chmod had its target's mode
// changed (review of 2.3.3, and of 2026-12-28).
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { ensureAgyLinkParent } from "../src/agy-auth.js";
import { makePrivateDirectory, tightenOwnDirectory } from "../src/own-directory.js";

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

test("no module that prepares a directory a child or a caller can change sets a mode by path", () => {
  for (const file of ["agy-auth", "kimi-oauth-link", "darwin-keychain-home", "own-directory", "session/openhands-home", "session/harness-home"]) {
    const text = readFileSync(join(import.meta.dir, `../src/${file}.ts`), "utf8");
    expect([file, /(?<!f)chmodSync\(/.test(text)]).toEqual([file, false]);
  }
});
