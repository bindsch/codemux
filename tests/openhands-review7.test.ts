import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OpenHandsAdapter } from "../src/adapters/openhands.js";
import { hermeticShadowPaths, turnShadowedSandboxOptions } from "../src/hermetic-shadow.js";
import { openhandsMcpConfigPath, removeOpenhandsPlaywrightMcp } from "../src/openhands-mcp.js";
import type { SandboxOptions } from "../src/sandbox.js";
import { prepareOpenhandsSessionTurn } from "../src/session/openhands-turn.js";
import type { RunRequest } from "../src/types.js";

// Review round 7 of the parity work (2026-12-10): one regression test per
// finding in the OpenHands and hermetic-shadow code.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });

function scratch(): string {
  mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
  const base = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/openhands-review7-")));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  return base;
}
const root = process.getuid?.() === 0;

describe("finding 1: a turn installs the Playwright server only when its own command asks for it", () => {
  function home() {
    const base = scratch();
    const dir = join(base, "home"), bin = join(base, "bin");
    mkdirSync(dir); mkdirSync(bin);
    writeFileSync(join(bin, "playwright-mcp"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    return { base, dir, playwright: { pathEnv: `${bin}:/usr/bin:/bin`, forbiddenRoot: dir } };
  }

  test("a resumed turn without the option removes the earlier turn's server file", () => {
    const { dir, playwright } = home();
    const config = openhandsMcpConfigPath(join(dir, ".openhands"));
    expect(prepareOpenhandsSessionTurn({ home: dir, tools: "default", model: "m", playwright })).not.toBeNull();
    expect(JSON.parse(readFileSync(config, "utf8")).mcpServers.playwright).toBeDefined();
    // The resume: the same home, a command without --enable-playwright-mcp.
    expect(prepareOpenhandsSessionTurn({ home: dir, tools: "default", model: "m" })).toBeNull();
    expect(existsSync(config)).toBe(false);
    // And back on when a later turn asks again.
    expect(prepareOpenhandsSessionTurn({ home: dir, tools: "default", model: "m", playwright })).not.toBeNull();
    expect(existsSync(config)).toBe(true);
  });

  test("a server file the turn child wrote itself is removed too, a link is not followed, a directory refuses", () => {
    const { base, dir } = home();
    prepareOpenhandsSessionTurn({ home: dir, tools: "default", model: "m" });
    const persistence = join(dir, ".openhands"), config = openhandsMcpConfigPath(persistence);
    writeFileSync(config, JSON.stringify({ mcpServers: { planted: { command: "/bin/true" } } }));
    prepareOpenhandsSessionTurn({ home: dir, tools: "default", model: "m" });
    expect(existsSync(config)).toBe(false);
    const outside = join(base, "outside.json");
    writeFileSync(outside, "untouched");
    symlinkSync(outside, config);
    removeOpenhandsPlaywrightMcp(persistence);
    expect(lstatSync(config, { throwIfNoEntry: false })).toBeUndefined();
    expect(readFileSync(outside, "utf8")).toBe("untouched");
    mkdirSync(config);
    expect(() => prepareOpenhandsSessionTurn({ home: dir, tools: "default", model: "m" })).toThrow("a directory where the server file belongs");
    // A home without the persistence directory has nothing to remove.
    const empty = join(base, "empty");
    mkdirSync(empty);
    expect(() => removeOpenhandsPlaywrightMcp(join(empty, ".openhands"))).not.toThrow();
    expect(existsSync(join(empty, ".openhands"))).toBe(false);
  });
});

describe("finding 2: a tools-none action failure keeps the result envelope", () => {
  const adapter = new OpenHandsAdapter({ HOME: "/h" });
  const message = JSON.stringify({ kind: "MessageEvent", source: "agent", llm_message: { role: "assistant", content: [{ type: "text", text: "partial answer" }] } });
  const action = JSON.stringify({ kind: "ActionEvent", source: "agent", tool_name: "invoke_skill", action: { kind: "InvokeSkillAction" } });
  const stream = `${message}\n${action}\n`;
  const request: RunRequest = { agent: "openhands", prompt: "p", hermetic: true, tools: "none" };
  const run = (extra: Partial<RunRequest>) => adapter.processRunResult(
    { success: true, exitCode: 0, stdout: stream, stderr: "" }, { ...request, ...extra });

  test("--result-json prints the envelope with the codemux block, and the run fails", () => {
    const result = run({ resultJson: true });
    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("codemux: openhands ran the action invoke_skill in a --tools none run");
    const envelope = JSON.parse(result.stdout) as { codemux?: { agent?: string } };
    expect(envelope.codemux?.agent).toBe("openhands");
    expect(result.stdout).not.toContain("ActionEvent");
    // The whole stream is still what the hermetic check scans.
    expect(result.scanSurface).toContain("ActionEvent");
  });

  test("a plain run prints the answer text, never the raw event stream, and fails", () => {
    const result = run({});
    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).not.toContain('"kind"');
    expect(result.stderr).toContain("ran the action invoke_skill");
  });

  test("without an action both shapes succeed as before", () => {
    const clean = { success: true, exitCode: 0, stdout: `${message}\n`, stderr: "" };
    expect(adapter.processRunResult(clean, { ...request, resultJson: true }).success).toBe(true);
    expect(adapter.processRunResult(clean, request).success).toBe(true);
  });
});

describe("finding 3: a directory the shadow walk cannot read refuses the launch, for every harness", () => {
  const tree = (mode: number) => {
    const base = scratch();
    const top = join(base, "repo"), middle = join(top, "pkg"), work = join(middle, "sub");
    mkdirSync(work, { recursive: true });
    mkdirSync(join(top, ".git"));
    writeFileSync(join(middle, "AGENTS.md"), "operator text");
    return { middle, work, lock: () => { chmodSync(middle, mode); cleanup.push(() => chmodSync(middle, 0o755)); } };
  };

  test.skipIf(root)("openhands: a searchable directory that cannot be listed refuses (its names match in any letter case)", () => {
    const { middle, work, lock } = tree(0o311);
    expect(hermeticShadowPaths("openhands", work)).toEqual([join(middle, "AGENTS.md")]);
    lock();
    expect(() => hermeticShadowPaths("openhands", work)).toThrow(`openhands --hermetic cannot read ${middle}`);
  });

  test.skipIf(root)("exact-name harnesses still find and hide the file by name there", () => {
    const { middle, work, lock } = tree(0o311);
    lock();
    for (const agent of ["kimi", "cline", "droid"] as const) {
      expect(hermeticShadowPaths(agent, work)).toContain(join(middle, "AGENTS.md"));
    }
  });

  test.skipIf(root)("a directory that denies the lookup itself refuses for every harness in the table", () => {
    // Listable but not searchable: no name in it can be looked up. The
    // walk starts above it, as a launch whose --cwd is its parent's sibling would.
    const { middle, lock } = tree(0o600);
    lock();
    for (const agent of ["codex", "kimi", "agy", "cline", "droid", "openhands"] as const) {
      expect(() => hermeticShadowPaths(agent, middle)).toThrow(`${agent} --hermetic cannot read ${middle}`);
    }
  });
});

describe("finding 4: a session with one process per turn computes the blocks again for every turn", () => {
  test("an instruction file created after the session started is blocked on the next turn", () => {
    const base = scratch();
    const work = join(base, "repo");
    mkdirSync(join(work, ".git"), { recursive: true });
    const request: RunRequest = { agent: "kimi", prompt: "p", cwd: work, hermetic: true, sandboxed: true };
    const session: SandboxOptions = { blockPaths: ["/caller/block"] };
    const first = turnShadowedSandboxOptions(session, request);
    expect(first.blockPaths).toEqual(["/caller/block"]);
    // What a turn, or anyone else, can do between two turns.
    writeFileSync(join(work, "AGENTS.md"), "written after launch");
    const second = turnShadowedSandboxOptions(session, request);
    // (A file system that ignores letter case also reports the lowercase spelling.)
    expect(second.blockPaths![0]).toBe("/caller/block");
    expect(second.blockPaths).toContain(join(work, "AGENTS.md"));
    expect(second.callerBlockPaths).toEqual(["/caller/block"]);
    // The session's own options are not changed, so nothing accumulates.
    expect(session).toEqual({ blockPaths: ["/caller/block"] });
    expect(second).not.toBe(session);
  });

  test("a session that does not shadow gets its own options back", () => {
    const session: SandboxOptions = { blockPaths: [] };
    expect(turnShadowedSandboxOptions(session, { agent: "kimi", prompt: "p", sandboxed: true })).toBe(session);
    expect(turnShadowedSandboxOptions(session, { agent: "claude", prompt: "p", hermetic: true, sandboxed: true })).toBe(session);
    expect(turnShadowedSandboxOptions(session, { agent: "kimi", prompt: "p", hermetic: true, sandboxed: true, experimentProjectSettings: true })).toBe(session);
  });

  test("every turn's sandbox options pass through it, and the session start file stays within its size", () => {
    const read = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");
    const spawn = read("src/session/turn-driver-spawn.ts");
    expect(spawn).toContain("turnShadowedSandboxOptions(sandboxOptions, { ...runLike, hermetic, sandboxed: Boolean(options.sandbox), experimentProjectSettings })");
    // The turn driver arm takes the same builder, so its turns are covered too.
    expect(read("src/session/turn-driver-launch.ts")).toContain("sandboxOptions: turnSandboxOptions(runEnv)");
    expect(read("src/session/cli-launch.ts").split("\n").length).toBeLessThanOrEqual(501);
  });
});
