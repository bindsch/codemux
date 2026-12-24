/** `--experiment-project-settings` on Cursor: the project's `.cursor/cli.json`
 * permission lists load while the operator's own files stay out
 * (src/cursor-project-settings.ts). */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CursorAdapter } from "../src/adapters/cursor.js";
import { PROJECT_SETTINGS_AGENTS, validateProjectSettingsRequest, type ProjectSettingsRequest } from "../src/claude-project-settings.js";
import { cursorProjectSettingsRequest, validateCursorProjectSettings } from "../src/cursor-project-settings.js";
import { featureFloor } from "../src/harness-contracts.js";
import { shadowsHermeticInstructions } from "../src/hermetic-shadow.js";
import { assertNoCursorProjectExecutionConfig, assertNoCursorProjectHooksOrServers } from "../src/project-safety.js";
import type { RunRequest } from "../src/types.js";

// Outside the checkout: no directory above it holds `.git`.
const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-cursor-project-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function fixture(name: string, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(root, `${name}-`));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}
const ok = (cwd: string, extra: Partial<ProjectSettingsRequest> = {}): ProjectSettingsRequest =>
  ({ agent: "cursor", hermetic: true, sandbox: true, autonomy: "low", cwd, ...extra });
const CLI_JSON = JSON.stringify({ permissions: { allow: ["Shell(echo)"], deny: ["Shell(rm)"] } });

describe("the request rules", () => {
  test("a hermetic, sandboxed, low-autonomy request at the project root passes, with or without .git", () => {
    validateCursorProjectSettings(ok(fixture("plain", { ".cursor/cli.json": CLI_JSON })));
    validateCursorProjectSettings(ok(fixture("repo", { ".git/HEAD": "ref: refs/heads/main\n", ".cursor/cli.json": CLI_JSON })));
  });
  test.each([
    ["without --hermetic", { hermetic: false }, "requires --hermetic"],
    ["without the sandbox", { sandbox: false }, "requires the scode sandbox"],
    ["at read-only", { autonomy: "read-only" }, "requires --auto low for cursor"],
    ["at medium", { autonomy: "medium" }, "requires --auto low for cursor"],
    ["at high", { autonomy: "high" }, "requires --auto low for cursor"],
    ["with --tools none", { tools: "none" }, "cannot be combined with --tools none"],
    ["with --experiment-mcp", { experimentMcp: "/spec.json" }, "cannot be combined with --experiment-mcp"],
  ] as Array<[string, Partial<ProjectSettingsRequest>, string]>)("a request %s is refused", (_name, extra, message) => {
    expect(() => validateCursorProjectSettings(ok(fixture("refuse"), extra))).toThrow(`--experiment-project-settings ${message}`);
  });
  test("a session request meets the same level rule", () => {
    expect(() => validateCursorProjectSettings(ok(fixture("session"), { session: true, autonomy: "high" }))).toThrow("requires --auto low for cursor");
    validateCursorProjectSettings(ok(fixture("session"), { session: true }));
  });
  test("a working directory below a repository root is refused: Cursor would load that root's files", () => {
    const repo = fixture("outer", { ".git/HEAD": "ref: refs/heads/main\n", "inner/keep": "" });
    expect(() => validateCursorProjectSettings(ok(join(repo, "inner")))).toThrow(`requires --cwd at the cursor project root: ${repo} holds .git`);
  });
  test("a working directory below a directory that holds a Cursor project name is refused", () => {
    for (const name of [".cursor", "AGENTS.md", "CLAUDE.md", ".cursorrules", ".claude", ".agents"]) {
      const outer = fixture("above", { [`${name}/keep`.replace(/\.md\/keep$/, ".md").replace(".cursorrules/keep", ".cursorrules")]: "x", "inner/keep": "" });
      expect(() => validateCursorProjectSettings(ok(join(outer, "inner"))), name).toThrow(`refuses a working directory below ${join(outer, name)}`);
    }
  });
  test("the shared validator routes cursor here, and cursor is a project-settings agent with a floor", () => {
    expect((PROJECT_SETTINGS_AGENTS as readonly string[]).includes("cursor")).toBe(true);
    expect(featureFloor("cursor", "project-settings")).toBe("2026.12.10");
    expect(() => validateProjectSettingsRequest(ok(fixture("shared"), { autonomy: "high" }))).toThrow("requires --auto low for cursor");
    validateProjectSettingsRequest(ok(fixture("shared")));
  });
  test("the adapter's request view defaults the missing fields to refusals", () => {
    expect(cursorProjectSettingsRequest({ agent: "cursor", cwd: "/x" })).toEqual({ agent: "cursor", hermetic: false, sandbox: false,
      autonomy: "", cwd: "/x", tools: undefined, experimentMcp: undefined, passthroughEnv: undefined });
  });
});

describe("the project files the mode lets through", () => {
  test("the permission file passes in this mode only", () => {
    const dir = fixture("cli", { ".cursor/cli.json": CLI_JSON });
    assertNoCursorProjectHooksOrServers(dir);
    expect(() => assertNoCursorProjectExecutionConfig(dir)).toThrow("cli.json");
  });
  test.each([".cursor/hooks.json", ".cursor/mcp.json", ".cursor/hooks/run.sh", ".cursor/plugins/p/plugin.json", ".cursor/agents/a.md"])(
    "%s stays refused", (path) => {
      expect(() => assertNoCursorProjectHooksOrServers(fixture("exec", { [path]: "{}" }))).toThrow("refuses repository executable configuration");
    });
  test("the project's files are not hidden from the run in this mode", () => {
    const base = { agent: "cursor", hermetic: true, sandboxed: true } as const;
    expect(shadowsHermeticInstructions(base)).toBe(true);
    expect(shadowsHermeticInstructions({ ...base, experimentProjectSettings: true })).toBe(false);
  });
});

describe("the adapter gate", () => {
  const adapter = new CursorAdapter((name) => (name === "cursor-agent" ? "/usr/local/bin/cursor-agent" : null), { HOME: root, PATH: "/usr/bin" });
  const request = (cwd: string, extra: Partial<RunRequest> = {}): RunRequest =>
    ({ agent: "cursor", prompt: "hi", hermetic: true, sandboxed: true, autonomy: "low", experimentProjectSettings: true, cwd, ...extra }) as RunRequest;
  test("a project with a permission file is accepted, and its launch carries no flag that overrides the lists", () => {
    const dir = fixture("gate", { ".cursor/cli.json": CLI_JSON, "AGENTS.md": "rule\n" });
    adapter.validateRunRequest(request(dir));
    const argv = adapter.buildRunCommand(request(dir));
    for (const flag of ["--force", "--yolo", "--auto-review", "--allowed-tools", "--approve-mcps"]) expect(argv).not.toContain(flag);
    expect(argv.slice(0, 2)).toEqual(["env", expect.stringMatching(/^HOME=/)]);
  });
  test("the same project is refused without the flag, and a hook file is refused with it", () => {
    const dir = fixture("gate", { ".cursor/cli.json": CLI_JSON });
    expect(() => adapter.validateRunRequest(request(dir, { experimentProjectSettings: false }))).toThrow("cli.json");
    const hooked = fixture("gate", { ".cursor/cli.json": CLI_JSON, ".cursor/hooks.json": "{}" });
    expect(() => adapter.validateRunRequest(request(hooked))).toThrow("hooks.json");
  });
  test("a level other than low is refused at the adapter too", () => {
    expect(() => adapter.validateRunRequest(request(fixture("gate"), { autonomy: "high" }))).toThrow("requires --auto low for cursor");
  });
});
