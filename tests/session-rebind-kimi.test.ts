/** `session --resume <id> --rebind-cwd` on Kimi Code. Kimi 2.7.2 resumes a
 * session only in the workspace its directory sits in and has no import,
 * and its fork stays in one workspace, so the move is a copy codemux
 * writes under a new Kimi id, modeled on Kimi's fork
 * (src/session/kimi-rebind.ts). The old session, the session index and the
 * project catalog are never written. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KimiSessionDriver } from "../src/session/kimi-driver.js";
import { copyKimiSession, findKimiSessionDir, kimiWorkspaceFor, kimiWorkspaceId, retargetKimiState } from "../src/session/kimi-rebind.js";
import { COPY_MOVE_AGENTS, NATIVE_SESSION } from "../src/session/rebind-state.js";
import { craftEntry, nativeIds, seedNativeIds, seedRegistry } from "./helpers/session-registry.js";
import { FakeTurnProcess, assistantText, hintLine, ID } from "./helpers/session-kimi-interleavings.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/kimi-rebind-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => Object.assign(NATIVE_SESSION, { id: null, movePending: false, cwd: null }));

const COPY = "session_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const usage = `${JSON.stringify({ type: "usage.record", usage: { inputOther: 100, output: 20, inputCacheRead: 30, inputCacheCreation: 0 } })}\n`;

/** A Kimi home holding session ID in the workspace of `old`. */
function store(name: string) {
  const dir = mkdtempSync(join(root, `${name}-`));
  const home = join(dir, "kimi-home"), from = join(dir, "old"), to = join(dir, "new");
  mkdirSync(from); mkdirSync(to);
  const source = join(home, "sessions", kimiWorkspaceId(from), ID);
  mkdirSync(join(source, "agents", "main", "tasks"), { recursive: true });
  mkdirSync(join(source, "logs"));
  writeFileSync(join(source, "logs", "kimi-code.log"), "log");
  writeFileSync(join(source, "upcoming-goals.json"), "{}");
  writeFileSync(join(source, "agents", "main", "wire.jsonl"), `${JSON.stringify({ type: "metadata", protocol_version: 1 })}\n${usage}`);
  writeFileSync(join(source, "agents", "main", "tasks", "t1.json"), "{}");
  symlinkSync(join(dir, "old"), join(source, "agents", "main", "link"));
  const state = {
    id: ID, version: 2, cwd: from, workDir: from, environmentCwd: from, environmentId: "local", createdAt: 1, updatedAt: 2, archived: true, title: "a title",
    custom: { goal: "g", other: 1 }, agents: { main: { homedir: join(source, "agents", "main"), type: "main" } },
  };
  writeFileSync(join(source, "state.json"), JSON.stringify(state));
  writeFileSync(join(home, "session_index.jsonl"), `${JSON.stringify({ sessionId: ID, sessionDir: source, workDir: from })}\n`);
  return { dir, home, from, to, source, state };
}
const files = (directory: string): string[] => readdirSync(directory, { recursive: true }).map(String).sort();
const snapshot = (directory: string): string => files(directory).map((name) => {
  const path = join(directory, name);
  return `${name}:${existsSync(path) && !readdirSyncSafe(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : "dir"}`;
}).join("\n");
function readdirSyncSafe(path: string): boolean {
  try { readdirSync(path); return true; } catch { return false; }
}

describe("the copy", () => {
  test("the workspace id is wd_<name>_<12 hex of the SHA-256 of the path>", () => {
    const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12);
    expect(kimiWorkspaceId("/Users/a/My Project!")).toBe(`wd_my-project_${hash("/Users/a/My Project!")}`);
    expect(kimiWorkspaceId("/a/b/")).toBe(`wd_b_${hash("/a/b")}`);
    expect(kimiWorkspaceId("/a/---")).toBe(`wd_workspace_${hash("/a/---")}`);
    expect(kimiWorkspaceId(`/a/${"x".repeat(60)}`)).toBe(`wd_${"x".repeat(40)}_${hash(`/a/${"x".repeat(60)}`)}`);
  });

  test("the catalog's own id for the directory wins; a computed id held by another root is refused", () => {
    const s = store("catalog");
    expect(kimiWorkspaceFor(s.home, s.to)).toBe(kimiWorkspaceId(s.to));
    writeFileSync(join(s.home, "projects.json"), JSON.stringify({ schema_version: 2, projects: { wd_alias_000000000000: { root: s.to }, wm_managed: { root: s.to } } }));
    expect(kimiWorkspaceFor(s.home, s.to)).toBe("wd_alias_000000000000");
    writeFileSync(join(s.home, "projects.json"), JSON.stringify({ projects: { [kimiWorkspaceId(s.to)]: { root: "/elsewhere" } } }));
    expect(() => kimiWorkspaceFor(s.home, s.to)).toThrow("to another directory");
  });

  test("the state document changes only the listed fields", () => {
    const s = store("state");
    const moved = retargetKimiState(s.state, { id: COPY, from: ID, cwd: "/new", sessionDir: "/h/sessions/w/n", now: 7 });
    expect(moved).toEqual({
      id: COPY, version: 2, cwd: "/new", createdAt: 7, updatedAt: 2, archived: false, title: "a title", forkedFrom: ID,
      custom: { other: 1 }, agents: { main: { homedir: "/h/sessions/w/n/agents/main", type: "main" } },
    });
    expect(() => retargetKimiState({ workDir: "/old" }, { id: COPY, from: ID, cwd: "/new", sessionDir: "/x", now: 7 })).toThrow("version 2");
  });

  test("a new session directory appears in the new workspace; nothing that existed changes", () => {
    const s = store("ok");
    const before = snapshot(s.home);
    expect(copyKimiSession({ brandHome: s.home, sessionId: ID, cwd: s.to, newId: COPY, now: 7 })).toBe(COPY);
    const copy = join(realpathSync(s.home), "sessions", kimiWorkspaceId(s.to), COPY);
    // Kimi's fork list: no logs, no goals file, no links; the wire log gains one record.
    expect(files(copy)).toEqual(["agents", "agents/main", "agents/main/tasks", "agents/main/tasks/t1.json", "agents/main/wire.jsonl", "state.json"]);
    const wire = readFileSync(join(copy, "agents", "main", "wire.jsonl"), "utf8");
    expect(wire).toBe(`${readFileSync(join(s.source, "agents", "main", "wire.jsonl"), "utf8")}${JSON.stringify({ type: "forked", agentId: "main", time: 7 })}\n`);
    const state = JSON.parse(readFileSync(join(copy, "state.json"), "utf8")) as Record<string, any>;
    expect(state.id).toBe(COPY);
    expect(state.cwd).toBe(s.to);
    expect(state.agents.main.homedir).toBe(join(copy, "agents", "main"));
    // Every file that existed, the index included, is byte for byte the same; no build directory stays.
    rmSync(copy, { recursive: true });
    rmSync(join(copy, ".."), { recursive: true });
    expect(snapshot(s.home)).toBe(before);
  });

  test("a session in no workspace or in two, and a linked workspace, are refused", () => {
    const s = store("guards");
    expect(() => findKimiSessionDir(s.home, COPY)).toThrow("no Kimi session directory");
    expect(() => findKimiSessionDir(s.home, "../x")).toThrow("not a Kimi session id");
    expect(() => copyKimiSession({ brandHome: s.home, sessionId: ID, cwd: s.to, newId: ID })).not.toThrow();
    expect(() => findKimiSessionDir(s.home, ID)).toThrow("more than one");
    const linked = store("linked");
    const outside = join(linked.dir, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(linked.home, "sessions", kimiWorkspaceId(linked.to)));
    expect(() => copyKimiSession({ brandHome: linked.home, sessionId: ID, cwd: linked.to, newId: COPY })).toThrow("not a plain directory");
    expect(readdirSync(outside)).toEqual([]);
    expect(readdirSync(linked.home).filter((name) => name.startsWith(".codemux-session-move-"))).toEqual([]);
  });

  // Review 15, finding 5: a process left in the sandbox swaps an entry for a
  // link between the listing and the copy. The copy used to follow the link
  // and store the target, a file outside the sandbox, in the Kimi home.
  test("an entry replaced by a link after it was listed is not followed", () => {
    const swap = (what: "file" | "directory" | "parent") => {
      const s = store(`swap-${what}`);
      const secret = join(s.dir, "secret");
      mkdirSync(secret);
      writeFileSync(join(secret, "t1.json"), "operator secret");
      const tasks = join(s.source, "agents", "main", "tasks");
      const at = what === "directory" ? "agents/main/tasks" : "agents/main/tasks/t1.json";
      const copy = () => copyKimiSession({ brandHome: s.home, sessionId: ID, cwd: s.to, newId: COPY, beforeOpen: (parts) => {
        if (parts.join("/") !== at) return;
        if (what === "file") { rmSync(join(tasks, "t1.json")); symlinkSync(join(secret, "t1.json"), join(tasks, "t1.json")); return; }
        // The directory is moved aside and a link to the secret's directory takes its name.
        renameSync(tasks, join(s.dir, "tasks-aside"));
        symlinkSync(secret, tasks);
      } });
      return { s, copy, copied: join(realpathSync(s.home), "sessions", kimiWorkspaceId(s.to), COPY) };
    };
    for (const [what, refusal] of [["file", "was a regular file when it was listed and is not one now"], ["directory", "is not a real directory"]] as const) {
      const { s, copy, copied } = swap(what);
      expect(copy).toThrow(refusal);
      expect(existsSync(copied)).toBe(false);
      expect(readdirSync(s.home).filter((name) => name.startsWith(".codemux-session-move-"))).toEqual([]);
    }
    // The file's directory is swapped while the file is opened: the file is
    // reached from the directory that was opened, so the session's own file is copied.
    const { copy, copied } = swap("parent");
    expect(copy()).toBe(COPY);
    expect(readFileSync(join(copied, "agents", "main", "tasks", "t1.json"), "utf8")).toBe("{}");
  });
});

describe("the move in the Kimi driver", () => {
  /** A resumed session over scripted turn processes. Each turn answers
   * under the id its command named. */
  async function drive(s: ReturnType<typeof store>, turns: number) {
    const registryPath = join(s.dir, "reg", "live-sessions.json");
    seedRegistry(registryPath, [craftEntry({ id: ID, agent: "kimi", cwd: s.to, harness_home: s.home, owner_pid: process.pid })]);
    seedNativeIds(registryPath, { [ID]: { cwd: s.from } });
    const events: Array<Record<string, any>> = [];
    const argvs: string[][] = [];
    let pending: ((child: FakeTurnProcess) => void) | null = null;
    const driver = new KimiSessionDriver({
      resumeSessionId: ID, autonomy: "high", cwd: s.to, hermetic: false, sandboxed: true, sandboxTrust: "standard", sandboxNoNet: false,
      sandboxScrubEnv: false, passEnv: [], authorPrefix: true, sessionTimeoutMs: null, registryPath, harnessHome: s.home, providerBaseUrl: null,
      spawnTurn: (argv) => new Promise((resolve) => { argvs.push(argv); pending = resolve as (child: FakeTurnProcess) => void; }),
      sink: (line) => { events.push(JSON.parse(line) as Record<string, any>); },
    });
    driver.adoptResumeClaim();
    const code = driver.run();
    try {
      for (let turn = 0; turn < turns; turn++) {
        driver.handleCallerLine(JSON.stringify({ type: "user", text: "probe" }));
        for (let waited = 0; pending === null && waited < 200; waited++) await Bun.sleep(2);
        if (pending === null) break;
        const child = new FakeTurnProcess();
        (pending as unknown as (child: FakeTurnProcess) => void)(child);
        pending = null;
        await Bun.sleep(5);
        const named = argvs.at(-1)![argvs.at(-1)!.indexOf("--session") + 1]!;
        for (const line of [assistantText("answer"), hintLine(named)]) driver.handleHarnessLine(line);
        writeFileSync(join(findKimiSessionDir(s.home, named), "agents", "main", "wire.jsonl"), usage.repeat(2 + turn));
        child.die({ code: 0, signal: null });
        await Bun.sleep(30);
      }
      driver.handleCallerEnd();
      return { events, argvs, code: await code, registryPath };
    } finally {
      driver.dispose();
    }
  }

  test("the first turn copies the session, records the new native id, and resumes it; the caller's id stays", async () => {
    expect(COPY_MOVE_AGENTS.has("kimi")).toBe(true);
    const s = store("engine");
    Object.assign(NATIVE_SESSION, { id: null, movePending: true, cwd: s.from });
    const run = await drive(s, 2);
    expect(run.code).toBe(0);
    const native = nativeIds(run.registryPath)![ID]!;
    expect(native.cwd).toBe(s.to);
    expect(native.native_id).not.toBe(ID);
    expect(run.argvs.map((argv) => argv[argv.indexOf("--session") + 1])).toEqual([native.native_id as string, native.native_id as string]);
    // One copy, in the new directory's workspace; the old session is still there.
    expect(readdirSync(join(s.home, "sessions", kimiWorkspaceId(s.to)))).toEqual([native.native_id as string]);
    expect(existsSync(join(s.source, "state.json"))).toBe(true);
    const completed = run.events.filter((event) => event.type === "turn_completed");
    expect(completed.map((event) => event.session_id)).toEqual([ID, ID]);
    expect(run.events.filter((event) => event.type === "error")).toEqual([]);
    // Usage is read from the copy's wire log: the copied totals are the baseline.
    expect(completed[0]!.usage.total_tokens).toBe(150);
    expect(completed[1]!.usage.total_tokens).toBe(150);
  });

  test("a later resume addresses Kimi by the recorded native id and copies nothing", async () => {
    const s = store("later");
    copyKimiSession({ brandHome: s.home, sessionId: ID, cwd: s.to, newId: COPY });
    Object.assign(NATIVE_SESSION, { id: COPY, movePending: false, cwd: null });
    const run = await drive(s, 1);
    expect(run.code).toBe(0);
    expect(run.argvs[0]![run.argvs[0]!.indexOf("--session") + 1]).toBe(COPY);
    expect(readdirSync(join(s.home, "sessions", kimiWorkspaceId(s.to)))).toEqual([COPY]);
    expect(run.events.find((event) => event.type === "turn_completed")!.session_id).toBe(ID);
  });

  test("a session with no directory in the store ends before any turn starts, and the move stays pending", async () => {
    const s = store("missing");
    rmSync(s.source, { recursive: true });
    Object.assign(NATIVE_SESSION, { id: null, movePending: true, cwd: s.from });
    const run = await drive(s, 1);
    expect(run.argvs).toEqual([]);
    expect(JSON.stringify(run.events)).toContain("could not move the kimi session");
    expect(nativeIds(run.registryPath)).toEqual({ [ID]: { cwd: s.from } });
  });
});
