/**
 * Review 30, the project-root walk of the harnesses checked after Aider.
 * A guard's walk must not end below the root the harness itself uses.
 *
 * - Cline and OpenCode ask git for the root. Git passes a `.git` directory
 *   that is no repository and answers with the repository above.
 * - OpenHands ends its search where `.git` exists through a link, so a
 *   `.git` link to nothing does not end it. Parts of cursor-agent test
 *   `.git` the same way.
 * Fixture trees only: no harness and no sandbox is started.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertCleanInstructionFiles } from "../src/clean-cwd.js";
import { validateClineProjectSettings } from "../src/cline-project-settings.js";
import { validateCursorProjectSettings } from "../src/cursor-project-settings.js";
import { gitCertainRoot } from "../src/git-certain-root.js";
import { assertNoOpenhandsProjectSkills } from "../src/openhands-skills.js";
import { assertNoClineProjectExecutionConfig, assertNoOpenCodeProjectExecutionConfig } from "../src/project-safety.js";

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review30-harness-roots-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function validGitDirectory(path: string): void {
  for (const part of ["objects", "refs"]) mkdirSync(join(path, part), { recursive: true });
  writeFileSync(join(path, "HEAD"), "ref: refs/heads/main\n");
}

/** `<repo>` is a real repository; `<repo>/sub` is the working directory, with the `.git` entry `plant` makes. */
function tree(name: string, plant: (sub: string) => void): { repo: string; sub: string } {
  const repo = join(root, name), sub = join(repo, "sub");
  mkdirSync(sub, { recursive: true });
  validGitDirectory(join(repo, ".git"));
  plant(sub);
  return { repo, sub };
}
const emptyGit = (sub: string): void => { mkdirSync(join(sub, ".git")); };
const realGit = (sub: string): void => { validGitDirectory(join(sub, ".git")); };
const danglingGit = (sub: string): void => { symlinkSync(join(sub, "nothing-here"), join(sub, ".git")); };

test("git's root ends a walk only at an entry git takes for a repository", () => {
  expect(gitCertainRoot(tree("certain-empty", emptyGit).sub)).toBe(false);
  expect(gitCertainRoot(tree("certain-real", realGit).sub)).toBe(true);
  expect(gitCertainRoot(tree("certain-dangling", danglingGit).sub)).toBe(false);
  expect(gitCertainRoot(tree("certain-gone", (sub) => writeFileSync(join(sub, ".git"), "gitdir: ../gone\n")).sub)).toBe(false);
  const pointed = tree("certain-pointer", (sub) => writeFileSync(join(sub, ".git"), "gitdir: ../.git\n"));
  expect(gitCertainRoot(pointed.sub)).toBe(true);
  const worktree = tree("certain-worktree", (sub) => writeFileSync(join(sub, ".git"), "gitdir: ../.git/worktrees/w\n"));
  mkdirSync(join(worktree.repo, ".git", "worktrees", "w"), { recursive: true });
  writeFileSync(join(worktree.repo, ".git", "worktrees", "w", "HEAD"), "ref: refs/heads/w\n");
  writeFileSync(join(worktree.repo, ".git", "worktrees", "w", "commondir"), "../..\n");
  expect(gitCertainRoot(worktree.sub)).toBe(true);
});

test("a hermetic cline run below a .git directory git passes is checked up to the repository above", () => {
  const passed = tree("cline-empty", emptyGit);
  writeFileSync(join(passed.repo, "AGENTS.md"), "from above\n");
  mkdirSync(join(passed.repo, ".cline"));
  writeFileSync(join(passed.repo, ".cline", "mcp.json"), "{}\n");
  expect(() => assertCleanInstructionFiles("cline", passed.sub, ["AGENTS.md"], undefined, undefined, gitCertainRoot)).toThrow(join(passed.repo, "AGENTS.md"));
  expect(() => assertNoClineProjectExecutionConfig(passed.sub)).toThrow(join(passed.repo, ".cline", "mcp.json"));
  const settings = { agent: "cline", hermetic: true, autonomy: "low", sandbox: true, cwd: passed.sub };
  expect(() => validateClineProjectSettings(settings)).toThrow("requires --cwd at the cline fixture repository root");

  const stopped = tree("cline-real", realGit);
  writeFileSync(join(stopped.repo, "AGENTS.md"), "from above\n");
  mkdirSync(join(stopped.repo, ".cline"));
  writeFileSync(join(stopped.repo, ".cline", "mcp.json"), "{}\n");
  expect(() => assertCleanInstructionFiles("cline", stopped.sub, ["AGENTS.md"], undefined, undefined, gitCertainRoot)).not.toThrow();
  expect(() => assertNoClineProjectExecutionConfig(stopped.sub)).not.toThrow();
  expect(() => validateClineProjectSettings({ ...settings, cwd: stopped.sub })).not.toThrow();
});

test("an opencode run below a .git directory git passes is checked up to the repository above", () => {
  const passed = tree("opencode-empty", emptyGit);
  writeFileSync(join(passed.repo, "opencode.json"), "{}\n");
  expect(() => assertNoOpenCodeProjectExecutionConfig(passed.sub)).toThrow(join(passed.repo, "opencode.json"));
  const stopped = tree("opencode-real", realGit);
  writeFileSync(join(stopped.repo, "opencode.json"), "{}\n");
  expect(() => assertNoOpenCodeProjectExecutionConfig(stopped.sub)).not.toThrow();
});

test("a .git link to nothing does not end the openhands walk or make a cursor project root", () => {
  const skills = tree("openhands-dangling", danglingGit);
  mkdirSync(join(skills.repo, ".openhands"));
  expect(() => assertNoOpenhandsProjectSkills(skills.sub)).toThrow(join(skills.repo, ".openhands"));

  const cursor = tree("cursor-dangling", danglingGit);
  const settings = { agent: "cursor", hermetic: true, autonomy: "low", sandbox: true, cwd: cursor.sub };
  expect(() => validateCursorProjectSettings(settings)).toThrow("requires --cwd at the cursor project root");
  // A real `.git` in the working directory is a root. A later rule of this check may still refuse the fixture's place.
  let refusal = "";
  try { validateCursorProjectSettings({ ...settings, cwd: tree("cursor-real", realGit).sub }); } catch (error) { refusal = String(error); }
  expect(refusal).not.toContain("requires --cwd at the cursor project root");
});
