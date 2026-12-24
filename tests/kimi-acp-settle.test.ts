import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { kimiAcpSessionState, settleKimiAcpSession, type KimiAcpSettleResult } from "../src/kimi-acp-settle.js";
import { KIMI_STREAM_SESSION } from "./fixtures/kimi-stream.js";

// What follows the first turn of a Kimi run over `kimi acp`: the session
// state read from the wire logs, and the wait print mode would have made.
describe("kimi ACP background wait", () => {
  const home = () => {
    const scratch = join(import.meta.dir, "../scratch");
    mkdirSync(scratch, { recursive: true });
    const dir = mkdtempSync(join(scratch, "kimi-acp-settle-"));
    mkdirSync(join(dir, ".kimi-code"));
    return dir;
  };

  test("the session state counts tasks over every agent and reads goals and steered text from the main log", () => {
    const dir = home();
    try {
      const agents = join(dir, "sessions", "w", "session_x", "agents");
      const write = (agent: string, records: unknown[], tail = "") => {
        mkdirSync(join(agents, agent), { recursive: true });
        writeFileSync(join(agents, agent, "wire.jsonl"), records.map((record) => JSON.stringify(record) + "\n").join("") + tail);
      };
      write("sub-1", [{ type: "task.started", info: { taskId: "t1" } }, { type: "turn.ended", turnId: 0, reason: "failed" }]);
      write("main", [
        { type: "turn.prompt", turnId: 0 }, { type: "task.started", info: { taskId: "t1" } }, { type: "task.started", info: { taskId: "t2" } },
        { type: "context.append_loop_event", event: { type: "content.part", turnId: "0", step: 1, part: { type: "text", text: "first" } } },
        { type: "turn.ended", turnId: 0, reason: "completed" }, { type: "task.terminated", info: { taskId: "t2" } },
        { type: "goal.create", goalId: "g" }, { type: "turn.prompt", turnId: 1 },
      ], '{"type":"turn.ended","turnId":1');
      const state = kimiAcpSessionState(join(agents, "main", "wire.jsonl"));
      // The unterminated last line is not a record yet; a subagent's turns are not main turns.
      expect(state.ended).toEqual([{ turnId: 0, reason: "completed" }]);
      expect(state.turnActive).toBe(true);
      expect(state.pending).toBe(2);
      expect(state.pids).toEqual([]);
      expect(state.goalActive).toBe(true);
      expect(state.texts).toEqual([{ turnId: "0", text: "first" }]);
      write("main", [{ type: "goal.create", goalId: "g" }, { type: "goal.update", status: "complete" }]);
      expect(kimiAcpSessionState(join(agents, "main", "wire.jsonl")).goalActive).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  // The main-agent record sequence of that live session (Kimi 2.7.2), with
  // prompt and reply text replaced and unrelated record types left out.
  const LIVE_SEQUENCE: Record<string, unknown>[] = [
    { type: "metadata", protocol_version: "1.5" },
    { type: "permission.set_mode", agentId: "main", mode: "auto" },
    { type: "turn.prompt", agentId: "main", turnId: 0, trigger: "normal", origin: { kind: "user" }, input: [{ type: "text", text: "p" }] },
    { type: "context.append_loop_event", agentId: "main", event: { type: "step.begin", turnId: "0", step: 1 } },
    { type: "context.append_loop_event", agentId: "main", event: { type: "content.part", turnId: "0", step: 1, part: { type: "think", think: "t" } } },
    { type: "context.append_loop_event", agentId: "main", event: { type: "tool.call", turnId: "0", step: 1 } },
    { type: "task.started", agentId: "main", info: { taskId: "bash-w5a7q0kn", status: "running", detached: true, kind: "process", pid: 2 ** 22 + 1 } },
    { type: "context.append_loop_event", agentId: "main", event: { type: "tool.result" } },
    { type: "context.append_loop_event", agentId: "main", event: { type: "step.end", turnId: "0", step: 1 } },
    { type: "context.append_loop_event", agentId: "main", event: { type: "step.begin", turnId: "0", step: 2 } },
    { type: "context.append_loop_event", agentId: "main", event: { type: "content.part", turnId: "0", step: 2, part: { type: "text", text: "first" } } },
    { type: "context.append_loop_event", agentId: "main", event: { type: "step.end", turnId: "0", step: 2 } },
    { type: "turn.ended", agentId: "main", turnId: 0, reason: "completed", durationMs: 1 },
    { type: "prompt.completed", agentId: "main", reason: "completed" },
    { type: "task.terminated", agentId: "main", info: { taskId: "bash-w5a7q0kn", status: "completed", detached: true, kind: "process", pid: 2 ** 22 + 1 } },
    { type: "turn.prompt", agentId: "main", turnId: 1, trigger: "notify", origin: { kind: "task" }, input: [] },
    { type: "context.append_loop_event", agentId: "main", event: { type: "step.begin", turnId: "1", step: 1 } },
    { type: "context.append_loop_event", agentId: "main", event: { type: "content.part", turnId: "1", step: 1, part: { type: "text", text: "after" } } },
    { type: "context.append_loop_event", agentId: "main", event: { type: "step.end", turnId: "1", step: 1 } },
    { type: "turn.ended", agentId: "main", turnId: 1, reason: "completed", durationMs: 1 },
    { type: "prompt.completed", agentId: "main", reason: "completed" },
  ];
  const settle = (dir: string, records: unknown[], stallMs?: number) => {
    const wire = join(dir, ".kimi-code", "sessions", "w", KIMI_STREAM_SESSION, "agents", "main", "wire.jsonl");
    mkdirSync(join(wire, ".."), { recursive: true });
    writeFileSync(wire, records.map((record) => JSON.stringify(record) + "\n").join(""));
    const policy = { mode: "steer" as const, ceilingMs: 2 ** 31 - 1, maxTurns: 100_000 };
    return new Promise<{ result: KimiAcpSettleResult; ms: number }>((resolve) => {
      const started = Date.now();
      settleKimiAcpSession(join(dir, ".kimi-code"), KIMI_STREAM_SESSION, policy, (result) => resolve({ result, ms: Date.now() - started }), 20, stallMs);
    });
  };

  test("the live record sequence of a finished background run settles at once, at every point where work is pending it waits", async () => {
    const dir = home();
    try {
      const wire = join(dir, ".kimi-code", "sessions", "w", KIMI_STREAM_SESSION, "agents", "main", "wire.jsonl");
      const done = await settle(dir, LIVE_SEQUENCE);
      expect(done.result).toEqual({ texts: ["after"] });
      expect(done.ms).toBeLessThan(1000);
      expect(kimiAcpSessionState(wire)).toMatchObject({ turnActive: false, pending: 0, pids: [], goalActive: false,
        ended: [{ turnId: 0, reason: "completed" }, { turnId: 1, reason: "completed" }] });
      // After the first turn the task is pending; after its end the steered turn is active.
      writeFileSync(wire, LIVE_SEQUENCE.slice(0, 14).map((record) => JSON.stringify(record) + "\n").join(""));
      expect(kimiAcpSessionState(wire)).toMatchObject({ turnActive: false, pending: 1, pids: [2 ** 22 + 1] });
      writeFileSync(wire, LIVE_SEQUENCE.slice(0, 16).map((record) => JSON.stringify(record) + "\n").join(""));
      expect(kimiAcpSessionState(wire)).toMatchObject({ turnActive: true, pending: 0 });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test.each([
    ["a task with no task.terminated and no live process", 14],
    ["a steered turn with no turn.ended", 16],
  ])("a record that never comes cannot hold the run: %s", async (_name, cut) => {
    const dir = home();
    try {
      const stalled = await settle(dir, LIVE_SEQUENCE.slice(0, cut), 200);
      expect(stalled.result.warning).toContain("wrote nothing for 0s with work still recorded as pending");
      expect(stalled.result.failure).toBeUndefined();
      expect(stalled.ms).toBeGreaterThanOrEqual(200);
      expect(stalled.ms).toBeLessThan(3000);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a pending task whose process is alive is waited for past the stall bound", async () => {
    const dir = home();
    try {
      const records = LIVE_SEQUENCE.slice(0, 14).map((record) => record.type === "task.started"
        ? { ...record, info: { ...(record.info as object), pid: process.pid } } : record);
      const wire = join(dir, ".kimi-code", "sessions", "w", KIMI_STREAM_SESSION, "agents", "main", "wire.jsonl");
      setTimeout(() => writeFileSync(wire, LIVE_SEQUENCE.map((record) => JSON.stringify(record) + "\n").join("")), 600);
      const waited = await settle(dir, records, 100);
      expect(waited.result).toEqual({ texts: ["after"] });
      expect(waited.ms).toBeGreaterThanOrEqual(600);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  // Review 15, finding 1. A read that failed after the first one used to
  // count as "no log": five seconds after the start the session ended as a
  // success without the steered turns' text.
  const lines = (records: unknown[]) => records.map((record) => JSON.stringify(record) + "\n").join("");
  const pendingWithLiveTask = LIVE_SEQUENCE.slice(0, 14).map((record) => record.type === "task.started"
    ? { ...record, info: { ...(record.info as object), pid: process.pid } } : record);
  const settleWithRetry = (dir: string, readRetryMs: number) => {
    const wire = join(dir, ".kimi-code", "sessions", "w", KIMI_STREAM_SESSION, "agents", "main", "wire.jsonl");
    mkdirSync(join(wire, ".."), { recursive: true });
    writeFileSync(wire, lines(pendingWithLiveTask));
    const policy = { mode: "steer" as const, ceilingMs: 2 ** 31 - 1, maxTurns: 100_000 };
    const started = Date.now();
    const done = new Promise<{ result: KimiAcpSettleResult; ms: number }>((resolve) => {
      settleKimiAcpSession(join(dir, ".kimi-code"), KIMI_STREAM_SESSION, policy, (result) => resolve({ result, ms: Date.now() - started }), 20, undefined, undefined, readRetryMs);
    });
    return { wire, done };
  };

  test("a last line cut inside a multi-byte character is left for the next read; a log over the limit is an error", () => {
    const dir = home();
    try {
      const wire = join(dir, "sessions", "w", "session_x", "agents", "main", "wire.jsonl");
      mkdirSync(join(wire, ".."), { recursive: true });
      // The unfinished last line ends with the first byte of a two-byte character.
      writeFileSync(wire, Buffer.concat([Buffer.from(lines(LIVE_SEQUENCE.slice(0, 14))), Buffer.from('{"type":"turn.prompt","text":"caf'), Buffer.from([0xc3])]));
      expect(kimiAcpSessionState(wire)).toMatchObject({ turnActive: false, pending: 1, ended: [{ turnId: 0, reason: "completed" }] });
      expect(() => kimiAcpSessionState(wire, 64)).toThrow("exceeds 64 bytes");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a log that cannot be read after it was read fails the run; it does not end it as a success", async () => {
    const dir = home();
    try {
      const { wire, done } = settleWithRetry(dir, 300);
      // A complete line that is not UTF-8: every later read fails.
      setTimeout(() => appendFileSync(wire, Buffer.from([0xff, 0x0a])), 200);
      const failed = await done;
      expect(failed.result.failure).toContain("kimi acp session log could not be read for 0s, so the end of the session is unknown");
      expect(failed.result.failure).toContain("must contain valid UTF-8");
      expect(failed.ms).toBeGreaterThanOrEqual(500);
      expect(failed.ms).toBeLessThan(4000);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a read that fails for a while is retried, and the steered turn's text is reported", async () => {
    const dir = home();
    try {
      const { wire, done } = settleWithRetry(dir, 5000);
      setTimeout(() => appendFileSync(wire, Buffer.from([0xff, 0x0a])), 200);
      setTimeout(() => writeFileSync(wire, lines(LIVE_SEQUENCE)), 800);
      const settled = await done;
      expect(settled.result).toEqual({ texts: ["after"] });
      expect(settled.ms).toBeGreaterThanOrEqual(800);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
