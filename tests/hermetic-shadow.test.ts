import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { HERMETIC_SHADOW_NAMES, hermeticShadowPaths, shadowHermeticInstructions, shadowsHermeticInstructions } from "../src/hermetic-shadow.js";
import type { SandboxOptions } from "../src/sandbox.js";
import type { AgentId, RunRequest } from "../src/types.js";

// Fixture trees only: no harness and no model is started. The live proof
// (a planted code word answered by a plain run and not by a hermetic one)
// ran on 2026-12-09 for agy, cline, codex, droid, kimi, and openhands.
mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/hermetic-shadow-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const file = (path: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "x"); return path; };
const dir = (path: string) => { mkdirSync(path, { recursive: true }); return path; };
const project = (name: string) => { const top = dir(join(root, name)); dir(join(top, ".git")); return { top, cwd: dir(join(top, "a/b")) }; };

test("the paths run from the working directory to the project root and no further", () => {
  const { top, cwd } = project("walk");
  file(join(root, "AGENTS.md")); // above the project root: not the project's
  // Cline's names differ in more than letter case, so the list is the same on every filesystem.
  const expected = [file(join(cwd, "AGENTS.md")), file(join(top, "a/.clinerules")), dir(join(top, ".cline")), dir(join(top, ".claude/skills"))];
  expect(hermeticShadowPaths("cline", cwd).sort()).toEqual(expected.sort());
  // A dangling link counts: the harness would resolve it.
  symlinkSync(join(top, "missing"), join(top, "a/.agents"));
  expect(hermeticShadowPaths("cline", cwd)).toContain(join(top, "a/.agents"));
  // Droid's spellings of one name are all listed where the filesystem holds them.
  expect(hermeticShadowPaths("droid", cwd)).toContain(join(cwd, "AGENTS.md"));
  // Nested names and harnesses without a table.
  const skills = dir(join(cwd, ".agents/skills"));
  expect(hermeticShadowPaths("codex", cwd)).toEqual([skills]);
  expect(hermeticShadowPaths("claude", cwd)).toEqual([]);
});

test("OpenHands instruction names match in any letter case", () => {
  const { top, cwd } = project("case");
  const expected = [file(join(cwd, "Agents.MD")), file(join(top, ".CursorRules")), dir(join(top, ".openhands"))];
  file(join(cwd, "notes.md"));
  const found = hermeticShadowPaths("openhands", cwd);
  for (const path of expected) expect(found).toContain(path);
  expect(found).not.toContain(join(cwd, "notes.md"));
});

// CI run of 2026-12-26 on macOS: Kimi's table names AGENTS.md and
// agents.md, a file system that ignores letter case answers for both, and
// one file was blocked under two spellings.
test("a file is hidden once, under the spelling its directory lists", () => {
  const { cwd } = project("spelling");
  file(join(cwd, "AGENTS.md"));
  const ignoresCase = existsSync(join(cwd, "agents.MD"));
  expect(hermeticShadowPaths("kimi", cwd)).toEqual([join(cwd, "AGENTS.md")]);
  // Two entries that differ only in case are two files where the file system keeps them apart.
  if (!ignoresCase) {
    file(join(cwd, "agents.md"));
    expect(hermeticShadowPaths("kimi", cwd)).toEqual([join(cwd, "AGENTS.md"), join(cwd, "agents.md")]);
  }
  // A spelling no table names: where case is ignored the harness opens it, and the block names the entry itself.
  const other = project("spelling-other").cwd;
  file(join(other, ".Agents/Skills/x"));
  expect(hermeticShadowPaths("codex", other)).toEqual(ignoresCase ? [join(other, ".Agents/Skills")] : []);
});

test("only a sandboxed hermetic run without project settings is shadowed", () => {
  const base = { agent: "droid" as const, hermetic: true, sandboxed: true };
  expect(shadowsHermeticInstructions(base)).toBe(true);
  expect(shadowsHermeticInstructions({ ...base, sandboxed: false })).toBe(false);
  expect(shadowsHermeticInstructions({ ...base, hermetic: false })).toBe(false);
  expect(shadowsHermeticInstructions({ ...base, experimentProjectSettings: true })).toBe(false);
  // Aider fails on a hidden configuration file, so it is not in the table.
  expect(shadowsHermeticInstructions({ ...base, agent: "aider" })).toBe(false);
  expect(Object.keys(HERMETIC_SHADOW_NAMES).sort()).toEqual(["agy", "cline", "codex", "cursor", "droid", "gemini", "kimi", "openhands"]);
});

test("the blocks join the launch's sandbox options and keep the caller's own apart", () => {
  const { cwd } = project("apply");
  const hidden = file(join(cwd, "AGENTS.md"));
  const request: RunRequest = { agent: "cline", prompt: "p", hermetic: true, sandboxed: true, cwd };
  const sandbox: SandboxOptions = { blockPaths: ["/caller/block"] };
  shadowHermeticInstructions(request, sandbox);
  expect(sandbox.blockPaths).toEqual(["/caller/block", hidden]);
  expect(sandbox.callerBlockPaths).toEqual(["/caller/block"]);
  // Nothing to hide, nothing changed; no sandbox, nothing to do.
  const clean: SandboxOptions = {};
  shadowHermeticInstructions({ ...request, cwd: dir(join(root, "apply/clean")) }, clean);
  expect(clean).toEqual({});
  expect(() => shadowHermeticInstructions(request, undefined)).not.toThrow();
  const plain: SandboxOptions = {};
  shadowHermeticInstructions({ ...request, hermetic: false }, plain);
  expect(plain).toEqual({});
});

const env = (agent: AgentId, home: string): NodeJS.ProcessEnv => {
  if (agent === "agy") return { HOME: home, PATH: "" };
  const prefix = `CODEMUX_${agent.toUpperCase()}_PROVIDER_`;
  return { HOME: home, PATH: "", [`${prefix}BASE_URL`]: "https://provider.invalid/v1", [`${prefix}API_KEY`]: "synthetic", [`${prefix}MODEL`]: "synthetic" };
};

test.each(["agy", "cline", "droid", "gemini", "openhands"] as const)("%s: a sandboxed hermetic run accepts a directory with instruction files and no --cwd; an unsandboxed one refuses", (agent) => {
  const { cwd } = project(`adapter-${agent}`);
  file(join(cwd, agent === "gemini" ? "GEMINI.md" : "AGENTS.md"));
  const adapter = getAdapter(agent, env(agent, dir(join(root, `home-${agent}`))));
  const request: RunRequest = { agent, prompt: "p", hermetic: true, sandboxed: true, autonomy: "read-only", ...(agent === "agy" ? {} : { model: "synthetic" }) };
  expect(() => adapter.validateRunRequest({ ...request, cwd })).not.toThrow();
  expect(() => adapter.validateRunRequest(request)).not.toThrow();
  expect(() => adapter.validateRunRequest({ ...request, sandboxed: false, autonomy: "high", cwd })).toThrow();
});

// Live on 2026-12-09 (Gemini 0.60.0, Linux): a GEMINI.md above the working
// directory reached the model on a plain run and not on a hermetic one.
test("gemini: the context file, .gemini, and skill directories are hidden up to the project root; executable configuration stays refused", () => {
  const { top, cwd } = project("gemini-names");
  const context = file(join(top, "GEMINI.md"));
  const skills = dir(join(cwd, ".agents/skills"));
  const settings = dir(join(cwd, ".gemini"));
  expect(hermeticShadowPaths("gemini", cwd).sort()).toEqual([context, skills, settings].sort());
  const adapter = getAdapter("gemini", env("gemini", dir(join(root, "home-gemini-names"))));
  const request: RunRequest = { agent: "gemini", prompt: "p", hermetic: true, sandboxed: true, autonomy: "read-only", model: "synthetic", cwd };
  // An empty .gemini directory is hidden; one that holds settings is refused before launch.
  expect(() => adapter.validateRunRequest(request)).not.toThrow();
  file(join(settings, "settings.json"));
  expect(() => adapter.validateRunRequest(request)).toThrow("Gemini CLI");
});
