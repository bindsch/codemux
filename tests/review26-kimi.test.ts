import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KimiAcpEvidenceReader } from "../src/experiment-kimi-acp-reader.js";
import { KimiAcpRun } from "../src/kimi-acp-run.js";
import { KimiAgentLogError, kimiAcpSessionState, settleKimiAcpSession, type KimiAcpSettleResult } from "../src/kimi-acp-settle.js";
import { KIMI_STREAM_SESSION } from "./fixtures/kimi-stream.js";

// Review 26, correctness findings 2, 4 and 10: the Kimi runs carried over `kimi acp`.
type Entry = Record<string, unknown>;
const SESSION = KIMI_STREAM_SESSION;
const update = (fields: Entry) => ({ jsonrpc: "2.0", method: "session/update", params: { sessionId: SESSION, update: fields } });
const lines = (records: unknown[]) => records.map((record) => JSON.stringify(record) + "\n").join("");
const POLICY = { mode: "steer" as const, ceilingMs: 2 ** 31 - 1, maxTurns: 100_000 };

function home(): { dir: string; kimiHome: string; agents: string } {
  const scratch = join(import.meta.dir, "../scratch");
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "review26-kimi-"));
  const kimiHome = join(dir, ".kimi-code");
  const agents = join(kimiHome, "sessions", "w", SESSION, "agents");
  mkdirSync(join(agents, "main"), { recursive: true });
  return { dir, kimiHome, agents };
}

describe("review 26: the ACP evidence reader's steps", () => {
  const call = (id: string) => update({ sessionUpdate: "tool_call", toolCallId: `0:${id}`, status: "pending" });
  const input = (id: string) => update({ sessionUpdate: "tool_call_update", toolCallId: `0:${id}`, status: "in_progress", rawInput: { n: id } });
  const result = (id: string) => update({ sessionUpdate: "tool_call_update", toolCallId: `0:${id}`, status: "completed", rawOutput: `out-${id}` });
  const assistants = (reader: KimiAcpEvidenceReader) => reader.frames(() => "mcp__experiment__lookup")
    .filter((frame) => frame.role === "assistant")
    .map((frame) => ({ text: frame.content ?? "", callIds: ((frame.tool_calls ?? []) as { id: string }[]).map((entry) => entry.id) }));

  // Finding 2: two steps that each call a tool and print no text were one
  // frame `[a, b]`, and the evidence check then refused the run.
  test("a call that follows a result starts a new step, with no text between them", () => {
    const reader = new KimiAcpEvidenceReader();
    for (const message of [call("a"), input("a"), result("a"), call("b"), input("b"), result("b")]) reader.accept(message);
    reader.accept(update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } }));
    reader.accept({ jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } });
    expect(assistants(reader)).toEqual([{ text: "", callIds: ["a"] }, { text: "", callIds: ["b"] }, { text: "Done", callIds: [] }]);
  });

  test("thinking after a result also ends the step, and the calls of one response stay one step", () => {
    const reader = new KimiAcpEvidenceReader();
    for (const message of [call("a"), call("b"), input("a"), input("b"), result("a"), result("b"),
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hm" } }), call("c"), result("c")]) reader.accept(message);
    expect(assistants(reader)).toEqual([{ text: "", callIds: ["a", "b"] }, { text: "", callIds: ["c"] }]);
  });
});

describe("review 26: another agent's wire log that cannot be read", () => {
  const FIRST_TURN = [{ type: "turn.prompt", turnId: 0 }, { type: "turn.ended", turnId: 0, reason: "completed" }];

  // Finding 4: the log was skipped, so its running task was not counted.
  test("an oversized subagent log fails the read; an agent directory with no log is no state", () => {
    const { dir, agents } = home();
    try {
      const main = join(agents, "main", "wire.jsonl");
      writeFileSync(main, lines(FIRST_TURN));
      mkdirSync(join(agents, "sub-0"));
      expect(kimiAcpSessionState(main, 4096)).toMatchObject({ pending: 0 });
      mkdirSync(join(agents, "sub-1"));
      writeFileSync(join(agents, "sub-1", "wire.jsonl"),
        lines([{ type: "task.started", info: { taskId: "t1", pid: process.pid } }, { type: "pad", text: "x".repeat(8192) }]));
      expect(() => kimiAcpSessionState(main, 4096)).toThrow(KimiAgentLogError);
      expect(kimiAcpSessionState(main)).toMatchObject({ pending: 1, pids: [process.pid] });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the wait ends as a failure, also when no read ever succeeded", async () => {
    const { dir, kimiHome, agents } = home();
    try {
      writeFileSync(join(agents, "main", "wire.jsonl"), lines(FIRST_TURN));
      mkdirSync(join(agents, "sub-1"));
      // A link is refused by the reader, like any log it cannot read.
      writeFileSync(join(dir, "elsewhere.jsonl"), lines([{ type: "task.started", info: { taskId: "t1" } }]));
      symlinkSync(join(dir, "elsewhere.jsonl"), join(agents, "sub-1", "wire.jsonl"));
      const result = await new Promise<KimiAcpSettleResult>((resolve) => {
        settleKimiAcpSession(kimiHome, SESSION, POLICY, resolve, 10, undefined, undefined, 60);
      });
      expect(result.failure).toContain("kimi acp session log could not be read");
      expect(result.texts).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("review 26: a carried Kimi run that times out while the session is held open", () => {
  const part = (turnId: string, text: string) =>
    ({ type: "context.append_loop_event", event: { type: "content.part", turnId, step: 1, part: { type: "text", text } } });

  // Finding 10: finish() stopped the wait without reading the log, so the
  // text of a steered turn that had completed was dropped.
  test("the text of later turns that completed is kept; a turn still running adds none", () => {
    const { dir, kimiHome, agents } = home();
    try {
      writeFileSync(join(agents, "main", "wire.jsonl"), lines([
        { type: "turn.prompt", turnId: 0 }, part("0", "first"), { type: "turn.ended", turnId: 0, reason: "completed" },
        { type: "turn.prompt", turnId: 1, origin: { kind: "task" } }, part("1", "after"), { type: "turn.ended", turnId: 1, reason: "completed" },
        { type: "turn.prompt", turnId: 2, origin: { kind: "task" } }, part("2", "partial"),
      ]));
      let ended = 0;
      const sink = new KimiAcpRun("p", undefined, 60_000, { kimiHome, policy: POLICY, pollMs: 10_000 });
      sink.start(() => {}, () => { ended++; }, () => {});
      const reply = (id: number, result: Entry) => sink.push(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
      reply(1, {}); reply(2, { sessionId: SESSION }); reply(3, {});
      sink.push(JSON.stringify(update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first" } })) + "\n");
      reply(4, { stopReason: "end_turn" });
      // Turn 2 is active, so the session is still held open.
      expect(ended).toBe(0);
      const printed = sink.finish({ timedOut: true }).trim().split("\n").map((line) => JSON.parse(line) as Entry);
      expect(printed).toEqual([{ role: "assistant", content: "first" }, { role: "assistant", content: "after" }]);
      // A second finish reads nothing again.
      expect(sink.finish({ timedOut: true }).trim().split("\n")).toHaveLength(2);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
