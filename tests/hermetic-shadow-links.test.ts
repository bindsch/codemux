/**
 * Review 12, K4. A hermetic launch hides project instruction files by
 * passing each path to scode as a block. Scode resolves the block's
 * symlinks and denies the link name and its target, so a hidden
 * `AGENTS.md` that is a link stays hidden (read in scode 0.7.1 and in its
 * `--dry-run` output on 2026-12-11). The exception is a target inside a
 * writable grant: there the allow wins and scode drops the block. A link
 * into the launch's own private home is therefore refused before launch.
 * Fixture trees only: no sandbox and no harness is started.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shadowHermeticInstructions, turnShadowedSandboxOptions } from "../src/hermetic-shadow.js";
import { buildScodeCommand, type SandboxOptions } from "../src/sandbox.js";
import type { RunRequest } from "../src/types.js";

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/shadow-links-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function fixture(name: string) {
  const base = join(root, name), cwd = join(base, "project"), privateHome = join(base, "private-home"), outside = join(base, "outside");
  for (const directory of [join(cwd, ".git"), privateHome, outside]) mkdirSync(directory, { recursive: true });
  writeFileSync(join(privateHome, "planted.md"), "instructions an earlier turn wrote\n");
  writeFileSync(join(outside, "real.md"), "instructions outside the project\n");
  const request: RunRequest = { agent: "kimi", prompt: "p", hermetic: true, sandboxed: true, cwd, autonomy: "low" };
  const build = (sandbox: SandboxOptions) => buildScodeCommand(["/bin/echo"], cwd, "low", sandbox, "scode", { HOME: base, PATH: "/usr/bin:/bin" }, true);
  return { cwd, privateHome, outside, request, build };
}

test("a hidden instruction file that links outside the writable grants is blocked by its own path", () => {
  const f = fixture("outside");
  symlinkSync(join(f.outside, "real.md"), join(f.cwd, "AGENTS.md"));
  const sandbox: SandboxOptions = { harnessStateDirs: [f.privateHome] };
  shadowHermeticInstructions(f.request, sandbox);
  expect(sandbox.instructionBlockPaths).toEqual([join(f.cwd, "AGENTS.md")]);
  const argv = f.build(sandbox);
  expect(argv.flatMap((value, index) => value === "--block" ? [argv[index + 1]] : [])).toContain(join(f.cwd, "AGENTS.md"));
});

test("a hidden instruction file that links into the launch's private home refuses the launch", () => {
  const f = fixture("inside");
  symlinkSync(join(f.privateHome, "planted.md"), join(f.cwd, "AGENTS.md"));
  const sandbox: SandboxOptions = {};
  shadowHermeticInstructions(f.request, sandbox);
  // The private home is granted after the blocks are computed, as a launch does.
  sandbox.harnessStateDirs = [f.privateHome];
  expect(() => f.build(sandbox)).toThrow("--hermetic cannot hide the project instruction file");
  // A session that starts a process per turn computes the blocks again: the link an earlier turn made is refused too.
  const session: SandboxOptions = { harnessStateDirs: [f.privateHome] };
  expect(() => f.build(turnShadowedSandboxOptions(session, f.request))).toThrow(join(f.cwd, "AGENTS.md"));
  // Without the link the same launch builds.
  rmSync(join(f.cwd, "AGENTS.md"));
  expect(() => f.build(turnShadowedSandboxOptions(session, f.request))).not.toThrow();
});
