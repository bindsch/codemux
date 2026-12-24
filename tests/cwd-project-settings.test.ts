import { afterAll, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CWD_PROJECT_NAMES, CWD_PROJECT_SETTINGS_AGENTS, assertCleanProjectAncestors, cwdProjectSettingsRequest,
  isCwdProjectSettingsAgent, validateCwdProjectSettings,
} from "../src/cwd-project-settings.js";
import { PROJECT_SETTINGS_AGENTS, validateProjectSettingsRequest } from "../src/claude-project-settings.js";
import { getAdapter } from "../src/adapters/index.js";
import { buildPiSessionCommand } from "../src/session/pi-session.js";
import { populateQwenStrictHome } from "../src/qwen-strict-home.js";
import type { RunRequest } from "../src/types.js";

// Fixture trees only: no harness and no model is started. The live proof
// of each harness (droid, goose, agy, pi, qwen) is in the parity notes.
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/cwd-project-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const dir = (path: string) => { mkdirSync(path, { recursive: true }); return path; };
const file = (path: string, text = "x") => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path; };
// The checkout sits below directories this test does not own, so the
// ancestor walk is given a view of the filesystem that ends at the fixture root.
const fenced = (path: string, options: { throwIfNoEntry: false }) =>
  path.startsWith(`${root}/`) ? lstatSync(path, options) : undefined;
const base = (agent: string, cwd: string) => ({ agent, hermetic: true, sandbox: true, cwd });

test("the working-directory agents are droid, goose, agy, pi, and qwen, and the shared gate lists them", () => {
  expect([...CWD_PROJECT_SETTINGS_AGENTS].sort()).toEqual(["agy", "droid", "goose", "pi", "qwen"]);
  for (const agent of CWD_PROJECT_SETTINGS_AGENTS) {
    expect(isCwdProjectSettingsAgent(agent)).toBe(true);
    expect((PROJECT_SETTINGS_AGENTS as readonly string[]).includes(agent)).toBe(true);
  }
  expect(isCwdProjectSettingsAgent("aider")).toBe(false);
  expect(isCwdProjectSettingsAgent("__proto__")).toBe(false);
});

test.each([...CWD_PROJECT_SETTINGS_AGENTS])("%s: the flag needs --hermetic and scode, and refuses --tools none and --experiment-mcp", (agent) => {
  const cwd = dir(join(root, `gate-${agent}/project`));
  expect(() => validateCwdProjectSettings(base(agent, cwd), fenced)).not.toThrow();
  expect(() => validateCwdProjectSettings({ ...base(agent, cwd), hermetic: false }, fenced)).toThrow("requires --hermetic");
  expect(() => validateCwdProjectSettings({ ...base(agent, cwd), sandbox: false }, fenced)).toThrow("requires the scode sandbox");
  expect(() => validateCwdProjectSettings({ ...base(agent, cwd), tools: "none" }, fenced)).toThrow("cannot be combined with --tools none");
  expect(() => validateCwdProjectSettings({ ...base(agent, cwd), experimentMcp: "spec.json" }, fenced)).toThrow("cannot be combined with --experiment-mcp");
});

test.each([...CWD_PROJECT_SETTINGS_AGENTS])("%s: project names load from the working directory and are refused in every directory above it", (agent) => {
  const top = dir(join(root, `walk-${agent}`));
  const cwd = dir(join(top, "a/b/project"));
  for (const name of CWD_PROJECT_NAMES[agent]) {
    // In the working directory itself: the point of the flag.
    const own = name.startsWith(".") && !name.includes("hints") ? dir(join(cwd, name)) : file(join(cwd, name));
    expect(() => validateCwdProjectSettings(base(agent, cwd), fenced)).not.toThrow();
    rmSync(own, { recursive: true, force: true });
    // One level up, and at the top of the tree: refused, naming the path.
    for (const above of [join(top, "a/b"), top]) {
      const planted = file(join(above, name));
      // Compared without case: a case-insensitive volume reports the first spelling it holds.
      let message = "";
      try { validateCwdProjectSettings(base(agent, cwd), fenced); } catch (error) { message = String(error); }
      expect(message.toLowerCase()).toContain(`refuses a working directory below ${planted}`.toLowerCase());
      rmSync(planted);
    }
  }
  // A dangling link above the working directory counts.
  const link = join(top, "a", CWD_PROJECT_NAMES[agent][0]);
  symlinkSync(join(top, "absent"), link);
  expect(() => assertCleanProjectAncestors(agent, cwd, CWD_PROJECT_NAMES[agent])).toThrow("refuses a working directory below");
  rmSync(link);
});

test("an agent without a working-directory mapping is refused", () => {
  expect(() => validateCwdProjectSettings(base("cursor", root), fenced)).toThrow("has no working-directory mapping for cursor");
  // The shared validator still names the mapped agents for an unmapped one.
  expect(() => validateProjectSettingsRequest({ agent: "synthetic-harness", hermetic: true, autonomy: "low", sandbox: true, cwd: root }))
    .toThrow("synthetic-harness has no project setting source mapping");
});

test("the adapter request maps its own fields", () => {
  const request = cwdProjectSettingsRequest({ agent: "droid", hermetic: true, sandboxed: true, cwd: root, tools: "default" });
  expect(request).toEqual({ agent: "droid", hermetic: true, sandbox: true, cwd: root, tools: "default", experimentMcp: undefined });
  expect(cwdProjectSettingsRequest({ agent: "goose" })).toMatchObject({ hermetic: false, sandbox: false });
});

test("pi trusts the project and keeps its context files; a plain hermetic run does neither", () => {
  const cwd = dir(join(root, "pi/project"));
  const pi = getAdapter("pi", { HOME: join(root, "pi/home"), PATH: "" });
  const hermetic: RunRequest = { agent: "pi", prompt: "p", hermetic: true, sandboxed: true, cwd, autonomy: "low" };
  const plain = pi.buildRunCommand(hermetic);
  expect(plain).toContain("--no-approve");
  expect(plain).toContain("--no-context-files");
  const project = pi.buildRunCommand({ ...hermetic, experimentProjectSettings: true });
  expect(project).toContain("--approve");
  expect(project).not.toContain("--no-approve");
  expect(project).not.toContain("--no-context-files");
  // Session turns carry the same pair.
  const turn = { sessionId: "1b91a970-7a85-421e-b9d0-09b06665b637", autonomy: "low" as const, hermetic: true };
  expect(buildPiSessionCommand(turn)).toEqual(expect.arrayContaining(["--no-approve", "--no-context-files"]));
  const projectTurn = buildPiSessionCommand({ ...turn, projectSettings: true });
  expect(projectTurn).toContain("--approve");
  expect(projectTurn).not.toContain("--no-context-files");
});

test("qwen leaves safe mode off only under the flag, and its private home takes no operator settings", () => {
  const qwen = getAdapter("qwen", { HOME: join(root, "qwen/home"), PATH: "" });
  const request: RunRequest = { agent: "qwen", prompt: "p", hermetic: true, sandboxed: true, cwd: root, autonomy: "low" };
  expect(qwen.buildRunCommand(request)).toContain("--safe-mode");
  expect(qwen.buildRunCommand({ ...request, experimentProjectSettings: true })).not.toContain("--safe-mode");
  const brand = dir(join(root, "qwen/brand"));
  file(join(brand, "settings.json"), '{"operator":true}');
  const inherited = dir(join(root, "qwen/inherited")), empty = dir(join(root, "qwen/empty"));
  populateQwenStrictHome(brand, inherited, true);
  populateQwenStrictHome(brand, empty, true, false);
  expect(existsSync(join(inherited, "settings.json"))).toBe(true);
  expect(existsSync(join(empty, "settings.json"))).toBe(false);
});

test("droid and agy keep the clean-directory rule outside the sandbox and lift it with the flag; goose has no such rule", () => {
  const env = { HOME: join(root, "h"), PATH: "", CODEMUX_GOOSE_PROVIDER_BASE_URL: "https://provider.invalid/v1",
    CODEMUX_GOOSE_PROVIDER_API_KEY: "synthetic", CODEMUX_GOOSE_PROVIDER_MODEL: "synthetic" };
  for (const [agent, name] of [["droid", "AGENTS.md"], ["goose", ".goosehints"], ["agy", "AGENTS.md"]] as const) {
    const cwd = dir(join(root, `adapter-${agent}/project`));
    dir(join(cwd, ".git"));
    file(join(cwd, name));
    const adapter = getAdapter(agent, env);
    const request: RunRequest = { agent, prompt: "p", hermetic: true, sandboxed: true, cwd, autonomy: "low", model: "synthetic" };
    // A hermetic Goose launch loads no context file at all, so it needs no clean directory.
    // Droid and agy hide the files inside scode (src/hermetic-shadow.ts), so
    // the rule is theirs only without the sandbox.
    expect(() => adapter.validateRunRequest(request)).not.toThrow();
    const unsandboxed = () => adapter.validateRunRequest({ ...request, sandboxed: false, autonomy: "high" });
    if (agent === "droid") expect(unsandboxed).toThrow("requires a clean working directory");
    // A hermetic agy run needs scode in any case, so its files are always hidden.
    if (agent === "agy") expect(unsandboxed).toThrow("requires scode");
    // With the flag the working directory's file is accepted; the refusal that
    // remains can only come from directories above this checkout.
    try { adapter.validateRunRequest({ ...request, experimentProjectSettings: true }); }
    catch (error) { expect(String(error)).toContain("refuses a working directory below"); expect(String(error)).not.toContain(cwd); }
  }
});
