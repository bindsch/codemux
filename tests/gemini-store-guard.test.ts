/** Loading a Gemini CLI 0.60.0 session over ACP can cost its history: a
 * load in the clock minute the session was created in overwrites the
 * transcript, and a load in a later minute leaves a file that makes the
 * next Gemini start delete the session (src/session/gemini-store-guard.ts).
 * Seen live on 2026-12-11 on Linux through codemux, on a loopback stand-in
 * provider: the second turn of a session in its first minute, and the
 * second resume of any session, failed with "session/load failed: Internal
 * error". With the guards, a session of three turns and three consecutive
 * resumes each reported the word of turn 1. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GEMINI_ACP_DRIVER_PROFILE, GeminiAcpSessionDriver, type GeminiLoadClock } from "../src/session/gemini-acp-driver.js";
import { prepareGeminiSessionSettings } from "../src/session/gemini-settings.js";
import { geminiCleanupDisabled, geminiLoadDelayMs, geminiLoadFileName, geminiLoadRefusal, geminiReplayUpdateCount, geminiSessionFiles } from "../src/session/gemini-store-guard.js";
import { fakeTurnProcess, type FakeTurnProcess } from "./helpers/session-turn-engine.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/gemini-guard-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ID = "724123b3-6757-4db8-a65b-b2b489eab597";
const CREATED = new Date("2026-12-11T13:26:05.000Z");
const META = { sessionId: ID, projectHash: "h", kind: "main" };
const CONTEXT = { id: "ctx", type: "user", content: [{ text: "<session_context>\nsetup" }] };
/** What a `session/load` appends for its new recording. */
const LOAD_RECORDS = [META, { $set: { messages: [CONTEXT] } }];
const TRANSCRIPT = [...LOAD_RECORDS,
  { id: "u1", type: "user", content: [{ text: "Remember the word PELICAN." }] },
  { $set: { lastUpdated: "x" } },
  { id: "g1", type: "gemini", content: "OK", thoughts: [{ subject: "s", description: "d" }], toolCalls: [{ id: "t1", name: "shell" }] }];
const jsonl = (records: unknown[]) => `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;

/** A `.gemini` directory whose project list names `cwd`, with session files by name. */
function store(files: Record<string, unknown[]>, settings?: unknown) {
  const dir = mkdtempSync(join(root, "s-"));
  const brand = join(dir, ".gemini"), cwd = join(dir, "work"), chats = join(brand, "tmp", "work", "chats");
  mkdirSync(chats, { recursive: true });
  mkdirSync(cwd);
  writeFileSync(join(brand, "projects.json"), JSON.stringify({ projects: { [cwd]: "work" } }));
  if (settings !== undefined) writeFileSync(join(brand, "settings.json"), JSON.stringify(settings));
  for (const [name, records] of Object.entries(files)) writeFileSync(join(chats, name), jsonl(records));
  return { brand, cwd, chats };
}
const FIRST = geminiLoadFileName(ID, CREATED);
const LATER = geminiLoadFileName(ID, new Date("2026-12-11T13:27:10.000Z"));

describe("the files of a Gemini session", () => {
  test("a load's file name is the UTC minute and the first eight characters of the id", () => {
    expect(FIRST).toBe("session-2026-12-11T13-26-724123b3.jsonl");
  });

  test("the transcript and the files a load left are told apart; another session with the same prefix is listed apart", () => {
    const s = store({ [FIRST]: TRANSCRIPT, [LATER]: [...LOAD_RECORDS, ...LOAD_RECORDS],
      "session-2026-12-11T13-29-724123b3.jsonl": [{ ...META, sessionId: "724123b3-0000-4000-8000-000000000000" }, TRANSCRIPT[2]],
      "session-2026-12-11T13-27-1646667d.jsonl": LOAD_RECORDS });
    expect(geminiSessionFiles(s.brand, s.cwd, ID)).toEqual({ chats: s.chats, transcripts: [FIRST], empty: [LATER],
      others: ["session-2026-12-11T13-29-724123b3.jsonl"] });
    expect(geminiSessionFiles(s.brand, join(s.cwd, "elsewhere"), ID)).toBeNull();
    // A `$set` of messages replaces what came before: this is what a load in the first minute does to the transcript.
    const wiped = store({ [FIRST]: [...TRANSCRIPT, ...LOAD_RECORDS] });
    expect(geminiSessionFiles(wiped.brand, wiped.cwd, ID)).toMatchObject({ transcripts: [], empty: [FIRST] });
  });

  test("a load waits out the minute the transcript file is named for, and no other", () => {
    const s = store({ [FIRST]: TRANSCRIPT, [LATER]: LOAD_RECORDS });
    const files = geminiSessionFiles(s.brand, s.cwd, ID);
    expect(geminiLoadDelayMs(files, ID, CREATED)).toBe(56_000);
    expect(geminiLoadDelayMs(files, ID, new Date("2026-12-11T13:26:59.900Z"))).toBe(1_100);
    // The file of a later minute holds no messages: appending to it loses nothing.
    expect(geminiLoadDelayMs(files, ID, new Date("2026-12-11T13:27:30.000Z"))).toBe(0);
    expect(geminiLoadDelayMs(files, ID, new Date("2026-12-11T13:40:00.000Z"))).toBe(0);
    expect(geminiLoadDelayMs(null, ID, CREATED)).toBe(0);
  });

  test("the replay count is one per user text, thought, model text, and tool call", () => {
    const s = store({ [FIRST]: TRANSCRIPT, [LATER]: LOAD_RECORDS });
    expect(geminiReplayUpdateCount(geminiSessionFiles(s.brand, s.cwd, ID), ID)).toBe(5);
    const none = store({ [LATER]: LOAD_RECORDS });
    expect(geminiReplayUpdateCount(geminiSessionFiles(none.brand, none.cwd, ID), ID)).toBeNull();
  });
});

describe("the refusal to start a Gemini process", () => {
  test("a session with only its transcript starts", () => {
    const s = store({ [FIRST]: TRANSCRIPT });
    expect(geminiLoadRefusal(s.brand, s.cwd, ID)).toBeNull();
  });

  test("a file an earlier load left refuses the start while session cleanup is on, and names the setting", () => {
    for (const settings of [undefined, {}, { general: { sessionRetention: { enabled: true } } }]) {
      const s = store({ [FIRST]: TRANSCRIPT, [LATER]: LOAD_RECORDS }, settings);
      const reason = geminiLoadRefusal(s.brand, s.cwd, ID)!;
      expect(reason).toContain(`would delete the history of session ${ID}`);
      expect(reason).toContain(LATER);
      expect(reason).toContain("general.sessionRetention.enabled");
      expect(reason).toContain(join(s.brand, "settings.json"));
    }
    const off = store({ [FIRST]: TRANSCRIPT, [LATER]: LOAD_RECORDS }, { general: { sessionRetention: { enabled: false } } });
    expect(geminiCleanupDisabled(off.brand)).toBe(true);
    expect(geminiLoadRefusal(off.brand, off.cwd, ID)).toBeNull();
  });

  test("a session whose messages are gone says so", () => {
    const s = store({ [LATER]: LOAD_RECORDS });
    expect(geminiLoadRefusal(s.brand, s.cwd, ID)).toContain(`no longer has the history of session ${ID}`);
    const empty = store({});
    expect(geminiLoadRefusal(empty.brand, empty.cwd, ID)).toContain("no longer has the history");
  });

  test("the settings codemux writes for a turn turn session cleanup off and keep the other retention keys", () => {
    const s = store({}, { general: { vimMode: true, sessionRetention: { enabled: true, maxAge: "7d" } } });
    prepareGeminiSessionSettings({ request: { agent: "gemini", prompt: "p" }, prepared: {}, privateHome: join(s.brand, ".."), override: null });
    expect(geminiCleanupDisabled(s.brand)).toBe(true);
    const written = JSON.parse(readFileSync(join(s.brand, "settings.json"), "utf8"));
    expect(written.general).toEqual({ vimMode: true, sessionRetention: { enabled: false, maxAge: "7d" } });
  });
});

function harness(s: { brand: string; cwd: string }, clock?: GeminiLoadClock) {
  const events: Record<string, any>[] = [];
  const children: FakeTurnProcess[] = [];
  const driver = new GeminiAcpSessionDriver({
    profile: GEMINI_ACP_DRIVER_PROFILE, resumeSessionId: ID, mintedSessionId: null, autonomy: "low", model: "synthetic",
    cwd: s.cwd, hermetic: false, sandboxed: false, sandboxTrust: "standard",
    sandboxNoNet: false, sandboxScrubEnv: false, passEnv: [], authorPrefix: false,
    sessionTimeoutMs: null, registryPath: null, harnessHome: s.brand, providerBaseUrl: null,
    privateHome: null, final: false, permissionPolicy: "deny", loadClock: clock,
    spawnTurn: async (build) => {
      build({});
      const child = fakeTurnProcess();
      child.endInput = () => child.exit(0); child.requestStop = () => child.exit(0);
      children.push(child); return child;
    },
    sink: (line) => { events.push(JSON.parse(line)); },
  } as ConstructorParameters<typeof GeminiAcpSessionDriver>[0]);
  const exit = driver.run();
  const tick = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
  const last = () => JSON.parse(children.at(-1)!.wrote.at(-1)!);
  const line = (frame: unknown) => driver.handleHarnessLine(JSON.stringify(frame));
  const chunk = (text: string) => line({ jsonrpc: "2.0", method: "session/update", params: { sessionId: ID,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
  const user = () => driver.handleCallerLine(JSON.stringify({ type: "user", text: "what was the word" }));
  const until = async (done: () => boolean) => { for (let i = 0; i < 500 && !done(); i++) await new Promise((r) => setTimeout(r, 2)); expect(done()).toBe(true); };
  return { driver, events, children, exit, tick, last, line, chunk, user, until };
}

describe("the guards in the Gemini ACP driver", () => {
  test("no Gemini process starts when its start would delete the session, and the store is untouched", async () => {
    const s = store({ [FIRST]: TRANSCRIPT, [LATER]: LOAD_RECORDS });
    const h = harness(s);
    h.user();
    expect(await h.exit).toBe(1);
    expect(h.children).toHaveLength(0);
    const error = h.events.find((event) => event.type === "error" && event.fatal)!;
    expect(error.message).toContain("would delete the history of session");
    expect(readdirSync(s.chats).sort()).toEqual([FIRST, LATER]);
    h.driver.dispose();
  });

  test("a session whose files are gone ends with that message, not with Gemini's internal error", async () => {
    const h = harness(store({}));
    h.user();
    expect(await h.exit).toBe(1);
    expect(h.children).toHaveLength(0);
    expect(h.events.find((event) => event.type === "error" && event.fatal)!.message).toContain("no longer has the history of session");
    h.driver.dispose();
  });

  test("a load in the transcript's own minute waits for the next minute, with a notice", async () => {
    const s = store({ [FIRST]: TRANSCRIPT });
    const slept: number[] = [];
    const wake = Promise.withResolvers<void>();
    const h = harness(s, { now: () => CREATED, sleep: (ms) => { slept.push(ms); return ms > 1000 ? wake.promise : Promise.resolve(); } });
    h.user();
    await h.tick();
    expect(h.last().method).toBe("initialize");
    h.line({ jsonrpc: "2.0", id: h.last().id, result: { protocolVersion: 1 } });
    await h.tick();
    // Nothing is loaded during the wait.
    expect(h.last().method).toBe("initialize");
    expect(slept).toEqual([56_000]);
    expect(h.events.find((event) => event.type === "error")).toMatchObject({ fatal: false, source: "codemux" });
    expect(h.events.find((event) => event.type === "error")!.message).toContain("waiting 56 s");
    wake.resolve();
    await h.tick();
    expect(h.last().method).toBe("session/load");
    h.driver.handleCallerEnd();
    h.children.at(-1)!.exit(0);
    await h.exit;
    h.driver.dispose();
  });

  test("the prompt goes out after the replay of the history, and no replayed text is in the answer", async () => {
    const s = store({ [FIRST]: TRANSCRIPT }, { general: { sessionRetention: { enabled: false } } });
    const h = harness(s, { now: () => new Date("2026-12-11T14:00:00.000Z"), sleep: () => new Promise((done) => setTimeout(done, 1)) });
    h.user();
    await h.tick();
    h.line({ jsonrpc: "2.0", id: h.last().id, result: { protocolVersion: 1 } });
    await h.tick();
    const load = h.last();
    expect(load.method).toBe("session/load");
    h.line({ jsonrpc: "2.0", id: load.id, result: {} });
    // Five updates replay the history (two user texts, a thought, a model text, a tool call).
    for (let i = 0; i < 4; i++) h.chunk("OK");
    await new Promise((done) => setTimeout(done, 30));
    expect(h.last().method).toBe("session/load");
    h.chunk("OK");
    await h.until(() => h.last().method === "session/prompt");
    h.chunk("PELICAN");
    h.line({ jsonrpc: "2.0", id: h.last().id, result: { stopReason: "end_turn" } });
    await h.until(() => h.events.some((event) => event.type === "turn_completed"));
    expect(h.events.filter((event) => event.type === "assistant_delta").map((event) => event.delta)).toEqual(["PELICAN"]);
    expect(h.events.find((event) => event.type === "assistant_message")!.text).toBe("PELICAN");
    h.driver.handleCallerEnd();
    expect(await h.exit).toBe(0);
    h.driver.dispose();
  });

  test("a failed load reports the cause Gemini names", async () => {
    const s = store({ [FIRST]: TRANSCRIPT });
    const h = harness(s, { now: () => new Date("2026-12-11T14:00:00.000Z"), sleep: () => Promise.resolve() });
    h.user();
    await h.tick();
    h.line({ jsonrpc: "2.0", id: h.last().id, result: { protocolVersion: 1 } });
    await h.tick();
    h.line({ jsonrpc: "2.0", id: h.last().id, error: { code: -32603, message: "Internal error", data: { details: "No previous sessions found for this project." } } });
    expect(await h.exit).toBe(1);
    expect(h.events.find((event) => event.type === "error" && event.fatal)!.message)
      .toBe("Gemini ACP session/load failed: Internal error (No previous sessions found for this project.)");
    h.driver.dispose();
  });
});
