import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { settleKimiAcpSession, kimiAcpSessionState, type KimiAcpSettleResult } from "../src/kimi-acp-settle.js";
import { kimiPrintPolicy } from "../src/kimi-acp-home.js";
import { applyKimiCronRow, kimiCronNextFire, nextKimiCronRun, parseKimiCron, type KimiCronTask } from "../src/kimi-cron.js";
import { KimiAcpRun } from "../src/kimi-acp-run.js";
import { KIMI_STREAM_SESSION } from "./fixtures/kimi-stream.js";

// Print mode waits for a session's next scheduled cron fire. `kimi acp`
// reports no fire time, so the carrier computes it with Kimi's own rules
// (src/kimi-cron.ts) and waits the way print mode does.
describe("kimi cron fire times", () => {
  const local = (y: number, mo: number, d: number, h: number, mi: number, s = 0) => new Date(y, mo - 1, d, h, mi, s).getTime();

  test("an expression has five fields with lists, ranges and steps; anything else is refused", () => {
    const parsed = parseKimiCron(" */15 9-17 1,15 * 7 ");
    expect([...parsed.minutes]).toEqual([0, 15, 30, 45]);
    expect([...parsed.hours]).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect([...parsed.daysOfMonth]).toEqual([1, 15]);
    expect(parsed.months.size).toBe(12);
    // Day 7 is Sunday, stored as 0.
    expect([...parsed.daysOfWeek]).toEqual([0]);
    expect([...parseKimiCron("5/20 * * * *").minutes]).toEqual([5, 25, 45]);
    for (const bad of ["", "* * * *", "* * * * * *", "60 * * * *", "*/0 * * * *", "5-1 * * * *", "a * * * *", "1,,2 * * * *", "/5 * * * *", "* * 0 * *", "-1 * * * *"]) {
      expect(() => parseKimiCron(bad), bad).toThrow();
    }
  });

  test("the next run is the first matching local minute after the base time", () => {
    expect(nextKimiCronRun(parseKimiCron("* * * * *"), local(2026, 12, 13, 10, 0, 30))).toBe(local(2026, 12, 13, 10, 1));
    // An exact minute is not its own next run.
    expect(nextKimiCronRun(parseKimiCron("0 10 * * *"), local(2026, 12, 13, 10, 0))).toBe(local(2026, 12, 14, 10, 0));
    expect(nextKimiCronRun(parseKimiCron("30 8 1 1 *"), local(2026, 12, 13, 10, 0))).toBe(local(2027, 1, 1, 8, 30));
    // Day-of-month and day-of-week both restricted: either matches. 2026-12-13 is a Sunday.
    expect(nextKimiCronRun(parseKimiCron("0 0 20 * 1"), local(2026, 12, 13, 10, 0))).toBe(local(2026, 12, 14, 0, 0));
    // No 30 February inside the search bound.
    expect(nextKimiCronRun(parseKimiCron("0 0 30 2 *"), local(2026, 12, 13, 10, 0))).toBeNull();
  });

  test("the next fire time is the earliest over the tasks, from the creation time or the cursor", () => {
    const created = local(2026, 12, 13, 10, 0, 20);
    const task = (extra: Partial<KimiCronTask>): KimiCronTask => ({ id: "00000000", cron: "* * * * *", createdAt: created, ...extra });
    expect(kimiCronNextFire([], created, true)).toBeNull();
    expect(kimiCronNextFire([task({})], created, true)).toBe(local(2026, 12, 13, 10, 1));
    // A cursor after the creation time moves the base; one in the future is ignored.
    expect(kimiCronNextFire([task({ lastFiredAt: local(2026, 12, 13, 10, 5) })], local(2026, 12, 13, 10, 5, 1), true)).toBe(local(2026, 12, 13, 10, 6));
    expect(kimiCronNextFire([task({ lastFiredAt: local(2026, 12, 13, 11, 0) })], created, true)).toBe(local(2026, 12, 13, 10, 1));
    // The earliest task wins; an expression that does not parse or never fires is skipped.
    expect(kimiCronNextFire([task({ cron: "0 12 * * *" }), task({ id: "b", cron: "30 10 * * *" }), task({ id: "c", cron: "bad" }), task({ id: "d", cron: "0 0 30 2 *" })],
      created, true)).toBe(local(2026, 12, 13, 10, 30));
    expect(kimiCronNextFire([task({ cron: "bad" })], created, true)).toBeNull();
  });

  test("jitter is a fixed fraction of the task id: later for a recurring task, earlier for a one-shot on the hour", () => {
    const created = local(2026, 12, 13, 10, 0, 20);
    // Id 80000000 is the fraction one half.
    const recurring: KimiCronTask = { id: "80000000", cron: "* * * * *", createdAt: created };
    // A one-minute period: a tenth of it is 6 s, and half of that is 3 s.
    expect(kimiCronNextFire([recurring], created, false)).toBe(local(2026, 12, 13, 10, 1, 3));
    // An hourly task: a tenth of the period is 6 min, under the 15 min bound; half is 3 min.
    expect(kimiCronNextFire([{ ...recurring, cron: "0 * * * *" }], created, false)).toBe(local(2026, 12, 13, 11, 3));
    // A daily task reaches the 15 min bound: half is 7.5 min.
    expect(kimiCronNextFire([{ ...recurring, cron: "0 12 * * *" }], created, false)).toBe(local(2026, 12, 13, 12, 7, 30));
    const once: KimiCronTask = { ...recurring, recurring: false };
    // A one-shot on the hour moves up to 90 s earlier: half is 45 s.
    expect(kimiCronNextFire([{ ...once, cron: "0 11 * * *" }], created, false)).toBe(local(2026, 12, 13, 10, 59, 15));
    // Off the hour and half hour it does not move, and it never moves before its creation.
    expect(kimiCronNextFire([{ ...once, cron: "7 11 * * *" }], created, false)).toBe(local(2026, 12, 13, 11, 7));
    expect(kimiCronNextFire([{ ...once, cron: "30 10 * * *", createdAt: local(2026, 12, 13, 10, 29, 50) }], created, false)).toBe(local(2026, 12, 13, 10, 30));
    // A non-hex id hashes to a fraction below one.
    const hashed = kimiCronNextFire([{ ...recurring, id: "01JABCDEFGHJKMNPQRSTVWXYZ0" }], created, false)!;
    expect(hashed).toBeGreaterThanOrEqual(local(2026, 12, 13, 10, 1));
    expect(hashed).toBeLessThan(local(2026, 12, 13, 10, 1, 6));
  });

  test("the wire log's cron records are the task list", () => {
    const tasks = new Map<string, KimiCronTask>();
    applyKimiCronRow(tasks, { type: "cron.add", task: { id: "a", cron: "* * * * *", prompt: "p", createdAt: 5, recurring: false } });
    applyKimiCronRow(tasks, { type: "cron.add", task: { id: "b", cron: "0 * * * *", prompt: "p", createdAt: 6 } });
    applyKimiCronRow(tasks, { type: "cron.add", task: { id: 7, cron: "0 * * * *" } });
    applyKimiCronRow(tasks, { type: "cron.cursor", id: "b", lastFiredAt: 60 });
    applyKimiCronRow(tasks, { type: "cron.cursor", id: "missing", lastFiredAt: 60 });
    expect([...tasks.values()]).toEqual([{ id: "a", cron: "* * * * *", createdAt: 5, recurring: false }, { id: "b", cron: "0 * * * *", createdAt: 6, lastFiredAt: 60 }]);
    applyKimiCronRow(tasks, { type: "cron.delete", ids: ["a", 3] });
    expect([...tasks.keys()]).toEqual(["b"]);
    applyKimiCronRow(tasks, { type: "forked", agentId: "x" });
    expect(tasks.size).toBe(0);
  });

  test("KIMI_CRON_NO_JITTER=1 is read into the print policy", () => {
    const scratch = join(import.meta.dir, "../scratch");
    mkdirSync(scratch, { recursive: true });
    const dir = mkdtempSync(join(scratch, "kimi-cron-policy-"));
    try {
      expect(kimiPrintPolicy(dir, {}).cronNoJitter).toBe(false);
      expect(kimiPrintPolicy(dir, { KIMI_CRON_NO_JITTER: "1" }).cronNoJitter).toBe(true);
      expect(kimiPrintPolicy(dir, { KIMI_CRON_NO_JITTER: "true" }).cronNoJitter).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("kimi ACP cron wait", () => {
  const home = () => {
    const scratch = join(import.meta.dir, "../scratch");
    mkdirSync(scratch, { recursive: true });
    const dir = mkdtempSync(join(scratch, "kimi-acp-cron-"));
    mkdirSync(join(dir, ".kimi-code"));
    return dir;
  };
  const wireOf = (dir: string) => join(dir, ".kimi-code", "sessions", "w", KIMI_STREAM_SESSION, "agents", "main", "wire.jsonl");
  const lines = (records: unknown[]) => records.map((record) => JSON.stringify(record) + "\n").join("");
  const first = [
    { type: "turn.prompt", agentId: "main", turnId: 0, origin: { kind: "user" } },
    { type: "context.append_loop_event", agentId: "main", event: { type: "content.part", turnId: "0", step: 1, part: { type: "text", text: "scheduled" } } },
  ];
  const ended = (turnId: number) => ({ type: "turn.ended", agentId: "main", turnId, reason: "completed" });
  const fired = [
    { type: "turn.prompt", agentId: "main", turnId: 1, trigger: "notify", origin: { kind: "cron_job", jobId: "a" } },
    { type: "context.append_loop_event", agentId: "main", event: { type: "content.part", turnId: "1", step: 1, part: { type: "text", text: "fired" } } },
  ];
  const settle = (dir: string, records: unknown[], graceMs: number, ceilingMs = 2 ** 31 - 1) => {
    mkdirSync(join(wireOf(dir), ".."), { recursive: true });
    writeFileSync(wireOf(dir), lines(records));
    const policy = { mode: "steer" as const, ceilingMs, maxTurns: 100_000, cronNoJitter: true, cronGraceMs: graceMs };
    const started = Date.now();
    return new Promise<{ result: KimiAcpSettleResult; ms: number }>((resolve) => {
      settleKimiAcpSession(join(dir, ".kimi-code"), KIMI_STREAM_SESSION, policy, (result) => resolve({ result, ms: Date.now() - started }), 20);
    });
  };

  test("the state lists the scheduled tasks; a deleted one is gone", () => {
    const dir = home();
    try {
      mkdirSync(join(wireOf(dir), ".."), { recursive: true });
      const add = { type: "cron.add", agentId: "main", task: { id: "a", cron: "* * * * *", prompt: "p", createdAt: 1000, recurring: false } };
      writeFileSync(wireOf(dir), lines([...first, add, ended(0)]));
      expect(kimiAcpSessionState(wireOf(dir)).cron).toEqual([{ id: "a", cron: "* * * * *", createdAt: 1000, recurring: false }]);
      appendFileSync(wireOf(dir), lines([{ type: "cron.delete", agentId: "main", ids: ["a"] }]));
      expect(kimiAcpSessionState(wireOf(dir)).cron).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a session with a one-shot task waits for its fire and reports the fired turn's text", async () => {
    const dir = home();
    try {
      // Created two minutes ago: the fire time is already due, as it is when the tick is about to deliver it.
      const add = { type: "cron.add", agentId: "main", task: { id: "a", cron: "* * * * *", prompt: "p", createdAt: Date.now() - 120_000, recurring: false } };
      const pending = settle(dir, [...first, add, ended(0)], 2_000);
      // Kimi's own tick fires the task while stdin stays open: the turn, then the task's removal.
      setTimeout(() => appendFileSync(wireOf(dir), lines(fired)), 300);
      setTimeout(() => appendFileSync(wireOf(dir), lines([ended(1), { type: "cron.delete", agentId: "main", ids: ["a"] }])), 600);
      const done = await pending;
      expect(done.result).toEqual({ texts: ["fired"] });
      expect(done.ms).toBeGreaterThanOrEqual(550);
      expect(done.ms).toBeLessThan(2_000);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a fire time that stays in the past ends the cron wait with a warning, as print mode's wedge rule does", async () => {
    const dir = home();
    try {
      const add = { type: "cron.add", agentId: "main", task: { id: "a", cron: "* * * * *", prompt: "p", createdAt: Date.now() - 120_000 } };
      const done = await settle(dir, [...first, add, ended(0)], 150);
      expect(done.result.failure).toBeUndefined();
      expect(done.result.warning).toContain("the cron tick is not running");
      expect(done.result.texts).toEqual([]);
      // One grace for the past fire time, then the same time again ends the wait.
      expect(done.ms).toBeGreaterThanOrEqual(150);
      expect(done.ms).toBeLessThan(2_000);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a session with no task, or with a task that never fires, does not wait", async () => {
    const dir = home();
    try {
      const never = { type: "cron.add", agentId: "main", task: { id: "a", cron: "0 0 30 2 *", prompt: "p", createdAt: Date.now() } };
      const done = await settle(dir, [...first, never, ended(0)], 5_000);
      expect(done.result).toEqual({ texts: [] });
      expect(done.ms).toBeLessThan(1_000);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a task due in the future holds the session, with no ceiling, until its turn ends", async () => {
    const dir = home();
    try {
      // The next minute boundary is up to 60 s away: the wait must outlast the 50 ms steer ceiling.
      const add = { type: "cron.add", agentId: "main", task: { id: "a", cron: "* * * * *", prompt: "p", createdAt: Date.now(), recurring: false } };
      const pending = settle(dir, [...first, add, ended(0)], 5_000, 50);
      setTimeout(() => appendFileSync(wireOf(dir), lines([...fired, ended(1), { type: "cron.delete", agentId: "main", ids: ["a"] }])), 400);
      const done = await pending;
      // The cron wait ran past the 50 ms ceiling; once no task is left, the ceiling ends the session as it does in print mode.
      expect(done.result.texts).toEqual(["fired"]);
      expect(done.result.warning).toContain("ceiling reached");
      expect(done.ms).toBeGreaterThanOrEqual(380);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a cron-fired turn's reply is printed once: chunks the server sends after the prompt's response are not counted", async () => {
    const dir = home();
    try {
      mkdirSync(join(wireOf(dir), ".."), { recursive: true });
      // The live shape (Kimi 2.10.0): the task is deleted, then its turn is prompted.
      writeFileSync(wireOf(dir), lines([...first, ended(0), { type: "cron.delete", ids: ["a"] }, fired[0]]));
      const policy = { mode: "steer" as const, ceilingMs: 2 ** 31 - 1, maxTurns: 100_000 };
      const run = new KimiAcpRun("p", undefined, 5_000, { kimiHome: join(dir, ".kimi-code"), policy, pollMs: 20 });
      const sent: Array<{ id: number; method: string }> = [];
      const closed = new Promise<void>((resolve) => run.start((line) => sent.push(JSON.parse(line)), resolve, () => {}, dir));
      const reply = (result: unknown) => run.push(JSON.stringify({ jsonrpc: "2.0", id: sent[sent.length - 1]!.id, result }) + "\n");
      const chunk = (text: string) => run.push(JSON.stringify({ jsonrpc: "2.0", method: "session/update",
        params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } }) + "\n");
      reply({}); reply({ sessionId: KIMI_STREAM_SESSION }); reply({});
      expect(sent[sent.length - 1]!.method).toBe("session/prompt");
      chunk("scheduled");
      reply({ stopReason: "end_turn" });
      // The cron fire's turn: the server sends its text as a chunk and writes it to the wire log.
      chunk("fired");
      appendFileSync(wireOf(dir), lines([fired[1], ended(1)]));
      await closed;
      const printed = run.finish().trim().split("\n").map((line) => JSON.parse(line));
      expect(printed.filter((line) => line.role === "assistant").map((line) => line.content)).toEqual(["scheduled", "fired"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
