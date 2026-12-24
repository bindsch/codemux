/** Review 9 S1: a Pi `--rebind-cwd` move is pending until a turn has
 * forked the session file into the new directory. The resume claim wrote
 * the new directory to the registry record and kept the old one nowhere,
 * so a first turn that failed before the fork, or a session that ended
 * before any turn, left the next resume with no source: Pi then started an
 * empty session under the same id. The claim now keeps the old directory
 * in the native-session file, and the driver replaces it once the new
 * directory holds the session (src/session/turn-driver-move.ts). */
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { piNativeSessionDir } from "../src/pi-launch.js";
import { PI_DRIVER_PROFILE } from "../src/session/pi-driver.js";
import { piRebindForkSource } from "../src/session/pi-rebind.js";
import { CWD_REBIND, NATIVE_ID_AGENTS, NATIVE_SESSION, PENDING_MOVE_AGENTS } from "../src/session/rebind-state.js";
import { claimForResume, readRegistry } from "../src/session/registry.js";
import type { TurnAgentDriverOptions } from "../src/session/turn-driver-types.js";
import { craftEntry, nativeIds, probe, seedNativeIds, seedRegistry } from "./helpers/session-registry.js";
import { reader220Accepts } from "./helpers/registry-reader-2-2-0.js";
import { engineSession, fakeTurnProcess, type EngineSession } from "./helpers/session-turn-engine.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/pi-pending-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => {
  Object.assign(CWD_REBIND, { from: null, to: null });
  Object.assign(NATIVE_SESSION, { id: null, movePending: false, cwd: null });
});

const ID = "1b91a970-7a85-421e-b9d0-09b06665b637";
const sessionFile = (agentDir: string, cwd: string, stamp = "2026-12-11T10-00-00-000Z"): string => {
  const directory = piNativeSessionDir(agentDir, cwd);
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `${stamp}_${ID}.jsonl`);
  writeFileSync(path, `${JSON.stringify({ type: "session", version: 3, id: ID, cwd })}\n{"type":"message"}\n`);
  return path;
};
const WIRE = [
  JSON.stringify({ type: "session", version: 3, id: ID, timestamp: "2026-12-11T10:00:00.000Z", cwd: "/repo" }),
  JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "moved" }], stopReason: "stop",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, model: "m" } }),
].join("\n");

/** One resumed Pi session over fake processes, in the state a rebind claim
 * leaves. `turn` plays Pi: it may fork (write the new directory's session
 * file) and answers with stdout and an exit code. */
function resumed(dir: string, turn: (argv: string[]) => { stdout: string; code: number }) {
  const agentDir = join(dir, "agent"), from = join(dir, "old"), to = join(dir, "new");
  mkdirSync(to, { recursive: true });
  const registryPath = join(dir, "reg", "live-sessions.json");
  const launches: string[][] = [];
  let session!: EngineSession;
  const spawnTurn: TurnAgentDriverOptions["spawnTurn"] = async (buildArgv) => {
    const argv = buildArgv({ nativeAgentDir: agentDir });
    launches.push(argv);
    const proc = fakeTurnProcess();
    const answer = turn(argv);
    queueMicrotask(() => {
      for (const line of answer.stdout.split("\n")) session.line(line);
      proc.exit(answer.code);
    });
    return proc;
  };
  const start = () => {
    seedRegistry(registryPath, [craftEntry({ id: ID, agent: "pi", cwd: to, harness_home: "/h", owner_pid: process.pid })]);
    session = engineSession({ options: { profile: PI_DRIVER_PROFILE, resumeSessionId: ID, mintedSessionId: null, cwd: to, registryPath, harnessHome: "/h", spawnTurn } });
    return session;
  };
  return { start, launches, agentDir, from, to, registryPath };
}

test("the claim of a Pi move keeps the old directory in the native-session file until the fork is recorded", () => {
  expect(PENDING_MOVE_AGENTS.has("pi")).toBe(true);
  expect(NATIVE_ID_AGENTS.has("pi")).toBe(true);
  const path = join(mkdtempSync(join(root, "claim-")), "reg", "live-sessions.json");
  seedRegistry(path, [craftEntry({ id: ID, agent: "pi", cwd: "/old", harness_home: "/h" })]);
  const moving = claimForResume(path, ID, probe({ agent: "pi", harnessHome: "/h", cwd: "/new", rebindCwd: true }));
  if (moving.outcome !== "ok") throw new Error(`the claim was ${moving.outcome}`);
  expect(moving.native).toEqual({ id: null, movePending: true, cwd: "/old" });
  expect(nativeIds(path)).toEqual({ [ID]: { cwd: "/old" } });
  // The registry record keeps the shape codemux 2.2.0 reads.
  expect(reader220Accepts(JSON.parse(readFileSync(path, "utf8")))).toBe(true);
  // The session ended before a turn forked. The next resume, in the new
  // directory and without the flag, still knows where the session file is.
  const read = readRegistry(path);
  if (read.outcome !== "ok") throw new Error("the registry did not read");
  seedRegistry(path, [{ ...read.file.sessions[0]!, owner_pid: 999_999, owner_start: null, ended: "2026-12-11T10:00:00.000Z" }]);
  const later = claimForResume(path, ID, probe({ agent: "pi", harnessHome: "/h", cwd: "/new" }));
  if (later.outcome !== "ok") throw new Error(`the later claim was ${later.outcome}`);
  expect(later.native).toEqual({ id: null, movePending: true, cwd: "/old" });
  // A second move before any fork keeps the directory that holds the file.
  seedRegistry(path, [{ ...read.file.sessions[0]!, owner_pid: 999_999, owner_start: null, ended: "2026-12-11T10:00:00.000Z" }]);
  const again = claimForResume(path, ID, probe({ agent: "pi", harnessHome: "/h", cwd: "/third", rebindCwd: true }));
  if (again.outcome !== "ok") throw new Error(`the second move was ${again.outcome}`);
  expect(again.native).toEqual({ id: null, movePending: true, cwd: "/old" });
  expect(nativeIds(path)).toEqual({ [ID]: { cwd: "/old" } });
  // Once the driver recorded the fork, nothing is pending.
  seedRegistry(path, [{ ...read.file.sessions[0]!, cwd: "/third", owner_pid: 999_999, owner_start: null, ended: "2026-12-11T10:00:00.000Z" }]);
  seedNativeIds(path, { [ID]: { cwd: "/third" } });
  const settled = claimForResume(path, ID, probe({ agent: "pi", harnessHome: "/h", cwd: "/third" }));
  if (settled.outcome !== "ok") throw new Error(`the settled claim was ${settled.outcome}`);
  expect(settled.native).toEqual({ id: null, movePending: false });
});

test("a first turn that fails before the fork leaves the move pending, and the next resume forks from the old directory", async () => {
  const rig = resumed(mkdtempSync(join(root, "retry-")), (argv) => {
    if (rig.launches.length === 1) return { stdout: "Error: provider unreachable", code: 1 };
    // Pi forks only when asked to.
    if (argv.includes("--fork")) sessionFile(rig.agentDir, rig.to, "2026-12-11T11-00-00-000Z");
    return { stdout: WIRE, code: 0 };
  });
  const source = sessionFile(rig.agentDir, rig.from);
  seedNativeIds(rig.registryPath, { [ID]: { cwd: rig.from } });
  // The resume that typed --rebind-cwd.
  Object.assign(CWD_REBIND, { from: rig.from, to: rig.to });
  Object.assign(NATIVE_SESSION, { id: null, movePending: true, cwd: rig.from });
  const first = rig.start();
  first.user("where are you");
  await first.until((event) => event.type === "turn_completed" || event.type === "session_ended");
  first.shutdown();
  await first.code();
  expect(rig.launches[0]![rig.launches[0]!.indexOf("--fork") + 1]).toBe(source);
  expect(nativeIds(rig.registryPath)).toEqual({ [ID]: { cwd: rig.from } });

  // The next resume, without the flag: the record already names the new
  // directory, so only the native-session file names the old one.
  Object.assign(CWD_REBIND, { from: null, to: null });
  Object.assign(NATIVE_SESSION, { id: null, movePending: true, cwd: rig.from });
  const second = rig.start();
  second.user("where are you");
  expect((await second.wait("turn_completed")).finish).toBe("end");
  expect(rig.launches[1]![rig.launches[1]!.indexOf("--fork") + 1]).toBe(source);
  // The fork landed: the move is recorded, with no native id of its own.
  expect(nativeIds(rig.registryPath)).toEqual({ [ID]: { cwd: rig.to } });
  expect(reader220Accepts(JSON.parse(readFileSync(rig.registryPath, "utf8")))).toBe(true);
  second.user("again");
  await second.until(() => rig.launches.length === 3);
  expect(rig.launches[2]).not.toContain("--fork");
  second.shutdown();
  expect(await second.code()).toBe(0);
});

test("the fork source is the newest directory that holds the session, and no source at all refuses the turn", () => {
  const dir = mkdtempSync(join(root, "sources-"));
  const agentDir = join(dir, "agent");
  const first = sessionFile(agentDir, join(dir, "a"));
  // A fork that landed in b unrecorded is newer than a's file.
  expect(piRebindForkSource(ID, [join(dir, "b"), join(dir, "a")], join(dir, "c"), agentDir)).toBe(first);
  const second = sessionFile(agentDir, join(dir, "b"), "2026-12-11T12-00-00-000Z");
  expect(piRebindForkSource(ID, [join(dir, "b"), join(dir, "a")], join(dir, "c"), agentDir)).toBe(second);
  expect(piRebindForkSource(ID, [null, undefined], join(dir, "c"), agentDir)).toBeNull();
  expect(() => piRebindForkSource(ID, [join(dir, "x"), null], join(dir, "c"), agentDir)).toThrow("refusing to start it empty");
});
