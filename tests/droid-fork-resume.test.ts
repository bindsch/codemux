/** Droid resumed turns without a Factory login, and the interrupt they
 * make possible. `droid exec -s <id>` fetches the session from Factory's
 * service and tolerates only a 404, so without a login no resumed turn
 * runs. `droid exec --fork <id>` copies the transcript on disk under a new
 * id and runs the turn in the copy. The codemux session id stays; the
 * native-session file beside the registry maps it to the newest copy
 * (src/session/droid-driver.ts, src/session/turn-driver-move.ts).
 * Seen live on 2026-12-11 on Linux, Droid 0.221.0, no Factory login: two
 * resumes recalled a word from turn 1, and a turn after an interrupted
 * turn did too. */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DROID_DRIVER_PROFILE } from "../src/session/droid-driver.js";
import {
  buildDroidSessionCommand, droidHasFactoryLogin, droidSessionCapabilities, droidStreamSessionId, parseDroidSessionTurn,
} from "../src/session/droid-session.js";
import { NATIVE_ID_AGENTS, NATIVE_SESSION } from "../src/session/rebind-state.js";
import { claimForResume } from "../src/session/registry.js";
import { SESSION_AGENTS } from "../src/session/cli-agents.js";
import type { TurnAgentDriverOptions } from "../src/session/turn-driver-types.js";
import { craftEntry, nativeIds, probe, seedNativeIds, seedRegistry } from "./helpers/session-registry.js";
import { reader220Accepts } from "./helpers/registry-reader-2-2-0.js";
import { engineSession, fakeTurnProcess, type EngineSession, type FakeTurnProcess } from "./helpers/session-turn-engine.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/droid-fork-")));
// The login check also reads the environment's key: these tests decide it by file.
const environmentKey = process.env.FACTORY_API_KEY;
beforeAll(() => { delete process.env.FACTORY_API_KEY; });
afterAll(() => {
  if (environmentKey !== undefined) process.env.FACTORY_API_KEY = environmentKey;
  rmSync(root, { recursive: true, force: true });
});
afterEach(() => Object.assign(NATIVE_SESSION, { id: null, movePending: false }));

const ID = "d5c6e19b-5574-490b-b02d-60631d8aaf70";
const COPY_1 = "36a76a89-3669-4432-8551-9b195670a9d2";
const COPY_2 = "a3459568-99d2-40c2-a2c5-12aac4ce1b61";
const init = (id: string) => JSON.stringify({ type: "system", subtype: "init", session_id: id, model: "m" });
const turn = (id: string, text = "word=true") => [
  init(id),
  JSON.stringify({ type: "message", role: "assistant", id: "a1", text }),
  JSON.stringify({ type: "completion", finalText: text, numTurns: 1, session_id: id, usage: { input_tokens: 1, output_tokens: 1 } }),
];

interface Rig { session: EngineSession; launches: string[][]; procs: FakeTurnProcess[]; registryPath: string; home: string }
const open: EngineSession[] = [];
afterEach(() => { for (const session of open.splice(0)) session.dispose(); });

function rig(options: { login?: boolean; resume?: boolean; callerOwned?: boolean } = {}): Rig {
  const dir = mkdtempSync(join(root, "rig-"));
  const registryPath = join(dir, "reg", "live-sessions.json");
  // The default home is the brand home; a caller-owned home holds it.
  const home = options.callerOwned === true ? join(dir, "caller") : join(dir, ".factory");
  const brand = options.callerOwned === true ? join(home, ".factory") : home;
  mkdirSync(brand, { recursive: true });
  if (options.login === true) writeFileSync(join(brand, "auth.json"), "{\"token\":\"x\"}");
  seedRegistry(registryPath, [craftEntry({ id: ID, agent: "droid", cwd: dir, harness_home: home, owner_pid: process.pid })]);
  const launches: string[][] = [];
  const procs: FakeTurnProcess[] = [];
  const spawnTurn: TurnAgentDriverOptions["spawnTurn"] = async (buildArgv) => {
    launches.push(buildArgv({}));
    const proc = fakeTurnProcess();
    proc.requestStop = () => proc.exit(143);
    procs.push(proc);
    return proc;
  };
  const session = engineSession({ options: {
    profile: { ...DROID_DRIVER_PROFILE, capabilities: droidSessionCapabilities() },
    resumeSessionId: options.resume === false ? null : ID, mintedSessionId: null, cwd: dir, registryPath, harnessHome: home, spawnTurn,
  } });
  open.push(session);
  return { session, launches, procs, registryPath, home };
}

async function runTurn(r: Rig, index: number, lines: string[]): Promise<Record<string, unknown>> {
  r.session.user(`turn ${index}`);
  await r.session.until(() => r.procs.length === index + 1);
  for (const line of lines) r.session.line(line);
  r.procs[index]!.exit(0);
  const done = (): Record<string, unknown>[] => r.session.events.filter((event) => event.type === "turn_completed");
  await r.session.until(() => done().length === index + 1);
  return done()[index]!;
}
const flagOf = (argv: string[]): [string, string] => {
  const at = argv.findIndex((part) => part === "-s" || part === "--fork");
  return [argv[at]!, argv[at + 1]!];
};

describe("the fork carrier's parts", () => {
  test("a fork command names the session on --fork and never on -s", () => {
    const argv = buildDroidSessionCommand({ resumeSessionId: ID, fork: true, resumeCwd: "/w" });
    expect(argv).toContain("--fork");
    expect(argv).not.toContain("-s");
    expect(argv.slice(argv.indexOf("--fork"))).toEqual(["--fork", ID, "--cwd", "/w"]);
    expect(buildDroidSessionCommand({ resumeSessionId: ID })).toContain("-s");
    expect(buildDroidSessionCommand({ fork: true })).not.toContain("--fork");
  });

  test("a login is the brand home's auth.json or FACTORY_API_KEY", () => {
    const home = mkdtempSync(join(root, "login-"));
    expect(droidHasFactoryLogin(home, {})).toBe(false);
    expect(droidHasFactoryLogin(home, { FACTORY_API_KEY: "  " })).toBe(false);
    expect(droidHasFactoryLogin(home, { FACTORY_API_KEY: "k" })).toBe(true);
    writeFileSync(join(home, "auth.json"), "");
    expect(droidHasFactoryLogin(home, {})).toBe(false);
    writeFileSync(join(home, "auth.json"), "{}");
    expect(droidHasFactoryLogin(home, {})).toBe(true);
  });

  test("a forked turn must answer under a new id; a plain resume under the same one", () => {
    const out = turn(COPY_1).join("\n");
    expect(parseDroidSessionTurn(out, { knownSessionId: ID, forked: true }).wrongSession).toBe(false);
    expect(parseDroidSessionTurn(turn(ID).join("\n"), { knownSessionId: ID, forked: true }).wrongSession).toBe(true);
    expect(parseDroidSessionTurn(out, { knownSessionId: ID }).wrongSession).toBe(true);
  });

  test("a stopped turn's stream names its session in the init event", () => {
    expect(droidStreamSessionId(init(COPY_1))).toBe(COPY_1);
    expect(droidStreamSessionId(turn(COPY_2).join("\n"))).toBe(COPY_2);
    expect(droidStreamSessionId(`noise\n${JSON.stringify({ type: "message", session_id: COPY_1 })}`)).toBeNull();
    expect(droidStreamSessionId(JSON.stringify({ type: "system", session_id: "" }))).toBeNull();
  });

  test("droid sessions declare interrupt, and droid reads the native-session file", () => {
    expect(droidSessionCapabilities().interrupt).toBe(true);
    expect(SESSION_AGENTS.droid!.interrupt).toBe(true);
    expect(NATIVE_ID_AGENTS.has("droid")).toBe(true);
  });
});

describe("resumed Droid turns without a Factory login", () => {
  test("each turn forks the newest copy, and the native-session file follows", async () => {
    const r = rig();
    expect((await runTurn(r, 0, turn(COPY_1))).finish).toBe("end");
    expect(flagOf(r.launches[0]!)).toEqual(["--fork", ID]);
    expect(nativeIds(r.registryPath)).toEqual({ [ID]: { native_id: COPY_1, cwd: expect.any(String) } });
    expect((await runTurn(r, 1, turn(COPY_2))).finish).toBe("end");
    expect(flagOf(r.launches[1]!)).toEqual(["--fork", COPY_1]);
    expect((nativeIds(r.registryPath) as Record<string, { native_id: string }>)[ID]!.native_id).toBe(COPY_2);
    // The codemux id never changes, and an older reader still accepts the registry.
    expect(r.session.events.every((event) => event.session_id === ID || event.session_id === "")).toBe(true);
    expect(r.session.events.filter((event) => event.type === "assistant_message").length).toBe(2);
    expect(reader220Accepts(JSON.parse(readFileSync(r.registryPath, "utf8")))).toBe(true);
  });

  test("a later resume starts from the recorded copy", () => {
    const dir = mkdtempSync(join(root, "claim-"));
    const path = join(dir, "reg", "live-sessions.json");
    seedRegistry(path, [craftEntry({ id: ID, agent: "droid", cwd: "/w", harness_home: "/h" })]);
    seedNativeIds(path, { [ID]: { native_id: COPY_2, cwd: "/w" } });
    const claimed = claimForResume(path, ID, probe({ agent: "droid", harnessHome: "/h", cwd: "/w" }));
    if (claimed.outcome !== "ok") throw new Error(`the claim was ${claimed.outcome}`);
    expect(claimed.native).toEqual({ id: COPY_2, movePending: false });
  });

  test("a resume in a new process forks the copy the claim named", async () => {
    Object.assign(NATIVE_SESSION, { id: COPY_1, movePending: false });
    const r = rig();
    await runTurn(r, 0, turn(COPY_2));
    expect(flagOf(r.launches[0]!)).toEqual(["--fork", COPY_1]);
  });

  test("a fork that answers under the source id fails the session", async () => {
    const r = rig();
    r.session.user();
    await r.session.until(() => r.procs.length === 1);
    for (const line of turn(ID)) r.session.line(line);
    r.procs[0]!.exit(0);
    const error = await r.session.wait("error");
    expect(String(error.message)).toContain("answered under session");
    expect(nativeIds(r.registryPath)).toBeNull();
  });

  test("an interrupted fork keeps its copy, and the next turn continues from it", async () => {
    const r = rig();
    r.session.user("slow");
    await r.session.until(() => r.procs.length === 1);
    r.session.line(init(COPY_1));
    r.session.send(JSON.stringify({ type: "interrupt" }));
    expect((await r.session.wait("turn_completed")).finish).toBe("interrupted");
    expect((nativeIds(r.registryPath) as Record<string, { native_id: string }>)[ID]!.native_id).toBe(COPY_1);
    expect((await runTurn(r, 1, turn(COPY_2))).finish).toBe("end");
    expect(flagOf(r.launches[1]!)).toEqual(["--fork", COPY_1]);
  });

  test("a fork interrupted before it named its copy leaves the session where it was", async () => {
    const r = rig();
    r.session.user("slow");
    await r.session.until(() => r.procs.length === 1);
    r.session.send(JSON.stringify({ type: "interrupt" }));
    expect((await r.session.wait("turn_completed")).finish).toBe("interrupted");
    expect(nativeIds(r.registryPath)).toBeNull();
    await runTurn(r, 1, turn(COPY_1));
    expect(flagOf(r.launches[1]!)).toEqual(["--fork", ID]);
  });
});

describe("Droid turns with a Factory login", () => {
  test("a resumed turn is exec -s under the same id, and nothing is recorded", async () => {
    const r = rig({ login: true });
    expect((await runTurn(r, 0, turn(ID))).finish).toBe("end");
    expect(flagOf(r.launches[0]!)).toEqual(["-s", ID]);
    expect(nativeIds(r.registryPath)).toBeNull();
  });

  test("a caller-owned home's login is read from its .factory directory", async () => {
    const r = rig({ login: true, callerOwned: true });
    await runTurn(r, 0, turn(ID));
    expect(flagOf(r.launches[0]!)).toEqual(["-s", ID]);
    const none = rig({ callerOwned: true });
    await runTurn(none, 0, turn(COPY_1));
    expect(flagOf(none.launches[0]!)).toEqual(["--fork", ID]);
  });

  test("the turn after an interrupted turn is exec -s", async () => {
    const r = rig({ login: true });
    r.session.user("slow");
    await r.session.until(() => r.procs.length === 1);
    r.session.line(init(ID));
    r.session.send(JSON.stringify({ type: "interrupt" }));
    expect((await r.session.wait("turn_completed")).finish).toBe("interrupted");
    expect((await runTurn(r, 1, turn(ID))).finish).toBe("end");
    expect(flagOf(r.launches[1]!)).toEqual(["-s", ID]);
    expect(nativeIds(r.registryPath)).toBeNull();
  });
});
