/**
 * Review 30, security. A hermetic run must not load configuration from a
 * directory its guard did not check.
 *
 * 1. Aider finds its git root with GitPython, which passes a `.git` entry
 *    that is no repository and goes on to the parent. The guard's walk
 *    ended at any `.git` entry, so a run from `<repo>/sub` with such an
 *    entry kept the plain `aider` command, and aider loaded
 *    `<repo>/.aider.conf.yml` and `<repo>/.env`.
 * 2. The walk below the working directory (Gemini, Cursor) did not enter a
 *    subdirectory that is a link, so an instruction file read through the
 *    link was not hidden.
 * Fixture trees only: no harness and no sandbox is started.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { aiderGitRoot } from "../src/aider-git-root.js";
import { AIDER_ISOLATED_ENTRY_PATH, aiderHermeticEntry, aiderProjectConfigPath } from "../src/aider-launcher.js";
import { validateAiderProjectSettings } from "../src/aider-project-settings.js";
import { hermeticShadowPaths } from "../src/hermetic-shadow.js";
import { assertNoAiderProjectExecutionConfig } from "../src/project-safety.js";
import { fakeAiderInstall } from "./helpers/aider-install.js";

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review30-roots-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A `.git` directory GitPython and git accept as a repository. */
function validGitDirectory(path: string): void {
  for (const part of ["objects", "refs"]) mkdirSync(join(path, part), { recursive: true });
  writeFileSync(join(path, "HEAD"), "ref: refs/heads/main\n");
}

/** `<repo>` is a repository with aider configuration; `<repo>/<name>` is the working directory. */
function repository(name: string, plant: (sub: string) => void): { repo: string; sub: string } {
  const repo = join(root, name), sub = join(repo, "sub");
  mkdirSync(sub, { recursive: true });
  validGitDirectory(join(repo, ".git"));
  writeFileSync(join(repo, ".env"), "OPENAI_API_BASE=http://127.0.0.1:1/v1\n");
  writeFileSync(join(repo, ".aider.conf.yml"), "lint-cmd: ./lint.sh\n");
  plant(sub);
  return { repo, sub };
}

/** `.git` entries GitPython passes on its way up. */
const PASSED: Array<[string, (sub: string) => void]> = [
  ["an empty .git file", (sub) => writeFileSync(join(sub, ".git"), "")],
  ["a .git directory without HEAD, objects and refs", (sub) => mkdirSync(join(sub, ".git"))],
  ["a .git file that is no pointer", (sub) => writeFileSync(join(sub, ".git"), "not a pointer\n")],
  ["a .git link to nothing", (sub) => symlinkSync(join(sub, "absent"), join(sub, ".git"))],
];

test("a hermetic aider run below a .git entry aider passes starts the isolated entry point", () => fakeAiderInstall((install) => {
  for (const [label, plant] of PASSED) {
    const { repo, sub } = repository(`passed-${PASSED.findIndex((entry) => entry[0] === label)}`, plant);
    expect(aiderGitRoot(sub)).toBe("no");
    expect(aiderProjectConfigPath(sub)).toBe(join(repo, ".aider.conf.yml"));
    expect(aiderHermeticEntry(sub, sub, install.path)).toEqual([install.interpreter, AIDER_ISOLATED_ENTRY_PATH, ""]);
    // The guard of every aider launch and the project-settings mode walk the same way.
    expect(() => assertNoAiderProjectExecutionConfig(sub)).toThrow(join(repo, ".aider.conf.yml"));
    expect(() => validateAiderProjectSettings({ agent: "aider", hermetic: true, sandbox: true, cwd: sub, autonomy: "low" }))
      .toThrow(`refuses a working directory below ${join(repo, ".aider.conf.yml")}`);
  }
}));

test("a .git entry aider stops at ends the walk, and a directory shaped as a git directory never keeps plain aider", () => fakeAiderInstall((install) => {
  const real = repository("real", (sub) => validGitDirectory(join(sub, ".git")));
  expect(aiderGitRoot(real.sub)).toBe("root");
  expect(aiderProjectConfigPath(real.sub)).toBeNull();
  expect(aiderHermeticEntry(real.sub, real.sub, install.path)).toEqual(["aider"]);
  // A worktree pointer: GitPython takes the directory for the root without reading the target.
  const pointer = repository("pointer", (sub) => writeFileSync(join(sub, ".git"), "gitdir: /nonexistent/worktrees/sub\n"));
  expect(aiderGitRoot(pointer.sub)).toBe("root");
  expect(aiderProjectConfigPath(pointer.sub)).toBeNull();
  // GitPython takes the root of such a directory from its parent or its core.worktree: no walk can name it.
  const shaped = repository("shaped", (sub) => { validGitDirectory(sub); validGitDirectory(join(sub, ".git")); });
  expect(aiderGitRoot(shaped.sub)).toBe("elsewhere");
  expect(aiderProjectConfigPath(shaped.sub)).toBe(shaped.sub);
  expect(aiderHermeticEntry(shaped.sub, shaped.sub, install.path)).toEqual([install.interpreter, AIDER_ISOLATED_ENTRY_PATH, ""]);
}));

test("the walk below the working directory lists a subdirectory that is a link, once per target", () => {
  const base = join(root, "links"), cwd = join(base, "project"), outside = join(base, "outside");
  validGitDirectory(join(cwd, ".git"));
  mkdirSync(join(outside, "deep"), { recursive: true });
  writeFileSync(join(outside, "GEMINI.md"), "instructions outside the project\n");
  writeFileSync(join(outside, "deep", "GEMINI.md"), "more\n");
  symlinkSync(outside, join(cwd, "sub"));
  // Links that lead back into the tree, to a second name of one target, and to nothing.
  symlinkSync(cwd, join(cwd, "loop"));
  symlinkSync(outside, join(cwd, "sub2"));
  symlinkSync(join(base, "absent"), join(cwd, "dangling"));
  expect(hermeticShadowPaths("gemini", cwd)).toEqual([join(cwd, "sub", "GEMINI.md"), join(cwd, "sub", "deep", "GEMINI.md")]);
  // A tree of links past the bound still refuses the launch.
  expect(() => hermeticShadowPaths("gemini", cwd, 2)).toThrow("found more than 2 directories below");
});
