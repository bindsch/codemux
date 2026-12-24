import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OpenHandsAdapter } from "../src/adapters/openhands.js";
import { assertNoOpenhandsProjectSkills, openhandsPublicSkillsCache, plantOpenhandsNoPublicSkills } from "../src/openhands-skills.js";
import type { RunRequest } from "../src/types.js";

// The skill channels a private HOME does not close on OpenHands 1.16.0
// (src/openhands-skills.ts). Found live on 2026-12-09: a hermetic
// `--tools none` run offered the model `invoke_skill`, because a fresh HOME
// clones the public skill repository and an AgentSkills-format skill makes
// the SDK attach the tool. The planted cache was checked against the
// installed SDK: an agent context built under such a HOME holds no skill.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });

function scratch(): string {
  mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
  const base = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/openhands-skills-")));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

describe("openhands public skill cache", () => {
  test("the planted cache is a directory holding only a .git file that names an absent directory", () => {
    const home = scratch();
    plantOpenhandsNoPublicSkills(home);
    const repo = openhandsPublicSkillsCache(home);
    expect(repo).toBe(join(home, ".openhands", "cache", "skills", "public-skills"));
    expect(readdirSync(repo)).toEqual([".git"]);
    // A .git FILE: git stops on it and does not search the parent directories.
    expect(readFileSync(join(repo, ".git"), "utf8")).toBe("gitdir: ./codemux-no-public-skills\n");
    expect(existsSync(join(repo, "codemux-no-public-skills"))).toBe(false);
    // No skills directory: load_public_skills returns no skill.
    expect(existsSync(join(repo, "skills"))).toBe(false);
    // Reopening the same home is accepted.
    expect(() => plantOpenhandsNoPublicSkills(home)).not.toThrow();
  });

  test("anything else at the cache path refuses", () => {
    for (const build of [
      (repo: string) => { mkdirSync(join(repo, ".git"), { recursive: true }); },
      (repo: string) => { mkdirSync(join(repo, "skills"), { recursive: true }); writeFileSync(join(repo, ".git"), "gitdir: x\n"); },
      (repo: string) => { mkdirSync(join(repo, ".."), { recursive: true }); writeFileSync(repo, "file"); },
      (repo: string) => { mkdirSync(join(repo, ".."), { recursive: true }); symlinkSync(join(repo, "..", "elsewhere"), repo); },
    ]) {
      const home = scratch();
      build(openhandsPublicSkillsCache(home));
      expect(() => plantOpenhandsNoPublicSkills(home)).toThrow("is not the planted one");
    }
  });

  test("every hermetic run home carries the planted cache, with or without tools", () => {
    const base = scratch();
    const home = join(base, "home"), cwd = join(base, "work");
    mkdirSync(home); mkdirSync(cwd);
    const adapter = new OpenHandsAdapter({ HOME: home, PATH: "/usr/bin:/bin",
      CODEMUX_OPENHANDS_PROVIDER_BASE_URL: "https://api.example/v1", CODEMUX_OPENHANDS_PROVIDER_API_KEY: "synthetic-key",
      CODEMUX_OPENHANDS_PROVIDER_MODEL: "provider-model" });
    for (const tools of ["none", "default"] as const) {
      const request: RunRequest = { agent: "openhands", prompt: "p", hermetic: true, sandboxed: true, tools, cwd };
      const context = adapter.prepareRun(request);
      try {
        expect(readdirSync(openhandsPublicSkillsCache(context.openhandsHermeticHome!.home))).toEqual([".git"]);
      } finally { adapter.cleanupRunSync(context); }
    }
    // The operator's own cache is never touched.
    expect(existsSync(openhandsPublicSkillsCache(home))).toBe(false);
  });
});

describe("openhands project skills", () => {
  const tree = () => {
    const base = scratch();
    const root = join(base, "repo"), work = join(root, "pkg", "sub");
    mkdirSync(work, { recursive: true });
    mkdirSync(join(root, ".git"));
    return { base, root, work };
  };

  test("a clean tree passes", () => {
    const { work } = tree();
    expect(() => assertNoOpenhandsProjectSkills(work)).not.toThrow();
  });

  test.each([".cursorrules", "AGENTS.md", "agents.md", "Agent.MD", "CLAUDE.md", "Gemini.md"])(
    "the instruction file %s refuses at the working directory, between, and at the Git root", (name) => {
      for (const place of ["work", "between", "root"] as const) {
        const { root, work } = tree();
        const directory = place === "work" ? work : place === "root" ? root : join(root, "pkg");
        writeFileSync(join(directory, name), "operator text");
        expect(() => assertNoOpenhandsProjectSkills(work)).toThrow(
          `openhands --hermetic requires a clean working directory owned by this run; offending path: ${join(directory, name)}`);
      }
    });

  test.each([".agents", ".openhands"])("the directory %s refuses, a dangling link included", (name) => {
    const first = tree();
    mkdirSync(join(first.root, name, "skills"), { recursive: true });
    expect(() => assertNoOpenhandsProjectSkills(first.work)).toThrow(join(first.root, name));
    const second = tree();
    symlinkSync(join(second.base, "absent"), join(second.work, name));
    expect(() => assertNoOpenhandsProjectSkills(second.work)).toThrow(join(second.work, name));
  });

  test("files above the Git root and unrelated names do not refuse", () => {
    const { base, root, work } = tree();
    writeFileSync(join(base, "AGENTS.md"), "outside the repository");
    writeFileSync(join(root, "README.md"), "docs");
    writeFileSync(join(work, "agents.md.bak"), "not a match");
    expect(() => assertNoOpenhandsProjectSkills(work)).not.toThrow();
  });

  test("the adapter applies the rule to hermetic runs and not under project settings", () => {
    const { root, work } = tree();
    const adapter = new OpenHandsAdapter({ HOME: root, CODEMUX_OPENHANDS_PROVIDER_BASE_URL: "https://api.example/v1",
      CODEMUX_OPENHANDS_PROVIDER_API_KEY: "synthetic-key", CODEMUX_OPENHANDS_PROVIDER_MODEL: "provider-model" });
    writeFileSync(join(root, "AGENTS.md"), "operator text");
    // Without scode nothing can hide the files, so the rule holds; inside
    // scode they are hidden instead (src/hermetic-shadow.ts).
    const request: RunRequest = { agent: "openhands", prompt: "p", hermetic: true, sandboxed: false, cwd: work, autonomy: "high" };
    expect(() => adapter.validateRunRequest(request)).toThrow("requires a clean working directory");
    expect(() => adapter.validateRunRequest({ ...request, hermetic: false })).not.toThrow();
    expect(() => adapter.validateRunRequest({ ...request, sandboxed: true, autonomy: "read-only" })).not.toThrow();
  });
});
