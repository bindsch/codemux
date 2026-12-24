/**
 * Review 20, edges 5: the walk below the working directory fails closed. A
 * subdirectory that can be searched but not listed can hold a GEMINI.md
 * the harness opens by name, so it refuses the hermetic launch by name.
 * Fixture trees only: no harness is started.
 */
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hermeticShadowPaths, shadowHermeticInstructions } from "../src/hermetic-shadow.js";
import type { SandboxOptions } from "../src/sandbox.js";
import type { RunRequest } from "../src/types.js";

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review20-e2-shadow-")));
const locked: string[] = [];
afterAll(() => {
  for (const path of locked) chmodSync(path, 0o700);
  rmSync(root, { recursive: true, force: true });
});

function project(name: string): { cwd: string; sub: string } {
  const top = join(root, name);
  mkdirSync(join(top, ".git"), { recursive: true });
  const cwd = join(top, "work");
  const sub = join(cwd, "a", "locked");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, "GEMINI.md"), "instructions");
  writeFileSync(join(cwd, "a", "GEMINI.md"), "instructions");
  return { cwd, sub };
}

// Root lists every directory, so the modes below deny it nothing.
const asUser = process.getuid?.() !== 0;

test.skipIf(!asUser)("a searchable subdirectory that cannot be listed refuses the launch by name", () => {
  const { cwd, sub } = project("searchable");
  chmodSync(sub, 0o311); // search and write, no read: open-by-name works, listing does not
  locked.push(sub);
  expect(() => hermeticShadowPaths("gemini", cwd)).toThrow(`gemini --hermetic cannot read ${sub}`);
  const request: RunRequest = { agent: "gemini", prompt: "x", cwd, hermetic: true, sandboxed: true };
  const sandbox: SandboxOptions = { blockPaths: [] };
  expect(() => shadowHermeticInstructions(request, sandbox)).toThrow("cannot rule out or hide project instruction files there");
  expect(sandbox.blockPaths).toEqual([]);
});

test.skipIf(!asUser)("a subdirectory this user cannot search either is left out: nothing in it can be opened", () => {
  const { cwd, sub } = project("closed");
  chmodSync(sub, 0o000);
  locked.push(sub);
  expect(hermeticShadowPaths("gemini", cwd)).toEqual([join(cwd, "a", "GEMINI.md")]);
});

test("a readable tree still lists every GEMINI.md below the working directory", () => {
  const { cwd, sub } = project("readable");
  expect(hermeticShadowPaths("gemini", cwd).sort()).toEqual([join(cwd, "a", "GEMINI.md"), join(sub, "GEMINI.md")].sort());
});
