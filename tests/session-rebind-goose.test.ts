/** `session --resume <id> --rebind-cwd` on Goose. `goose run --resume`
 * keeps the directory a session was created in, so the move is a copy the
 * harness makes: `goose session export`, the new directory named in
 * codemux's copy of that document, `goose session import`, which creates a
 * session under a new Goose id. The codemux session id stays; the
 * native-session file beside the registry maps it to the new native id
 * (src/session/turn-driver-move.ts, src/session/registry/native-ids.ts).
 * Seen live on 2026-12-11 on Linux, Goose 1.50.1: after the move, pwd
 * reported the new directory, a word from the first turn was recalled, and
 * a later resume there, without the flag, did both again. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { GOOSE_DRIVER_PROFILE, gooseMoveParent } from "../src/session/goose-driver.js";
import { buildGooseExportCommand, buildGooseImportCommand, gooseImportedSessionId, retargetGooseExport } from "../src/session/goose-session.js";
import { COPY_MOVE_AGENTS, NATIVE_SESSION } from "../src/session/rebind-state.js";
import { claimForResume, readRegistry, recordSessionStart } from "../src/session/registry.js";
import type { TurnAgentDriverOptions } from "../src/session/turn-driver-types.js";
import { craftEntry, nativeIds, newRecord, probe, seedNativeIds, seedRegistry } from "./helpers/session-registry.js";
import { reader220Accepts } from "./helpers/registry-reader-2-2-0.js";
import { engineSession, fakeTurnProcess, type EngineSession } from "./helpers/session-turn-engine.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/goose-rebind-")));
// Goose's data directory for these sessions: where the move's document goes.
const dataHome = join(root, "data-home");
const savedDataHome = process.env.XDG_DATA_HOME;
process.env.XDG_DATA_HOME = dataHome;
const gooseData = join(dataHome, "goose");
afterAll(() => {
  if (savedDataHome === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = savedDataHome;
  rmSync(root, { recursive: true, force: true });
});
afterEach(() => Object.assign(NATIVE_SESSION, { id: null, movePending: false }));

const ID = "goose-3e2a3c12-073a-4ea0-a156-1380981ade97--20261211_9";
const EXPORT = JSON.stringify({ id: "20261211_9", working_dir: "/old/place", name: "a session", conversation: [{ role: "user" }] }, null, 2);
const TURN = (id: string) => `warming up\n${JSON.stringify({ content: "moved", session_id: id, usage: { inputTokens: 1, outputTokens: 1 } })}`;

/** A resumed Goose session over fake processes: each spawn records its
 * argv and answers from `answers` (stdout, exit code). */
function movedSession(dir: string, answers: (argv: string[]) => { stdout: string; code: number }) {
  const cwd = join(dir, "new");
  mkdirSync(cwd, { recursive: true });
  const registryPath = join(dir, "reg", "live-sessions.json");
  // The state a rebind claim leaves: the record names the new directory,
  // the native-session file the one Goose still has the session in.
  seedRegistry(registryPath, [craftEntry({ id: ID, agent: "goose", cwd, harness_home: "/h", owner_pid: process.pid })]);
  seedNativeIds(registryPath, { [ID]: { cwd: "/old/place" } });
  const launches: string[][] = [];
  const documents: string[] = [];
  const modes: string[] = [];
  let session!: EngineSession;
  const spawnTurn: TurnAgentDriverOptions["spawnTurn"] = async (buildArgv) => {
    const argv = buildArgv({});
    launches.push(argv);
    if (argv.includes("import")) {
      documents.push(readFileSync(argv.at(-1)!, "utf8"));
      modes.push(`${(statSync(join(argv.at(-1)!, "..")).mode & 0o777).toString(8)} ${(statSync(argv.at(-1)!).mode & 0o777).toString(8)}`);
    }
    const proc = fakeTurnProcess();
    const answer = answers(argv);
    queueMicrotask(() => {
      for (const line of answer.stdout.split("\n")) session.line(line);
      proc.exit(answer.code);
    });
    return proc;
  };
  session = engineSession({ options: { profile: GOOSE_DRIVER_PROFILE, resumeSessionId: ID, mintedSessionId: null, cwd, registryPath, harnessHome: "/h", spawnTurn } });
  return { session, launches, documents, modes, cwd, registryPath };
}
const sessions = (path: string) => {
  const read = readRegistry(path);
  if (read.outcome !== "ok") throw new Error(`the registry did not read (${read.outcome})`);
  return read.file.sessions;
};
const record = (path: string) => sessions(path).find((entry) => entry.id === ID)!;

describe("the Goose commands of a move", () => {
  test("export prints the session as JSON; import takes a file; both run under the private home's assignments", () => {
    expect(buildGooseExportCommand("20261211_9")).toEqual(["goose", "session", "export", "--session-id", "20261211_9", "--format", "json"]);
    expect(buildGooseImportCommand("/w/doc.json")).toEqual(["goose", "session", "import", "/w/doc.json"]);
    expect(buildGooseImportCommand("/w/doc.json", ["A=1"]).slice(0, 3)).toEqual(["env", "A=1", "goose"]);
  });

  test("only the working directory changes in the exported document", () => {
    const moved = JSON.parse(retargetGooseExport(EXPORT, "/new/place")) as Record<string, unknown>;
    expect(moved).toEqual({ ...(JSON.parse(EXPORT) as Record<string, unknown>), working_dir: "/new/place" });
    // Text ahead of the document (a warning line) is skipped.
    expect(JSON.parse(retargetGooseExport(`Warning: x\n${EXPORT}`, "/n")).working_dir).toBe("/n");
    for (const bad of ["", "not json", "[]", JSON.stringify({ id: "x" })]) {
      expect(() => retargetGooseExport(bad, "/n")).toThrow("not a session document");
    }
  });

  test("the imported id is the word after the import's own header", () => {
    expect(gooseImportedSessionId("Detected format: goose\nSession imported:\n20261211_10 - a session")).toBe("20261211_10");
    // No header, a name that looks like an id, or an id of another shape: nothing.
    expect(gooseImportedSessionId("20261211_10 - a session")).toBeNull();
    expect(gooseImportedSessionId("Session imported:\n../x - a session")).toBeNull();
    expect(gooseImportedSessionId("Session imported:")).toBeNull();
  });
});

describe("the move in the turn engine", () => {
  test("the first turn exports, imports in the new directory, records the new native id, and runs on it", async () => {
    Object.assign(NATIVE_SESSION, { id: null, movePending: true });
    const rig = movedSession(mkdtempSync(join(root, "ok-")), (argv) =>
      argv.includes("export") ? { stdout: EXPORT, code: 0 }
        : argv.includes("import") ? { stdout: "Detected format: goose\nSession imported:\n20261211_10 - a session", code: 0 }
          : { stdout: TURN("20261211_10"), code: 0 });
    rig.session.user("where are you");
    const turn = await rig.session.wait("turn_completed");
    expect(turn.finish).toBe("end");
    // The caller's id never changes.
    expect(turn.session_id).toBe(ID);
    expect(rig.launches.map((argv) => argv.slice(0, 3).join(" "))).toEqual(["goose session export", "goose session import", "goose run --resume"]);
    expect(rig.launches[0]).toContain("20261211_9");
    expect(rig.launches[2]![rig.launches[2]!.indexOf("--session-id") + 1]).toBe("20261211_10");
    // The import read codemux's copy, which names the new directory.
    expect(JSON.parse(rig.documents[0]!).working_dir).toBe(rig.cwd);
    // Review 9 S3: the copy holds the conversation, so it is never in the
    // working directory. It is a 0600 file in a 0700 directory codemux made
    // inside Goose's data directory, and both are gone after the import.
    const document = rig.launches[1]!.at(-1)!;
    expect(document.startsWith(`${gooseData}/codemux-session-move-`)).toBe(true);
    expect(document.endsWith("/session.json")).toBe(true);
    expect(rig.modes).toEqual(["700 600"]);
    expect(readdirSync(gooseData)).toEqual([]);
    expect(readdirSync(rig.cwd)).toEqual([]);
    expect(nativeIds(rig.registryPath)).toEqual({ [ID]: { native_id: "20261211_10", cwd: rig.cwd } });
    // The registry file is still one codemux 2.2.0 reads.
    expect(Object.keys(record(rig.registryPath))).not.toContain("native_id");
    expect(reader220Accepts(JSON.parse(readFileSync(rig.registryPath, "utf8")))).toBe(true);
    // The next turn of the same process does not move again.
    rig.session.user("again");
    await rig.session.until(() => rig.launches.length === 4);
    expect(rig.launches[3]![rig.launches[3]!.indexOf("--session-id") + 1]).toBe("20261211_10");
    rig.session.shutdown();
    expect(await rig.session.code()).toBe(0);
  });

  test("a later resume addresses the harness by the recorded native id and moves nothing", async () => {
    Object.assign(NATIVE_SESSION, { id: "20261211_10", movePending: false });
    const rig = movedSession(mkdtempSync(join(root, "later-")), () => ({ stdout: TURN("20261211_10"), code: 0 }));
    rig.session.user("still there");
    expect((await rig.session.wait("turn_completed")).finish).toBe("end");
    expect(rig.launches).toHaveLength(1);
    expect(rig.launches[0]![rig.launches[0]!.indexOf("--session-id") + 1]).toBe("20261211_10");
    rig.session.shutdown();
    expect(await rig.session.code()).toBe(0);
  });

  test("a failed import ends the session, leaves no copy behind, and keeps the move pending", async () => {
    Object.assign(NATIVE_SESSION, { id: null, movePending: true });
    const rig = movedSession(mkdtempSync(join(root, "fail-")), (argv) =>
      argv.includes("export") ? { stdout: EXPORT, code: 0 } : { stdout: "", code: 1 });
    rig.session.user("where are you");
    expect(await rig.session.code()).toBe(1);
    const error = rig.session.events.find((event) => event.type === "error")!;
    expect(error.message).toContain("could not move the goose session");
    expect(error.message).toContain("session import exited with code 1");
    expect(rig.launches).toHaveLength(2);
    expect(readdirSync(rig.cwd)).toEqual([]);
    expect(readdirSync(gooseData)).toEqual([]);
    expect(nativeIds(rig.registryPath)).toEqual({ [ID]: { cwd: "/old/place" } });
  });

  test("an export that is not a session document, or an import that names no id, fails the move", async () => {
    for (const [name, exported, imported] of [["doc", "nothing here", "Session imported:\n20261211_10 - x"], ["id", EXPORT, "ok"]] as const) {
      Object.assign(NATIVE_SESSION, { id: null, movePending: true });
      const rig = movedSession(mkdtempSync(join(root, `${name}-`)), (argv) => ({ stdout: argv.includes("export") ? exported : imported, code: 0 }));
      rig.session.user("where are you");
      expect(await rig.session.code()).toBe(1);
      expect(rig.launches.some((argv) => argv.includes("run"))).toBe(false);
      expect(existsSync(rig.cwd) && readdirSync(rig.cwd).length).toBe(0);
    }
  });

  test("the move's document goes into the session's own home when it has one, else Goose's data directory", () => {
    expect(gooseMoveParent({ hermeticHome: "/private/home", callerHome: undefined }, {})).toBe("/private/home");
    expect(gooseMoveParent({ hermeticHome: null, callerHome: "/caller/home" }, {})).toBe("/caller/home");
    expect(gooseMoveParent({ hermeticHome: null }, { XDG_DATA_HOME: "/x/data", HOME: "/u" })).toBe("/x/data/goose");
    expect(gooseMoveParent({ hermeticHome: null }, { HOME: "/u" })).toBe("/u/.local/share/goose");
  });
});

describe("the record of a move", () => {
  test("the claim that records the new directory marks the move pending, for the harnesses that move in a later step only", () => {
    expect(COPY_MOVE_AGENTS.has("goose")).toBe(true);
    expect(COPY_MOVE_AGENTS.has("pi")).toBe(false);
    // Droid finds a session from any directory: its move is done at the claim.
    for (const agent of ["goose", "droid"] as const) {
      const path = join(mkdtempSync(join(root, "claim-")), "reg", "live-sessions.json");
      seedRegistry(path, [craftEntry({ id: "s-1", agent, cwd: "/old", harness_home: "/h" })]);
      const claimed = claimForResume(path, "s-1", probe({ agent, harnessHome: "/h", cwd: "/new", rebindCwd: true }));
      if (claimed.outcome !== "ok") throw new Error(`the claim was ${claimed.outcome}`);
      expect(sessions(path)[0]!.cwd).toBe("/new");
      expect(claimed.native).toEqual(agent === "goose" ? { id: null, movePending: true, cwd: "/old" } : { id: null, movePending: false });
      expect(nativeIds(path)).toEqual(agent === "goose" ? { "s-1": { cwd: "/old" } } : null);
    }
  });

  test("the start record of the resuming process keeps the native id; a new session under the id does not", () => {
    const path = join(mkdtempSync(join(root, "start-")), "reg", "live-sessions.json");
    seedRegistry(path, [craftEntry({ id: "s-1", agent: "goose", harness_home: "/h", owner_pid: process.pid })]);
    seedNativeIds(path, { "s-1": { native_id: "20261211_10", cwd: "/old" } });
    expect(recordSessionStart(path, newRecord({ id: "s-1", agent: "goose", harness_home: "/h" })).ok).toBe(true);
    expect(nativeIds(path)).toEqual({ "s-1": { native_id: "20261211_10", cwd: "/old" } });
    seedRegistry(path, [craftEntry({ id: "s-1", agent: "goose", harness_home: "/h", ended: "2026-12-11T10:00:00.000Z" })]);
    expect(recordSessionStart(path, newRecord({ id: "s-1", agent: "goose", harness_home: "/h" })).ok).toBe(true);
    expect(nativeIds(path)).toEqual({});
  });

  test("a native id that is not a safe path component refuses the resume", () => {
    const path = join(mkdtempSync(join(root, "bad-")), "reg", "live-sessions.json");
    seedRegistry(path, [craftEntry({ id: "s-1", agent: "goose", harness_home: "/h" })]);
    seedNativeIds(path, { "s-1": { native_id: "../x", cwd: "/old" } });
    const claimed = claimForResume(path, "s-1", probe({ agent: "goose", harnessHome: "/h" }));
    expect(claimed.outcome).toBe("untrusted");
    expect(readRegistry(path).outcome).toBe("ok");
  });
});
