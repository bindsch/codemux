/** `session --resume <id> --rebind-cwd` on Qwen Code. Qwen 0.24.0 reads a
 * session only from the current directory's project and has no export,
 * import, or cross-project fork, so the move is a copy codemux writes: a
 * new file under the same id in the new directory's project, with the
 * records' `cwd` set to the new directory (src/session/qwen-rebind.ts).
 * The old file is never written. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { QWEN_DRIVER_PROFILE } from "../src/session/qwen-driver.js";
import { copyQwenSession, qwenChatsDir, qwenRuntimeDirs, retargetQwenSession } from "../src/session/qwen-rebind.js";
import { COPY_MOVE_AGENTS, NATIVE_SESSION } from "../src/session/rebind-state.js";
import { claimForResume } from "../src/session/registry.js";
import type { TurnAgentDriverOptions } from "../src/session/turn-driver-types.js";
import { craftEntry, nativeIds, probe, seedNativeIds, seedRegistry } from "./helpers/session-registry.js";
import { engineSession, fakeTurnProcess, type EngineSession } from "./helpers/session-turn-engine.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/qwen-rebind-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => Object.assign(NATIVE_SESSION, { id: null, movePending: false, cwd: null }));

const ID = "3e2a3c12-073a-4ea0-a156-1380981ade97";
const record = (cwd: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ uuid: "u", parentUuid: null, sessionId: ID, type: "user", cwd, version: "0.24.0", message: { text: `I am in ${cwd}` }, ...extra });
const sessionText = (cwd: string) => `${record(cwd)}\n${record(cwd, { type: "assistant", uuid: "v" })}\n${record(`${cwd}/.qwen/worktrees/w`, { uuid: "w" })}\n{"cut`;

/** A runtime directory holding the session in the project of `from`. */
function store(name: string) {
  const dir = mkdtempSync(join(root, `${name}-`));
  const runtimeDir = join(dir, "qwen");
  const from = join(dir, "old"), to = join(dir, "new");
  mkdirSync(from); mkdirSync(to);
  const source = join(qwenChatsDir(runtimeDir, from), `${ID}.jsonl`);
  mkdirSync(qwenChatsDir(runtimeDir, from), { recursive: true });
  writeFileSync(source, sessionText(from));
  return { dir, runtimeDir, from, to, source, target: join(qwenChatsDir(runtimeDir, to), `${ID}.jsonl`) };
}
const copy = (s: ReturnType<typeof store>, to = s.to) =>
  copyQwenSession({ sourceRuntimeDir: s.runtimeDir, runtimeDir: s.runtimeDir, sessionId: ID, from: s.from, to });

describe("the copy", () => {
  test("the project directory is the path with every other character replaced by a dash", () => {
    expect(qwenChatsDir("/r", "/a/b_c.d/e f")).toBe("/r/projects/-a-b-c-d-e-f/chats");
  });

  test("only the cwd of records that named the old directory changes", () => {
    const moved = retargetQwenSession(sessionText("/old/place"), ID, "/new/place").split("\n");
    const before = sessionText("/old/place").split("\n");
    expect(moved).toHaveLength(before.length);
    expect(JSON.parse(moved[0]!)).toEqual({ ...(JSON.parse(before[0]!) as object), cwd: "/new/place" });
    expect(JSON.parse(moved[1]!)).toEqual({ ...(JSON.parse(before[1]!) as object), cwd: "/new/place" });
    // The text of a message, a record of another directory, and a cut line stay.
    expect((JSON.parse(moved[0]!) as { message: { text: string } }).message.text).toBe("I am in /old/place");
    expect(moved[2]).toBe(before[2]!);
    expect(moved[3]).toBe('{"cut');
    for (const bad of ["", "not json", "[]", JSON.stringify({ sessionId: "other", cwd: "/x" }), JSON.stringify({ sessionId: ID })]) {
      expect(() => retargetQwenSession(bad, ID, "/n")).toThrow("does not name this session");
    }
  });

  test("a new file appears in the new project; the old file is left byte for byte", () => {
    const s = store("ok");
    const before = readFileSync(s.source);
    const stamp = statSync(s.source).mtimeMs;
    expect(copy(s)).toBe("copied");
    expect(readFileSync(s.source).equals(before)).toBe(true);
    expect(statSync(s.source).mtimeMs).toBe(stamp);
    expect(readFileSync(s.target, "utf8")).toBe(retargetQwenSession(sessionText(s.from), ID, s.to));
    expect(statSync(s.target).mode & 0o777).toBe(0o600);
    // No temporary file stays behind.
    expect(readdirSync(join(s.target, ".."))).toEqual([`${ID}.jsonl`]);
    // The same copy again (a move interrupted before its record) is accepted.
    expect(copy(s)).toBe("present");
  });

  // Review 21: this file is an older copy (a move back to a directory the
  // session was in before). It was refused; it is now renamed beside itself.
  test("a different file under the id in the new project is set aside unchanged, never overwritten", () => {
    const s = store("stale");
    mkdirSync(qwenChatsDir(s.runtimeDir, s.to), { recursive: true });
    writeFileSync(s.target, record(s.to));
    expect(copy(s)).toBe("copied");
    expect(readFileSync(s.target, "utf8")).toBe(retargetQwenSession(sessionText(s.from), ID, s.to));
    const aside = readdirSync(join(s.target, "..")).filter((name) => name !== `${ID}.jsonl`);
    expect(aside).toHaveLength(1);
    expect(aside[0]!.startsWith(`${ID}.jsonl.codemux-stale-`)).toBe(true);
    expect(readFileSync(join(s.target, "..", aside[0]!), "utf8")).toBe(record(s.to));
  });

  test("no file in the old project is absent; a link in place of the file or of the new project is refused", () => {
    const s = store("guards");
    expect(copyQwenSession({ sourceRuntimeDir: s.runtimeDir, runtimeDir: s.runtimeDir, sessionId: ID, from: join(s.dir, "nowhere"), to: s.to })).toBe("absent");
    expect(() => copyQwenSession({ sourceRuntimeDir: s.runtimeDir, runtimeDir: s.runtimeDir, sessionId: "../x", from: s.from, to: s.to })).toThrow("not a Qwen session id");
    // The new project's directory is a link to somewhere else.
    const outside = join(s.dir, "outside");
    mkdirSync(join(outside, "chats"), { recursive: true });
    symlinkSync(outside, join(s.runtimeDir, "projects", s.to.replace(/[^a-zA-Z0-9]/g, "-")));
    expect(() => copy(s)).toThrow("not a plain directory");
    expect(readdirSync(join(outside, "chats"))).toEqual([]);
    // The session file itself is a link.
    const linked = store("linked");
    rmSync(linked.source);
    writeFileSync(join(linked.dir, "elsewhere.jsonl"), sessionText(linked.from));
    symlinkSync(join(linked.dir, "elsewhere.jsonl"), linked.source);
    expect(() => copy(linked)).toThrow();
  });

  test("the runtime directories: a caller-owned home's own, else the strict session home and the operator's", () => {
    expect(qwenRuntimeDirs({ sessionId: ID, harnessHome: "/h/.qwen", callerHome: "/c" }).map((dir) => dir("/w"))).toEqual(["/c/.qwen/runtime"]);
    expect(qwenRuntimeDirs({ sessionId: ID, harnessHome: "/h/.qwen", environment: {} }).map((dir) => dir("/w")))
      .toEqual([`/h/.qwen/.codemux-hermetic/strict-sessions/${ID}`, "/h/.qwen"]);
    // A relative QWEN_RUNTIME_DIR is read against the working directory.
    expect(qwenRuntimeDirs({ sessionId: ID, harnessHome: "/h/.qwen", environment: { QWEN_RUNTIME_DIR: "rt" } })[1]!("/w")).toBe("/w/rt");
    expect(qwenRuntimeDirs({ sessionId: ID, harnessHome: "/h/.qwen", environment: { QWEN_RUNTIME_DIR: "/abs" } })[1]!("/w")).toBe("/abs");
  });
});

describe("the move in the turn engine", () => {
  const TURN = JSON.stringify([{ type: "result", subtype: "success", is_error: false, session_id: ID, result: "moved", usage: { input_tokens: 1, output_tokens: 1 } }]);

  function movedSession(name: string, from?: string) {
    const s = store(name);
    const registryPath = join(s.dir, "reg", "live-sessions.json");
    seedRegistry(registryPath, [craftEntry({ id: ID, agent: "qwen", cwd: s.to, harness_home: s.runtimeDir, owner_pid: process.pid })]);
    seedNativeIds(registryPath, { [ID]: { cwd: from ?? s.from } });
    Object.assign(NATIVE_SESSION, { id: null, movePending: true, cwd: from ?? s.from });
    const launches: string[][] = [];
    let session!: EngineSession;
    const spawnTurn: TurnAgentDriverOptions["spawnTurn"] = async (buildArgv) => {
      launches.push(buildArgv({}));
      const proc = fakeTurnProcess();
      queueMicrotask(() => { session.line(TURN); proc.exit(0); });
      return proc;
    };
    session = engineSession({ options: { profile: QWEN_DRIVER_PROFILE, resumeSessionId: ID, mintedSessionId: null, cwd: s.to, registryPath, harnessHome: s.runtimeDir, spawnTurn } });
    return { ...s, session, launches, registryPath };
  }

  test("the first turn writes the copy, records the new directory without a native id, and resumes the same id", async () => {
    const saved = process.env.QWEN_RUNTIME_DIR;
    delete process.env.QWEN_RUNTIME_DIR;
    try {
      const rig = movedSession("engine");
      rig.session.user("where are you");
      const turn = await rig.session.wait("turn_completed");
      expect(turn.finish).toBe("end");
      expect(turn.session_id).toBe(ID);
      // No harness command made the copy: the one launch is the turn.
      expect(rig.launches).toHaveLength(1);
      expect(rig.launches[0]![rig.launches[0]!.indexOf("--resume") + 1]).toBe(ID);
      expect(JSON.parse(readFileSync(rig.target, "utf8").split("\n")[0]!).cwd).toBe(rig.to);
      expect(readFileSync(rig.source, "utf8")).toBe(sessionText(rig.from));
      expect(nativeIds(rig.registryPath)).toEqual({ [ID]: { cwd: rig.to } });
      rig.session.shutdown();
      expect(await rig.session.code()).toBe(0);
    } finally {
      if (saved !== undefined) process.env.QWEN_RUNTIME_DIR = saved;
    }
  });

  test("a session with no file in the old project ends the session before any turn and keeps the move pending", async () => {
    const rig = movedSession("missing", join(root, "never-there"));
    rig.session.user("where are you");
    expect(await rig.session.code()).toBe(1);
    const error = rig.session.events.find((event) => event.type === "error")!;
    expect(error.message).toContain("could not move the qwen session");
    expect(error.message).toContain("no Qwen session file");
    expect(rig.launches).toHaveLength(0);
    expect(nativeIds(rig.registryPath)).toEqual({ [ID]: { cwd: join(root, "never-there") } });
  });
});

describe("the record of a move", () => {
  test("the claim marks the move pending and names the directory the session is in", () => {
    expect(COPY_MOVE_AGENTS.has("qwen")).toBe(true);
    const path = join(mkdtempSync(join(root, "claim-")), "reg", "live-sessions.json");
    seedRegistry(path, [craftEntry({ id: "s-1", agent: "qwen", cwd: "/old", harness_home: "/h" })]);
    const claimed = claimForResume(path, "s-1", probe({ agent: "qwen", harnessHome: "/h", cwd: "/new", rebindCwd: true }));
    if (claimed.outcome !== "ok") throw new Error(`the claim was ${claimed.outcome}`);
    expect(claimed.native).toEqual({ id: null, movePending: true, cwd: "/old" });
    expect(nativeIds(path)).toEqual({ "s-1": { cwd: "/old" } });
  });
});
