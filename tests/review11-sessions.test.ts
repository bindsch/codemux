/** Regression tests for review round 11, group C (sessions and harness
 * homes). One describe per finding; each failed before its fix. The
 * strict Gemini session home is in tests/session-gemini-strict-home.test.ts. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GooseAdapter } from "../src/adapters/goose.js";
import { writeCursorPlaywrightMcp } from "../src/cursor-mcp.js";
import { GOOSE_ADDITIONAL_CONFIG_ENV, gooseNoSkillsConfigPath } from "../src/goose-no-web.js";
import { geminiLoadFileName, geminiLoadRefusal, geminiSessionFiles } from "../src/session/gemini-store-guard.js";
import { GOOSE_DRIVER_PROFILE } from "../src/session/goose-driver.js";
import { kimiLineForSession } from "../src/session/kimi-driver.js";
import { parseKimiStreamLine } from "../src/session/kimi-session.js";
import { NATIVE_SESSION } from "../src/session/rebind-state.js";
import type { TurnAgentDriverOptions } from "../src/session/turn-driver-types.js";
import { craftEntry, nativeIds, seedNativeIds, seedRegistry } from "./helpers/session-registry.js";
import { engineSession, fakeTurnProcess, type FakeTurnProcess } from "./helpers/session-turn-engine.js";

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review11-sessions-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => Object.assign(NATIVE_SESSION, { id: null, movePending: false }));

describe("C2: the Gemini resume guard refuses when it cannot scan the store", () => {
  const ID = "724123b3-6757-4db8-a65b-b2b489eab597";
  const META = { sessionId: ID, projectHash: "h", kind: "main" };
  const CONTEXT = { id: "ctx", type: "user", content: [{ text: "<session_context>\nsetup" }] };
  const LOAD = [META, { $set: { messages: [CONTEXT] } }];
  const TRANSCRIPT = [...LOAD, { id: "u1", type: "user", content: [{ text: "Remember the word PELICAN." }] }, { id: "g1", type: "gemini", content: "OK" }];
  const jsonl = (records: unknown[]) => `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
  const FIRST = geminiLoadFileName(ID, new Date("2026-12-11T13:26:05.000Z"));
  const LATER = geminiLoadFileName(ID, new Date("2026-12-11T13:27:10.000Z"));

  function store(settings?: unknown) {
    const dir = mkdtempSync(join(root, "gemini-"));
    const brand = join(dir, ".gemini"), cwd = join(dir, "work"), chats = join(brand, "tmp", "work", "chats");
    mkdirSync(chats, { recursive: true });
    mkdirSync(cwd);
    writeFileSync(join(brand, "projects.json"), JSON.stringify({ projects: { [cwd]: "work" } }));
    if (settings !== undefined) writeFileSync(join(brand, "settings.json"), JSON.stringify(settings));
    writeFileSync(join(chats, FIRST), jsonl(TRANSCRIPT));
    writeFileSync(join(chats, LATER), jsonl(LOAD));
    return { brand, cwd, chats };
  }

  test("a chats directory that is not a directory refuses the start, and nothing is written", () => {
    const s = store();
    rmSync(s.chats, { recursive: true });
    writeFileSync(s.chats, "not a directory");
    expect(geminiSessionFiles(s.brand, s.cwd, ID)).toBeNull();
    const reason = geminiLoadRefusal(s.brand, s.cwd, ID)!;
    expect(reason).toContain(`cannot check that starting Gemini CLI keeps the history of session ${ID}`);
    expect(reason).toContain(s.chats);
    expect(reason).toContain("general.sessionRetention.enabled");
    expect(readdirSync(join(s.chats, ".."))).toEqual(["chats"]);
  });

  test("a project list that exists and cannot be read refuses the start", () => {
    const s = store();
    writeFileSync(join(s.brand, "projects.json"), "{ not json");
    expect(geminiLoadRefusal(s.brand, s.cwd, ID)).toContain("projects.json cannot be read");
  });

  test("a session file that cannot be read refuses the start", () => {
    const s = store();
    // A directory under a session file's name: the read fails.
    rmSync(join(s.chats, LATER));
    mkdirSync(join(s.chats, LATER));
    expect(geminiLoadRefusal(s.brand, s.cwd, ID)).toContain(`${join(s.chats, LATER)} cannot be read`);
  });

  test("with session cleanup off nothing can be deleted, so an unreadable store does not refuse", () => {
    const s = store({ general: { sessionRetention: { enabled: false } } });
    rmSync(s.chats, { recursive: true });
    writeFileSync(s.chats, "not a directory");
    expect(geminiLoadRefusal(s.brand, s.cwd, ID)).toBeNull();
  });

  test("a store with no project list, or no entry for the directory, holds nothing to delete", () => {
    const s = store();
    expect(geminiLoadRefusal(s.brand, join(s.cwd, "elsewhere"), ID)).toBeNull();
    rmSync(join(s.brand, "projects.json"));
    expect(geminiLoadRefusal(s.brand, s.cwd, ID)).toBeNull();
  });

  test("other sessions' files do not count toward the scan limit", () => {
    const s = store();
    for (let index = 0; index < 10_001; index++) writeFileSync(join(s.chats, `session-2026-12-11T13-30-${String(index).padStart(8, "0")}.jsonl`), "");
    // Before the fix this store was not scanned at all and the start was allowed.
    expect(geminiLoadRefusal(s.brand, s.cwd, ID)).toContain(`would delete the history of session ${ID}`);
  });
});

describe("C3: the end of a session during a move's command", () => {
  const ID = "goose-3e2a3c12-073a-4ea0-a156-1380981ade97--20261211_9";

  /** A resumed session with a pending move over fake processes the test
   * hands out. The profile carries the prompt on stdin, so a prompt
   * written to the wrong process shows in `wrote`. */
  function rig() {
    const dir = mkdtempSync(join(root, "move-"));
    const cwd = join(dir, "new");
    mkdirSync(cwd, { recursive: true });
    const registryPath = join(dir, "reg", "live-sessions.json");
    seedRegistry(registryPath, [craftEntry({ id: ID, agent: "goose", cwd, harness_home: "/h", owner_pid: process.pid })]);
    seedNativeIds(registryPath, { [ID]: { cwd: "/old/place" } });
    Object.assign(NATIVE_SESSION, { id: null, movePending: true });
    const launches: string[][] = [];
    const spawns: Array<PromiseWithResolvers<FakeTurnProcess>> = [];
    const spawnTurn: TurnAgentDriverOptions["spawnTurn"] = (buildArgv) => {
      launches.push(buildArgv({}));
      const spawn = Promise.withResolvers<FakeTurnProcess>();
      spawns.push(spawn);
      return spawn.promise;
    };
    const session = engineSession({ options: { profile: { ...GOOSE_DRIVER_PROFILE, promptCarrier: "stdin" }, resumeSessionId: ID, mintedSessionId: null,
      cwd, registryPath, harnessHome: "/h", spawnTurn, spawnGraceMs: 2_000 } });
    const stoppable = (): FakeTurnProcess => {
      const proc = fakeTurnProcess();
      proc.requestStop = () => proc.exit(null, "SIGTERM");
      return proc;
    };
    return { session, launches, spawns, stoppable, registryPath, cwd };
  }

  test.each(["stdin close", "shutdown"])("%s while the export is still spawning: no prompt reaches it and its stop is no harness failure", async (how) => {
    const r = rig();
    r.session.user("the prompt of the turn");
    for (let waited = 0; r.spawns.length === 0 && waited < 500; waited++) await Bun.sleep(2);
    expect(r.launches.map((argv) => argv.slice(0, 3).join(" "))).toEqual(["goose session export"]);
    if (how === "shutdown") r.session.shutdown(); else r.session.close();
    await Bun.sleep(20);
    const proc = r.stoppable();
    r.spawns[0]!.resolve(proc);
    expect(await r.session.code()).toBe(0);
    // The export command took no prompt.
    expect(proc.wrote).toEqual([]);
    const ended = r.session.events.find((event) => event.type === "session_ended")!;
    expect(ended.reason).not.toBe("harness_failed");
    expect(r.session.events.filter((event) => event.type === "error")).toEqual([]);
    // The turn did not run and says so; the move stays pending for the next resume.
    const turn = r.session.events.find((event) => event.type === "turn_completed")!;
    expect(turn.finish).toBe("interrupted");
    expect(r.launches).toHaveLength(1);
    expect(nativeIds(r.registryPath)).toEqual({ [ID]: { cwd: "/old/place" } });
    r.session.dispose();
  });

  test("stdin close while the export runs: it is stopped and its signal is no harness failure", async () => {
    const r = rig();
    r.session.user("the prompt of the turn");
    for (let waited = 0; r.spawns.length === 0 && waited < 500; waited++) await Bun.sleep(2);
    const proc = r.stoppable();
    r.spawns[0]!.resolve(proc);
    await Bun.sleep(20);
    r.session.close();
    expect(await r.session.code()).toBe(0);
    expect(proc.wrote).toEqual([]);
    expect(r.session.events.find((event) => event.type === "session_ended")!.reason).not.toBe("harness_failed");
    expect(r.session.events.filter((event) => event.type === "error")).toEqual([]);
    expect(r.launches).toHaveLength(1);
    r.session.dispose();
  });
});

describe("C4: a moved Kimi session's lines keep their payloads", () => {
  const KNOWN = "session_11111111-2222-3333-4444-555555555555";
  const NATIVE = "session_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const hint = (id: string) => JSON.stringify({ role: "meta", type: "session.resume_hint", session_id: id,
    command: `kimi -r ${id}`, content: `To resume this session: kimi -r ${id}` });

  test("assistant text, tool arguments and tool output that carry the copy's id are not rewritten", () => {
    for (const line of [
      JSON.stringify({ role: "assistant", content: `the directory is sessions/${NATIVE}` }),
      JSON.stringify({ role: "assistant", tool_calls: [{ type: "function", id: "c1", function: { name: "read_file", arguments: JSON.stringify({ path: `/s/${NATIVE}/state.json` }) } }] }),
      JSON.stringify({ role: "tool", tool_call_id: "c1", content: `{"id":"${NATIVE}"}` }),
      `not json ${NATIVE}`,
      // A meta line of another type, and a hint for another session.
      JSON.stringify({ role: "meta", type: "version", content: NATIVE }),
    ]) expect(kimiLineForSession(line, NATIVE, KNOWN)).toBe(line);
  });

  test("the resume hint names the codemux id in its three id fields and parses for the known session", () => {
    const line = kimiLineForSession(hint(NATIVE), NATIVE, KNOWN);
    expect(JSON.parse(line)).toEqual(JSON.parse(hint(KNOWN)));
    expect(parseKimiStreamLine(line, { knownSessionId: KNOWN })).toEqual({ kind: "resume_hint", sessionId: KNOWN });
    // A hint whose command names another session is not repaired: the parser still refuses it.
    const odd = JSON.stringify({ ...JSON.parse(hint(NATIVE)), command: "kimi -r session_99999999-9999-9999-9999-999999999999" });
    expect(parseKimiStreamLine(kimiLineForSession(odd, NATIVE, KNOWN), { knownSessionId: KNOWN }).kind).toBe("grammar_error");
  });
});

describe("C5: goose --no-web in a hermetic run", () => {
  function fixture(environment: Record<string, string>) {
    const home = mkdtempSync(join(root, "goose-"));
    const config = join(home, ".config", "goose");
    mkdirSync(config, { recursive: true });
    return { adapter: new GooseAdapter({ HOME: home, XDG_CONFIG_HOME: join(home, ".config"), PATH: "", ...environment }), layer: gooseNoSkillsConfigPath(config) };
  }
  const base = { agent: "goose", prompt: "p", autonomy: "high", sandboxed: true, web: false } as const;

  test("the operator's extra configuration files are not passed; a plain run still passes them", () => {
    const { adapter, layer } = fixture({ [GOOSE_ADDITIONAL_CONFIG_ENV]: "/etc/goose/team.yaml" });
    expect(adapter.getRunEnv({ ...base, hermetic: true })[GOOSE_ADDITIONAL_CONFIG_ENV]).toBe(layer);
    expect(adapter.getRunEnv(base)[GOOSE_ADDITIONAL_CONFIG_ENV]).toBe(`/etc/goose/team.yaml:${layer}`);
  });
});

describe("C6: cursor --enable-playwright-mcp and the account's own servers", () => {
  function scratch() {
    const dir = mkdtempSync(join(root, "cursor-"));
    const brand = join(dir, "home", ".cursor"), cwd = join(dir, "work"), bin = join(dir, "bin");
    for (const path of [brand, cwd, bin]) mkdirSync(path, { recursive: true });
    writeFileSync(join(bin, "playwright-mcp"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, "playwright-mcp"), 0o755);
    return { brand, cwd, bin };
  }
  const absent = "/nonexistent/private-inference.toml";
  const write = (s: ReturnType<typeof scratch>) => writeCursorPlaywrightMcp(s.brand, { pathEnv: s.bin, forbiddenRoot: s.cwd, cwd: s.cwd, enterprisePath: absent });

  test("a server in the account's mcp.json refuses the launch: --approve-mcps would approve it too", () => {
    const s = scratch();
    writeFileSync(join(s.brand, "mcp.json"), JSON.stringify({ mcpServers: { tickets: { command: "x" }, wiki: { url: "http://127.0.0.1:1" } } }));
    expect(() => write(s)).toThrow("--approve-mcps, which approves every MCP server");
    expect(() => write(s)).toThrow('defines "tickets", "wiki"');
    // Nothing was created for the refused launch.
    expect(readdirSync(s.brand)).toEqual(["mcp.json"]);
    // A file whose server table cannot be read cannot be ruled out.
    writeFileSync(join(s.brand, "mcp.json"), JSON.stringify({ mcpServers: [] }));
    expect(() => write(s)).toThrow("cannot be read");
  });

  test("an account file with no server, or no account file, attaches the server", () => {
    for (const content of [null, "{}", JSON.stringify({ mcpServers: {} })]) {
      const s = scratch();
      if (content !== null) writeFileSync(join(s.brand, "mcp.json"), content);
      const config = write(s);
      try { expect(config.path.startsWith(join(s.brand, ".codemux"))).toBe(true); } finally { config.finalize(); }
    }
  });
});
