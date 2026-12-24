/** Review 21: `session --resume <id> --rebind-cwd` from A to B and back to
 * A. A still holds what the session left there, without the turns made in
 * B. Pi skipped its fork whenever the new directory held a file of the
 * session, so the move back resumed that older file. The record of the
 * move decides now, and an older copy in the new directory is set aside
 * under another name (Pi, Qwen) or left beside a copy under a new id
 * (Goose, Gemini, Kimi). One test per harness that moves a session. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { PARITY } from "../src/parity/index.js";
import { piNativeSessionDir } from "../src/pi-launch.js";
import { settleResumeClaim } from "../src/session/cli-resume.js";
import { GEMINI_COPY_MOVE, findGeminiSessionFile } from "../src/session/gemini-rebind.js";
import { GOOSE_DRIVER_PROFILE } from "../src/session/goose-driver.js";
import { copyKimiSession, findKimiSessionDir, kimiWorkspaceId } from "../src/session/kimi-rebind.js";
import { buildPiDriverTurnCommand, PI_DRIVER_PROFILE } from "../src/session/pi-driver.js";
import { PI_STALE_SUFFIX, piMoveLanded, piRebindPlan } from "../src/session/pi-rebind.js";
import { copyQwenSession, QWEN_STALE_SUFFIX, qwenChatsDir } from "../src/session/qwen-rebind.js";
import { CWD_REBIND, NATIVE_ID_AGENTS, NATIVE_SESSION, PENDING_MOVE_AGENTS } from "../src/session/rebind-state.js";
import { claimForResume, readRegistry } from "../src/session/registry.js";
import type { MoveRun } from "../src/session/turn-driver-move.js";
import type { TurnAgentDriverOptions, TurnCommandInput } from "../src/session/turn-driver-types.js";
import type { AgentId } from "../src/types.js";
import { craftEntry, nativeIds, probe, seedNativeIds, seedRegistry } from "./helpers/session-registry.js";
import { engineSession, fakeTurnProcess, type EngineSession } from "./helpers/session-turn-engine.js";

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/rebind-roundtrip-")));
const savedDataHome = process.env.XDG_DATA_HOME;
afterAll(() => {
  if (savedDataHome === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = savedDataHome;
  rmSync(root, { recursive: true, force: true });
});
const resetState = (): void => {
  Object.assign(CWD_REBIND, { from: null, to: null });
  Object.assign(NATIVE_SESSION, { id: null, movePending: false, cwd: null });
};
afterEach(resetState);

/** The registry's one session with its owner gone, as after the process ended. */
function endSession(path: string): void {
  const read = readRegistry(path);
  if (read.outcome !== "ok") throw new Error("the registry did not read");
  seedRegistry(path, read.file.sessions.map((entry) => ({ ...entry, owner_pid: 999_999, owner_start: null, ended: "2026-12-12T10:00:00.000Z" })));
}
const recordedCwd = (path: string): string => {
  const read = readRegistry(path);
  if (read.outcome !== "ok") throw new Error("the registry did not read");
  return read.file.sessions[0]!.cwd;
};

describe("the record of a move from A to B and back to A", () => {
  const movable = (Object.keys(PARITY) as AgentId[]).filter((agent) => PARITY[agent]["session.rebind-cwd"].state === "supported");
  test("every harness that moves a session is covered", () => {
    expect(movable.length).toBeGreaterThanOrEqual(14);
    for (const agent of PENDING_MOVE_AGENTS) expect(movable).toContain(agent as AgentId);
  });

  test.each(movable)("%s: the move back names B as the directory the session is in, never A", (agent) => {
    const path = join(mkdtempSync(join(root, `claim-${agent}-`)), "reg", "live-sessions.json");
    const claim = (cwd: string) => {
      const claimed = claimForResume(path, "s-1", probe({ agent, harnessHome: "/h", cwd, rebindCwd: true }));
      if (claimed.outcome !== "ok") throw new Error(`the claim was ${claimed.outcome}`);
      return claimed;
    };
    seedRegistry(path, [craftEntry({ id: "s-1", agent, cwd: "/a", harness_home: "/h" })]);
    const pending = PENDING_MOVE_AGENTS.has(agent);
    // Goose, Gemini and Kimi copy under a new id of the harness's own.
    const copyId = pending && agent !== "pi" && agent !== "qwen" ? "n-1" : null;
    const there = claim("/b");
    expect(there.entry.cwd).toBe("/a");
    expect(recordedCwd(path)).toBe("/b");
    if (pending) {
      expect(there.native).toEqual({ id: null, movePending: true, cwd: "/a" });
      // The driver made the move and recorded it.
      seedNativeIds(path, { "s-1": { cwd: "/b", ...(copyId === null ? {} : { native_id: copyId }) } });
    }
    endSession(path);
    const back = claim("/a");
    expect(back.entry.cwd).toBe("/b");
    expect(recordedCwd(path)).toBe("/a");
    if (pending) {
      // A holds an older copy. The move is pending and its source is B.
      expect(back.native).toEqual({ id: copyId, movePending: true, cwd: "/b" });
      expect(nativeIds(path)!["s-1"]!.cwd).toBe("/b");
    } else if (NATIVE_ID_AGENTS.has(agent)) {
      expect(back.native).toEqual({ id: null, movePending: false });
    } else {
      // The harness opens the one session from any directory: nothing is copied.
      expect(back.native).toBeUndefined();
      expect(nativeIds(path)).toBeNull();
    }
  });
});

describe("pi", () => {
  const ID = "1b91a970-7a85-421e-b9d0-09b06665b637";
  const WIRE = [
    JSON.stringify({ type: "session", version: 3, id: ID, timestamp: "2026-12-12T10:00:00.000Z", cwd: "/repo" }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, model: "m" } }),
  ].join("\n");
  const entry = (id: string): string => `${JSON.stringify({ type: "message", id, parentId: null })}\n`;
  const header = (cwd: string, parentSession?: string): string => `${JSON.stringify({ type: "session", version: 3, id: ID, cwd, ...(parentSession ? { parentSession } : {}) })}\n`;
  const live = (agentDir: string, cwd: string): string[] => {
    const directory = piNativeSessionDir(agentDir, cwd);
    try { return readdirSync(directory).filter((name) => name.endsWith(`_${ID}.jsonl`)).sort().map((name) => join(directory, name)); } catch { return []; }
  };
  const aside = (agentDir: string, cwd: string): string[] =>
    readdirSync(piNativeSessionDir(agentDir, cwd)).filter((name) => name.includes(PI_STALE_SUFFIX)).map((name) => join(piNativeSessionDir(agentDir, cwd), name));
  const entryIds = (path: string): string[] => readFileSync(path, "utf8").split("\n").filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { type: string; id: string }).filter((line) => line.type !== "session").map((line) => line.id);
  let stamp = 0;
  const write = (agentDir: string, cwd: string, text: string): string => {
    const directory = piNativeSessionDir(agentDir, cwd);
    mkdirSync(directory, { recursive: true });
    const path = join(directory, `2026-12-12T10-00-0${stamp++}-000Z_${ID}.jsonl`);
    writeFileSync(path, text);
    return path;
  };

  /** What pi 0.85.1 does with a turn command in `cwd`: `--fork` is refused
   * while the directory holds the id, else it copies the source's entries;
   * `--session-id` alone opens the directory's file or starts an empty
   * session. The turn then appends one entry named `turn`. */
  function fakePi(agentDir: string, cwd: string, argv: string[], turn: string): { stdout: string; code: number } {
    const fork = argv.includes("--fork") ? argv[argv.indexOf("--fork") + 1]! : null;
    let file = live(agentDir, cwd)[0];
    if (fork !== null) {
      if (file !== undefined) return { stdout: `Session already exists with id '${ID}'`, code: 1 };
      const entries = readFileSync(fork, "utf8").split("\n").filter((line) => line !== "" && (JSON.parse(line) as { type: string }).type !== "session");
      file = write(agentDir, cwd, header(cwd, fork) + entries.map((line) => `${line}\n`).join(""));
    }
    file ??= write(agentDir, cwd, header(cwd));
    appendFileSync(file, entry(turn));
    return { stdout: WIRE, code: 0 };
  }

  /** One resume of the session in `cwd` with `--rebind-cwd`, over the real
   * claim and the real driver; `turns` names the entry each turn appends. */
  async function resume(rig: { agentDir: string; registryPath: string }, cwd: string, turns: string[]): Promise<string[][]> {
    resetState();
    const claimed = claimForResume(rig.registryPath, ID, probe({ agent: "pi", harnessHome: "/h", cwd, rebindCwd: true }));
    settleResumeClaim(ID, rig.registryPath, claimed, cwd);
    const launches: string[][] = [];
    let session!: EngineSession;
    const spawnTurn: TurnAgentDriverOptions["spawnTurn"] = async (buildArgv) => {
      const argv = buildArgv({ nativeAgentDir: rig.agentDir });
      launches.push(argv);
      const proc = fakeTurnProcess();
      const answer = fakePi(rig.agentDir, cwd, argv, turns[launches.length - 1]!);
      queueMicrotask(() => {
        for (const line of answer.stdout.split("\n")) session.line(line);
        proc.exit(answer.code);
      });
      return proc;
    };
    session = engineSession({ options: { profile: PI_DRIVER_PROFILE, resumeSessionId: ID, mintedSessionId: null, cwd, registryPath: rig.registryPath, harnessHome: "/h", spawnTurn } });
    for (const [index] of turns.entries()) {
      session.user("go");
      await session.until(() => session.events.filter((event) => event.type === "turn_completed").length === index + 1);
    }
    session.shutdown();
    expect(await session.code()).toBe(0);
    // The record as the claim wrote it, with its owner gone.
    seedRegistry(rig.registryPath, [craftEntry({ id: ID, agent: "pi", cwd: recordedCwd(rig.registryPath), harness_home: "/h" })]);
    return launches;
  }

  test("A to B to A: the turn in A forks B's file, and A's older file is set aside unchanged", async () => {
    const dir = mkdtempSync(join(root, "pi-"));
    const rig = { agentDir: join(dir, "agent"), registryPath: join(dir, "reg", "live-sessions.json") };
    const a = join(dir, "a"), b = join(dir, "b");
    mkdirSync(a); mkdirSync(b);
    const first = write(rig.agentDir, a, header(a) + entry("a1"));
    const firstBytes = readFileSync(first);
    seedRegistry(rig.registryPath, [craftEntry({ id: ID, agent: "pi", cwd: a, harness_home: "/h" })]);

    const inB = await resume(rig, b, ["b1"]);
    expect(inB[0]![inB[0]!.indexOf("--fork") + 1]).toBe(first);
    const bFile = live(rig.agentDir, b)[0]!;
    expect(entryIds(bFile)).toEqual(["a1", "b1"]);
    expect(nativeIds(rig.registryPath)).toEqual({ [ID]: { cwd: b } });

    const inA = await resume(rig, a, ["a2", "a3"]);
    // Base: no --fork, and the turn continued A's first file without b1.
    expect(inA[0]![inA[0]!.indexOf("--fork") + 1]).toBe(bFile);
    expect(inA[0]!.indexOf("--fork")).toBeGreaterThan(-1);
    expect(inA[1]).not.toContain("--fork");
    const current = live(rig.agentDir, a);
    expect(current).toHaveLength(1);
    expect(current[0]).not.toBe(first);
    expect(entryIds(current[0]!)).toEqual(["a1", "b1", "a2", "a3"]);
    // The older copy is kept, byte for byte, under a name pi does not list.
    const kept = aside(rig.agentDir, a);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.startsWith(`${first}${PI_STALE_SUFFIX}`)).toBe(true);
    expect(readFileSync(kept[0]!).equals(firstBytes)).toBe(true);
    expect(nativeIds(rig.registryPath)).toEqual({ [ID]: { cwd: a } });

    // And once more to B: B's file from the first visit is the older copy now.
    const again = await resume(rig, b, ["b2"]);
    expect(again[0]![again[0]!.indexOf("--fork") + 1]).toBe(current[0]!);
    expect(entryIds(live(rig.agentDir, b)[0]!)).toEqual(["a1", "b1", "a2", "a3", "b2"]);
    expect(aside(rig.agentDir, b)).toHaveLength(1);
  });

  test("a file in the new directory is the moved session only when it holds every entry of the recorded one", () => {
    const dir = mkdtempSync(join(root, "pi-plan-"));
    const agentDir = join(dir, "agent"), a = join(dir, "a"), b = join(dir, "b");
    const source = write(agentDir, b, header(b) + entry("a1") + entry("b1"));
    // No file in A: fork, nothing to set aside.
    expect(piRebindPlan(ID, b, a, agentDir)).toEqual({ source, stale: [] });
    expect(piMoveLanded(ID, b, a, agentDir)).toBe(false);
    // An older copy in A: it is stale, and the fork is still due.
    const stale = write(agentDir, a, header(a) + entry("a1"));
    expect(piRebindPlan(ID, b, a, agentDir)).toEqual({ source, stale: [stale] });
    expect(piMoveLanded(ID, b, a, agentDir)).toBe(false);
    // A fork that landed, with a later turn: nothing is forked again.
    rmSync(stale);
    write(agentDir, a, header(a, source) + entry("a1") + entry("b1") + entry("a2"));
    expect(piRebindPlan(ID, b, a, agentDir)).toEqual({ source: null, stale: [] });
    expect(piMoveLanded(ID, b, a, agentDir)).toBe(true);
    // A diverged copy (entries of its own, not all of the source's) is stale too.
    const c = join(dir, "c");
    const diverged = write(agentDir, c, header(c) + entry("a1") + entry("c1"));
    expect(piRebindPlan(ID, b, c, agentDir)).toEqual({ source, stale: [diverged] });
    // No recorded directory holds the session: the new directory's file is the only copy.
    expect(piRebindPlan(ID, join(dir, "nowhere"), c, agentDir)).toEqual({ source: null, stale: [] });
  });

  test("the command names the fork from the move's state; only a driver's turn renames", () => {
    const dir = mkdtempSync(join(root, "pi-command-"));
    const agentDir = join(dir, "agent"), a = join(dir, "a"), b = join(dir, "b");
    const source = write(agentDir, b, header(b) + entry("a1") + entry("b1"));
    const stale = write(agentDir, a, header(a) + entry("a1"));
    const input = { text: "x", sessionId: ID, firstTurn: false, hermeticHome: null, autonomy: "low" as const, cwd: a, nativeAgentDir: agentDir };
    Object.assign(CWD_REBIND, { from: b, to: a });
    Object.assign(NATIVE_SESSION, { id: null, movePending: true, cwd: b });
    // A command built outside a session (a preview) names the fork and renames nothing.
    const preview = buildPiDriverTurnCommand(input);
    expect(preview[preview.indexOf("--fork") + 1]).toBe(source);
    expect(live(agentDir, a)).toEqual([stale]);
    // The driver recorded the move: no fork, whatever the directories hold.
    expect(buildPiDriverTurnCommand({ ...input, movePending: false })).not.toContain("--fork");
    expect(live(agentDir, a)).toEqual([stale]);
    // The driver's turn with the move pending sets the older copy aside.
    const turn = buildPiDriverTurnCommand({ ...input, movePending: true });
    expect(turn[turn.indexOf("--fork") + 1]).toBe(source);
    expect(live(agentDir, a)).toEqual([]);
    expect(aside(agentDir, a)).toHaveLength(1);
  });
});

describe("qwen", () => {
  const ID = "3e2a3c12-073a-4ea0-a156-1380981ade97";
  const record = (cwd: string, uuid: string) => JSON.stringify({ uuid, parentUuid: null, sessionId: ID, type: "user", cwd, version: "0.24.0" });

  test("A to B to A: A gets B's history, and A's older file is set aside unchanged", () => {
    const dir = mkdtempSync(join(root, "qwen-"));
    const runtimeDir = join(dir, "qwen"), a = join(dir, "a"), b = join(dir, "b");
    mkdirSync(a); mkdirSync(b);
    const file = (cwd: string) => join(qwenChatsDir(runtimeDir, cwd), `${ID}.jsonl`);
    mkdirSync(qwenChatsDir(runtimeDir, a), { recursive: true });
    const first = `${record(a, "a1")}\n`;
    writeFileSync(file(a), first);
    const copy = (from: string, to: string) => copyQwenSession({ sourceRuntimeDir: runtimeDir, runtimeDir, sessionId: ID, from, to });
    expect(copy(a, b)).toBe("copied");
    appendFileSync(file(b), `${record(b, "b1")}\n`);
    // Base: this move threw "already holds another copy of this session".
    expect(copy(b, a)).toBe("copied");
    const uuids = (path: string) => readFileSync(path, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as { uuid: string; cwd: string });
    expect(uuids(file(a)).map((line) => line.uuid)).toEqual(["a1", "b1"]);
    expect(uuids(file(a)).every((line) => line.cwd === a)).toBe(true);
    const names = readdirSync(qwenChatsDir(runtimeDir, a)).sort();
    expect(names).toHaveLength(2);
    expect(names[0]).toBe(`${ID}.jsonl`);
    expect(names[1]!.startsWith(`${ID}.jsonl${QWEN_STALE_SUFFIX}`)).toBe(true);
    // No name of the set-aside file is one Qwen lists as a session.
    expect(/^[0-9a-fA-F-]{32,36}\.jsonl$/.test(names[1]!)).toBe(false);
    expect(readFileSync(join(qwenChatsDir(runtimeDir, a), names[1]!), "utf8")).toBe(first);
    // The same move again (its record was lost) changes nothing.
    expect(copy(b, a)).toBe("present");
    expect(readdirSync(qwenChatsDir(runtimeDir, a))).toHaveLength(2);
    // B's file is read and never written.
    expect(uuids(file(b)).map((line) => line.uuid)).toEqual(["a1", "b1"]);
  });

  test("a new copy that cannot be written whole leaves the older file under its name", () => {
    const dir = mkdtempSync(join(root, "qwen-short-"));
    const runtimeDir = join(dir, "qwen"), a = join(dir, "a"), b = join(dir, "b");
    mkdirSync(a); mkdirSync(b);
    for (const [cwd, uuid] of [[a, "a1"], [b, "b1"]] as const) {
      mkdirSync(qwenChatsDir(runtimeDir, cwd), { recursive: true });
      writeFileSync(join(qwenChatsDir(runtimeDir, cwd), `${ID}.jsonl`), `${record(cwd, uuid)}\n`);
    }
    expect(() => copyQwenSession({ sourceRuntimeDir: runtimeDir, runtimeDir, sessionId: ID, from: b, to: a, write: () => 0 })).toThrow();
    expect(readdirSync(qwenChatsDir(runtimeDir, a))).toEqual([`${ID}.jsonl`]);
    expect(readFileSync(join(qwenChatsDir(runtimeDir, a), `${ID}.jsonl`), "utf8")).toBe(`${record(a, "a1")}\n`);
  });
});

describe("kimi", () => {
  const K0 = "session_11111111-2222-3333-4444-555555555555";
  const K1 = "session_aaaaaaaa-bbbb-cccc-dddd-000000000001";
  const K2 = "session_aaaaaaaa-bbbb-cccc-dddd-000000000002";

  test("A to B to A: the copy in A is made from B's session under a new id; A's first session is left as it was", () => {
    const dir = mkdtempSync(join(root, "kimi-"));
    const home = join(dir, "kimi-home"), a = join(dir, "a"), b = join(dir, "b");
    mkdirSync(a); mkdirSync(b);
    const source = join(home, "sessions", kimiWorkspaceId(a), K0);
    mkdirSync(join(source, "agents", "main"), { recursive: true });
    writeFileSync(join(source, "agents", "main", "wire.jsonl"), `${JSON.stringify({ type: "turn", name: "a1" })}\n`);
    writeFileSync(join(source, "state.json"), JSON.stringify({ id: K0, version: 2, cwd: a, agents: { main: { homedir: join(source, "agents", "main") } } }));
    const wire = (id: string): string[] => readFileSync(join(findKimiSessionDir(home, id), "agents", "main", "wire.jsonl"), "utf8")
      .split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as { type: string; name?: string }).filter((line) => line.type === "turn").map((line) => line.name!);
    const firstBytes = readFileSync(join(source, "agents", "main", "wire.jsonl"));
    expect(copyKimiSession({ brandHome: home, sessionId: K0, cwd: b, newId: K1 })).toBe(K1);
    appendFileSync(join(findKimiSessionDir(home, K1), "agents", "main", "wire.jsonl"), `${JSON.stringify({ type: "turn", name: "b1" })}\n`);
    // The move back copies the session the record names (K1, in B), never K0.
    expect(copyKimiSession({ brandHome: home, sessionId: K1, cwd: a, newId: K2 })).toBe(K2);
    expect(wire(K2)).toEqual(["a1", "b1"]);
    expect(readdirSync(join(realpathSync(home), "sessions", kimiWorkspaceId(realpathSync(a)))).sort()).toEqual([K0, K2].sort());
    const state = JSON.parse(readFileSync(join(findKimiSessionDir(home, K2), "state.json"), "utf8")) as { cwd: string; forkedFrom: string };
    expect(state).toMatchObject({ cwd: realpathSync(a), forkedFrom: K1 });
    expect(readFileSync(join(source, "agents", "main", "wire.jsonl")).equals(firstBytes)).toBe(true);
  });
});

describe("gemini", () => {
  const G0 = "a0000000-7f0c-408a-ab3f-a61a04acb2da", G1 = "b1111111-1111-4111-8111-222222222222", G2 = "c2222222-1111-4111-8111-333333333333";

  test("A to B to A: the import in A reads the file of B's session and gives a new id; A's first file is left as it was", async () => {
    const dir = mkdtempSync(join(root, "gemini-"));
    const brand = join(dir, ".gemini");
    const chats = (project: string) => join(brand, "tmp", project, "chats");
    mkdirSync(chats("a"), { recursive: true });
    const first = join(chats("a"), `session-2026-12-12T10-00-${G0.slice(0, 8)}.jsonl`);
    writeFileSync(first, `${JSON.stringify({ sessionId: G0, projectHash: "a" })}\n${JSON.stringify({ id: "a1", type: "user", content: "hi" })}\n`);
    const firstBytes = readFileSync(first);
    const imports: string[] = [];
    /** Gemini's import: the named file's messages behind an info record, in `project`, under `id`. */
    const run = (project: string, id: string): MoveRun => async (_step, argv) => {
      const command = argv({ text: "", sessionId: null, firstTurn: false, hermeticHome: null, autonomy: "low" } as TurnCommandInput);
      const file = command[command.indexOf("--session-file") + 1]!;
      imports.push(file);
      mkdirSync(chats(project), { recursive: true });
      const messages = readFileSync(file, "utf8").split("\n").filter((line) => line !== "").slice(1).filter((line) => (JSON.parse(line) as { type: string }).type !== "info");
      writeFileSync(join(chats(project), `session-2026-12-12T11-00-${id.slice(0, 8)}.jsonl`),
        [JSON.stringify({ sessionId: id, projectHash: project }), JSON.stringify({ id: "i", type: "info", content: `Imported session from ${file}` }), ...messages, ""].join("\n"));
      return "";
    };
    expect(await GEMINI_COPY_MOVE.copy(run("b", G1), { sessionId: G0, cwd: "/b", harnessHome: brand, from: "/a" })).toBe(G1);
    const inB = findGeminiSessionFile(brand, G1)!;
    appendFileSync(inB, `${JSON.stringify({ id: "b1", type: "user", content: "more" })}\n`);
    // The move back addresses the session the record names (G1, in B's project).
    expect(await GEMINI_COPY_MOVE.copy(run("a", G2), { sessionId: G1, cwd: "/a", harnessHome: brand, from: "/b" })).toBe(G2);
    expect(imports).toEqual([first, inB]);
    const ids = readFileSync(findGeminiSessionFile(brand, G2)!, "utf8").split("\n").filter((line) => line !== "").slice(2).map((line) => (JSON.parse(line) as { id: string }).id);
    expect(ids).toEqual(["a1", "b1"]);
    expect(readFileSync(first).equals(firstBytes)).toBe(true);
  });
});

describe("goose", () => {
  test("A to B to A: the export in A's move reads B's session and the import gives a new id; the first session is left as it was", async () => {
    const dir = mkdtempSync(join(root, "goose-"));
    process.env.XDG_DATA_HOME = join(dir, "data-home");
    const sessions = new Map<string, { working_dir: string; conversation: string[] }>([["20261212_1", { working_dir: "/a", conversation: ["a1"] }]]);
    const exported: string[] = [];
    /** Goose's export and import over an in-memory store. */
    const run: MoveRun = async (step, argv) => {
      const command = argv({ text: "", sessionId: null, firstTurn: false, hermeticHome: null, autonomy: "low" } as TurnCommandInput);
      if (step === "export") {
        const id = command[command.indexOf("--session-id") + 1]!;
        exported.push(id);
        return JSON.stringify({ id, name: "s", ...sessions.get(id)! });
      }
      const document = JSON.parse(readFileSync(command.at(-1)!, "utf8")) as { working_dir: string; conversation: string[] };
      const id = `20261212_${sessions.size + 1}`;
      sessions.set(id, { working_dir: document.working_dir, conversation: [...document.conversation] });
      return `Session imported:\n${id} - s`;
    };
    const copy = GOOSE_DRIVER_PROFILE.copyMove!.copy;
    expect(await copy(run, { sessionId: "20261212_1", cwd: "/b", harnessHome: "/h", from: "/a" })).toBe("20261212_2");
    sessions.get("20261212_2")!.conversation.push("b1");
    // The move back exports the session the record names (in B), never the first one.
    expect(await copy(run, { sessionId: "20261212_2", cwd: "/a", harnessHome: "/h", from: "/b" })).toBe("20261212_3");
    expect(exported).toEqual(["20261212_1", "20261212_2"]);
    expect(sessions.get("20261212_3")).toEqual({ working_dir: "/a", conversation: ["a1", "b1"] });
    expect(sessions.get("20261212_1")).toEqual({ working_dir: "/a", conversation: ["a1"] });
  });
});
