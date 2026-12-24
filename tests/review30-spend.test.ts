/**
 * Review 30, the spend-limit findings: a record-based limit whose record
 * cannot be read stops the run (Kimi, Cursor, agy, Claude Code's records),
 * a session's spend record that cannot be read refuses the resume, a
 * failed spend write never throws out of the session's teardown, a cut
 * error stream is not recorded as free, an uncounted compaction call is
 * reported, and a failed spawn during a requested shutdown ends the
 * session as a crash.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgySpendMonitor } from "../src/adapters/agy-spend-monitor.js";
import { CursorSpendMonitor } from "../src/adapters/cursor-spend.js";
import { kimiRecordPrice, kimiRecordedSpend, KimiSpendWatch, withKimiRecord } from "../src/adapters/kimi-spend.js";
import { ClaudeRecordBudget, recordBudgetLines } from "../src/claude-record-budget.js";
import { CursorRecordBudget } from "../src/cursor-record-budget.js";
import type { MeterPolicy } from "../src/provider-meter/policy.js";
import { ProviderMeter, type MeterSummary } from "../src/provider-meter/proxy.js";
import { uncountedLine } from "../src/provider-meter/records.js";
import { getAdapter } from "../src/adapters/index.js";
import { buildEvent } from "../src/session/protocol.js";
import { openSessionMeter, type SessionMeterInput } from "../src/session/session-meter.js";
import { endSessionMeter, readSessionSpend, recordSessionSpend, SESSION_ANNOUNCED, sessionSpendPath } from "../src/session/session-spend.js";
import { UnreadableRecord } from "../src/spend-record-unreadable.js";
import { meterReadingLines } from "../src/tui-meter.js";
import type { RunRequest, RunResult } from "../src/types.js";
import { UsageRefusalError } from "../src/validation.js";
import { engineSession } from "./helpers/session-turn-engine.js";

const cleanup: string[] = [];
afterEach(() => { for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true }); });
const scratch = (): string => { const made = mkdtempSync(join(tmpdir(), "review30-spend-")); cleanup.push(made); return made; };

describe("a spend record that cannot be read (correctness 1)", () => {
  test("one failed reading is not a verdict; a record unreadable for the grace time is", () => {
    let now = 0;
    const record = new UnreadableRecord(3_000, () => now);
    expect(record.note("no")).toBe(false);
    expect(record.pending).toBe(true);
    now = 2_999;
    expect(record.note("no")).toBe(false);
    expect(record.note(null)).toBe(false);
    expect(record.pending).toBe(false);
    now = 5_000;
    expect(record.note("again")).toBe(false);
    now = 8_000;
    expect(record.note("again")).toBe(true);
    expect(record.reason).toBe("again");
  });

  const usage = `${JSON.stringify({ type: "usage.record", agentId: "main", model: "m", usage: { inputOther: 10, output: 1 } })}\n`;
  function kimiHome(): { home: string; add: () => { main: string; sub: string } } {
    const home = scratch();
    mkdirSync(join(home, "sessions"), { recursive: true });
    return { home, add: () => {
      const agents = join(home, "sessions", "wd_1", "session_a", "agents");
      mkdirSync(join(agents, "main"), { recursive: true });
      mkdirSync(join(agents, "sub"), { recursive: true });
      mkdirSync(join(agents, "idle"), { recursive: true }); // no log yet: holds no request
      writeFileSync(join(agents, "main", "wire.jsonl"), usage);
      // One byte that is not UTF-8: the bounded reader refuses the file, as it does one past 16 MiB.
      writeFileSync(join(agents, "sub", "wire.jsonl"), Buffer.concat([Buffer.from(usage), Buffer.from([0xff, 0x0a])]));
      return { main: join(agents, "main", "wire.jsonl"), sub: join(agents, "sub", "wire.jsonl") };
    } };
  }

  test("Kimi: a wire log that cannot be read stops the run and fails it", () => {
    const { home, add } = kimiHome();
    const stated = kimiRecordPrice({ input: 1, output: 4 });
    const patient = new KimiSpendWatch(5, home, stated.price, stated.source);
    const watch = new KimiSpendWatch(5, home, stated.price, stated.source, 250, 0);
    add();
    const spend = kimiRecordedSpend(watch.sessions(), stated.price);
    expect(spend.requests).toBe(1);
    expect(spend.unreadable).not.toBeNull();
    let stops = 0;
    patient.poll(() => { stops += 1; });
    expect(patient.stopped).toBeNull(); // inside the grace time
    watch.poll(() => { stops += 1; });
    expect(watch.stopped).toBe("budget-unpriced");
    expect(stops).toBe(1);
    const request = { agent: "kimi", prompt: "p", maxBudgetUsd: 5 } as RunRequest;
    const result = withKimiRecord({ success: true, exitCode: 0, stdout: "", stderr: "" } as RunResult, request, undefined, patient);
    expect(result.success).toBe(false);
    expect(result.stderr).toContain("could not be read");
    expect(result.stderr).toContain("the spend limit was not kept");
  });

  test("Claude Code's records: a record that is a link stops the launch", () => {
    const project = scratch(), outside = scratch();
    let stops = 0;
    const budget = new ClaudeRecordBudget(project, 5, () => { stops += 1; }, 60_000, 0);
    writeFileSync(join(outside, "real.jsonl"), "{}\n");
    symlinkSync(join(outside, "real.jsonl"), join(project, "conversation.jsonl"));
    budget.poll();
    expect(budget.stopped).toBe("budget-unpriced");
    expect(stops).toBe(1);
    const lines = recordBudgetLines("Claude Code's conversation", budget.end(), 5).join("\n");
    expect(lines).toContain("could not be read");
    expect(lines).toContain("the TUI was stopped");
  });

  test("Cursor's chat record: a store that does not open stops the launch", () => {
    const root = scratch();
    mkdirSync(join(root, "chats", "project"), { recursive: true });
    let stops = 0;
    const budget = new CursorRecordBudget(root, 5, undefined, () => { stops += 1; }, null, 60_000, undefined, 0);
    const chat = join(root, "chats", "project", "64011d76-2d5b-4683-aa45-c7ff1cc7fb27");
    mkdirSync(chat);
    budget.poll();
    expect(budget.stopped).toBeNull(); // no store file yet: nothing recorded
    writeFileSync(join(chat, "store.db"), "not a database");
    budget.poll();
    expect(budget.stopped).toBe("budget-unpriced");
    expect(stops).toBe(1);
    expect(budget.unreadable).toContain("did not open");
    expect(recordBudgetLines("Cursor's chat", budget.end(), 5).join("\n")).toContain("could not be read");
  });

  test("a Cursor run: a store that does not open stops cursor-agent", () => {
    const root = scratch(), chat = "64011d76-2d5b-4683-aa45-c7ff1cc7fb27";
    const directory = join(root, "chats", "project", chat);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "store.db"), "not a database");
    const sink = new CursorSpendMonitor(5, "gpt-6-sol", "prompt", root, 3_600_000, 6, 0);
    let stops = 0;
    sink.start(() => {}, () => {}, () => {}, "/work", () => { stops += 1; });
    try {
      sink.push(`${JSON.stringify({ type: "system", subtype: "init", session_id: chat })}\n`);
      sink.poll();
      expect(sink.stopped).toBe("budget-unpriced");
      expect(stops).toBe(1);
      expect(sink.unreadable).not.toBeNull();
    } finally { sink.terminateProtocol(); }
  });

  test("an agy run: a conversation record that does not open stops agy", () => {
    const home = scratch(), id = "0b6ac8f4-6a55-4d5b-9a0c-6a1f6f1f2a01";
    const conversations = join(home, ".gemini", "antigravity-cli", "conversations");
    mkdirSync(conversations, { recursive: true });
    writeFileSync(join(conversations, `${id}.db`), "not a database");
    const monitor = new AgySpendMonitor(5, undefined, "PROMPT\n", [home], 3_600_000, 0);
    let stops = 0;
    monitor.start(() => {}, () => {}, () => {}, undefined, () => { stops += 1; });
    try {
      monitor.push(`${JSON.stringify({ event: "init", conversation_id: id, init: {} })}\n`);
      monitor.poll();
      expect(monitor.stopped).toBe("budget-unpriced");
      expect(stops).toBe(1);
    } finally { monitor.terminateProtocol(); }
  });
});

describe("a session's spend record (correctness 3)", () => {
  test("a record that exists and is not codemux's shape refuses the resume; an absent one is no spend", () => {
    const registry = join(scratch(), "registry.json");
    expect(readSessionSpend(registry, "s1")).toBeNull();
    expect(recordSessionSpend(registry, "s1", { limit_usd: 1, spent_usd: 0.4, requests: 2 })).toEqual([]);
    expect(readSessionSpend(registry, "s1")).toEqual({ limit_usd: 1, spent_usd: 0.4, requests: 2 });
    writeFileSync(sessionSpendPath(registry, "s1"), "{\"limit_usd\":1");
    expect(() => readSessionSpend(registry, "s1")).toThrow(UsageRefusalError);
    expect(() => readSessionSpend(registry, "s1")).toThrow("cannot be read");
  });

  test("a spend write that fails is a stderr line, never a throw", () => {
    const directory = scratch();
    writeFileSync(join(directory, "session-spend"), "a file where the directory goes");
    const lines = recordSessionSpend(join(directory, "registry.json"), "s1", { limit_usd: 1, spent_usd: 0.4, requests: 0 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("the session's spend could not be recorded");
  });

  test("the native carrier writes through the guarded writer, and a meter whose end throws does not stop the teardown", async () => {
    const source = readFileSync(join(import.meta.dir, "../src/session/session-meter.ts"), "utf8");
    expect(source).not.toContain("writeSessionSpend(");
    const written: string[] = [];
    await endSessionMeter({ end: async () => { throw new Error("disk full"); } }, (line) => written.push(line));
    expect(written.join("\n")).toContain("disk full");
    await endSessionMeter(null, (line) => written.push(line));
    await endSessionMeter({ end: async () => ["codemux: session spend: 1 of 2 USD"] }, (line) => written.push(line));
    expect(written).toHaveLength(2);
  });
});

describe("a Claude session process that reports no cost (the native session budget)", () => {
  const input = (registryPath: string, resumeId: string | undefined): SessionMeterInput =>
    ({ model: undefined, maxBudgetUsd: 1, overrides: [], networkRestricted: false, printOnly: false, registryPath, resumeId, runLike: { agent: "claude", prompt: "", maxBudgetUsd: 1 } });
  const adapter = () => getAdapter("claude", { PATH: "", HOME: join(scratch(), "no-home") });
  // The announcement is one object per process, and other test files build events in the same process.
  const reset = (): void => { SESSION_ANNOUNCED.id = null; delete SESSION_ANNOUNCED.costUsd; SESSION_ANNOUNCED.turns = 0; };
  beforeEach(reset);
  afterEach(reset);

  test("after a turn, the record is marked and a resume under a limit is refused", async () => {
    const registry = join(scratch(), "registry.json");
    recordSessionSpend(registry, "s1", { limit_usd: 1, spent_usd: 0.4, requests: 0 });
    const meter = openSessionMeter(adapter(), input(registry, "s1"))!;
    buildEvent(1, "s1", "turn_started", null);
    buildEvent(2, "s1", "session_ended", null, { usage: { cost_usd: null } });
    const lines = await meter.end();
    expect(lines.join("\n")).toContain("the session's spend is unknown and its spend limit cannot be kept");
    expect(readSessionSpend(registry, "s1")).toEqual({ limit_usd: 1, spent_usd: 0.4, requests: 0, unpriced: "a session process ended after 1 turn(s) without reporting its cost" });
    expect(() => openSessionMeter(adapter(), input(registry, "s1"))).toThrow(UsageRefusalError);
    expect(() => openSessionMeter(adapter(), input(registry, "s1"))).toThrow("spend is unknown");
    // Without a limit the session resumes: no meter opens and nothing reads the mark.
    expect(openSessionMeter(adapter(), { ...input(registry, "s1"), maxBudgetUsd: undefined, runLike: { agent: "claude", prompt: "" } })).toBeNull();
  });

  test("a process that started no turn spent nothing: the record stands and the resume is allowed", async () => {
    const registry = join(scratch(), "registry.json");
    recordSessionSpend(registry, "s2", { limit_usd: 1, spent_usd: 0.4, requests: 0 });
    const meter = openSessionMeter(adapter(), input(registry, "s2"))!;
    buildEvent(1, "s2", "session_ended", null, { usage: { cost_usd: null } });
    expect(await meter.end()).toEqual([]);
    expect(readSessionSpend(registry, "s2")).toEqual({ limit_usd: 1, spent_usd: 0.4, requests: 0 });
    const next = input(registry, "s2");
    openSessionMeter(adapter(), next);
    expect(next.runLike?.maxBudgetUsd).toBe(0.6);
  });

  test("a reported cost is added as before, and a mark that is not a reason makes the record unreadable", async () => {
    const registry = join(scratch(), "registry.json");
    const meter = openSessionMeter(adapter(), input(registry, "s3"))!;
    buildEvent(1, "s3", "turn_started", null);
    buildEvent(2, "s3", "session_ended", null, { usage: { cost_usd: 0.25 } });
    expect((await meter.end())[0]).toBe("codemux: session spend: 0.25 of 1 USD");
    expect(readSessionSpend(registry, "s3")).toEqual({ limit_usd: 1, spent_usd: 0.25, requests: 0 });
    writeFileSync(sessionSpendPath(registry, "s3"), JSON.stringify({ limit_usd: 1, spent_usd: 0.25, requests: 0, unpriced: true }));
    expect(() => readSessionSpend(registry, "s3")).toThrow("cannot be read");
  });
});

describe("the provider meter (correctness 6 and 7)", () => {
  const meters: ProviderMeter[] = [];
  afterEach(async () => { for (const made of meters.splice(0)) await made.finish(0); });
  const budget: MeterPolicy = { budget: { limitUsd: 5, price: () => ({ input: 1, output: 4 }) } };
  function metered(reply: () => Response): { meter: ProviderMeter; base: string } {
    const meter = new ProviderMeter("http://endpoint.invalid/v1", { note: () => undefined, ...budget }, async () => reply());
    meters.push(meter);
    return { meter, base: meter.start() };
  }
  const post = (base: string): Promise<Response> => fetch(`${base}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "asked", messages: [{ role: "user", content: "hi" }], stream: true }) });
  const chunk = `data: ${JSON.stringify({ id: "c", model: "asked", choices: [{ index: 0, delta: { content: "partial" } }] })}\n\n`;

  test("an error stream that carried content and was cut leaves the spend unknown", async () => {
    const { meter, base } = metered(() => new Response(chunk, { status: 500, headers: { "content-type": "text/event-stream" } }));
    await (await post(base)).text();
    const summary = await meter.finish();
    expect(summary.records[0]).toMatchObject({ status: 500, complete: false, costUsd: null });
    expect(summary.stop).toBe("budget-unpriced");
  });

  test("an error stream that carried nothing, and one that ended with an error event, cost nothing", async () => {
    const empty = metered(() => new Response("", { status: 429, headers: { "content-type": "text/event-stream" } }));
    await (await post(empty.base)).text();
    const first = await empty.meter.finish();
    expect(first.records[0]).toMatchObject({ status: 429, complete: true });
    expect(first.stop).toBeNull();
    const failed = metered(() => new Response(`${chunk}event: error\ndata: ${JSON.stringify({ error: { message: "overloaded" } })}\n\n`,
      { status: 500, headers: { "content-type": "text/event-stream" } }));
    await (await post(failed.base)).text();
    expect((await failed.meter.finish()).stop).toBeNull();
  });

  test("a compaction call the meter could not count is reported beside the spent amount", () => {
    const record = { path: "/responses/compact", wire: "responses", status: 200, requestedModel: "m", servedModel: null, usage: null, costUsd: null,
      refused: null, uncounted: true, loweredOutputCap: false, complete: false };
    const summary = { records: [record], servedModel: null, spentUsd: 0.2, stop: null, contextRefusals: 0, modelRequests: 1, pricedRequests: 0 } as unknown as MeterSummary;
    expect(uncountedLine(summary)).toContain("1 compaction call(s)");
    expect(uncountedLine({ ...summary, records: [{ ...record, uncounted: false }] } as unknown as MeterSummary)).toBeNull();
    expect(meterReadingLines(summary, budget).join("\n")).toContain("their cost is not in the spent amount");
    expect(meterReadingLines(summary, {} as MeterPolicy).join("\n")).not.toContain("compaction");
  });
});

describe("a spawn that fails during a requested shutdown (correctness 4)", () => {
  test("the session ends as a crash, not as the shutdown that was asked for", async () => {
    let reject!: (error: Error) => void;
    const session = engineSession({ options: { spawnTurn: () => new Promise((_resolve, rejectSpawn) => { reject = rejectSpawn; }) } });
    session.user();
    session.shutdown();
    reject(new Error("probe refused late"));
    const ended = await session.wait("session_ended");
    expect(ended).toMatchObject({ reason: "crash" });
    expect(await session.code()).toBe(1);
    session.dispose();
  });
});
