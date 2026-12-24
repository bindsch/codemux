// The reporting cells of the --result-json envelope: the common answer
// field, the session id, the truncation signal, Aider's token fields, and
// Copilot under a network-denied sandbox. One test per cell and harness.
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { CopilotAdapter } from "../src/adapters/copilot.js";
import { kimiWireLengthStop } from "../src/kimi-wire-log.js";
import { withMeterReading } from "../src/provider-meter/launch.js";
import type { MeterRecord, MeterSummary } from "../src/provider-meter/records.js";
import { fillTokenCounts, meterLengthStop, meterTokenCounts } from "../src/provider-meter/usage-fill.js";
import { ResponseReading } from "../src/provider-meter/wire.js";
import { COMMON_ANSWER_FIELD, withCommonAnswerField } from "../src/result-envelope/common-answer.js";
import { nativeRunId } from "../src/result-envelope/common.js";
import { copilotResult, parseCopilotResultEnvelope } from "../src/result-envelope/copilot.js";
import { RESULT_ANSWER_FIELD } from "../src/result-envelope/index.js";
import { parsePiResultEnvelope } from "../src/result-envelope/pi.js";
import { openhandsResult } from "../src/result-envelope/openhands.js";
import { claudeFamilyResult } from "../src/result-envelope/claude.js";
import type { AgentId, RunResult } from "../src/types.js";

const ok = (stdout: string): RunResult => ({ stdout, stderr: "", exitCode: 0, success: true });
const scratch = fs.mkdtempSync(join(os.tmpdir(), "envelope-cells-"));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const record = (fields: Partial<MeterRecord>): MeterRecord => ({
  path: "/v1/chat/completions", wire: "openai-chat", status: 200, requestedModel: "m", servedModel: "m",
  usage: { input: 5, cacheRead: 2, cacheWrite: 1, output: 3, reportedCostUsd: null, priceKnown: false },
  costUsd: null, refused: null, loweredOutputCap: false, complete: true, ...fields,
});
const summary = (records: MeterRecord[], fields: Partial<MeterSummary> = {}): MeterSummary => ({
  records, servedModel: "m", spentUsd: 0, stop: null, contextRefusals: 0, ...fields,
});

describe("run.result-json.common-answer-field", () => {
  const others = (Object.keys(RESULT_ANSWER_FIELD) as AgentId[]).filter((agent) => RESULT_ANSWER_FIELD[agent] !== COMMON_ANSWER_FIELD);
  test("ten harnesses name their answer field differently", () => {
    expect(others.sort()).toEqual(["agy", "aider", "cline", "copilot", "gemini", "goose", "kimi", "opencode", "openhands", "pi"]);
  });
  for (const agent of others) test(`${agent}: result follows the harness's own field with the same value`, () => {
    const native = RESULT_ANSWER_FIELD[agent]!;
    const stdout = `${JSON.stringify({ [native]: "the answer", usage: {}, codemux: { agent } })}\n`;
    const out = withCommonAnswerField(ok(stdout), { agent, prompt: "p", resultJson: true });
    const envelope = JSON.parse(out.stdout) as Record<string, unknown>;
    expect(Object.keys(envelope).slice(0, 2)).toEqual([native, COMMON_ANSWER_FIELD]);
    expect(envelope[COMMON_ANSWER_FIELD]).toBe("the answer");
    expect(envelope[native]).toBe("the answer");
    const failed = withCommonAnswerField(ok(`${JSON.stringify({ [native]: null, codemux: {} })}\n`), { agent, prompt: "p", resultJson: true });
    expect(JSON.parse(failed.stdout)).toEqual({ [native]: null, result: null, codemux: {} });
  });
  test("a harness's own result field is never replaced, and a plain run is not touched", () => {
    const own = `${JSON.stringify({ reply: "a", result: "b" })}\n`;
    expect(withCommonAnswerField(ok(own), { agent: "kimi", prompt: "p", resultJson: true }).stdout).toBe(own);
    expect(withCommonAnswerField(ok("{\"reply\":\"a\"}\n"), { agent: "kimi", prompt: "p" }).stdout).toBe("{\"reply\":\"a\"}\n");
    const claude = "{\"result\":\"a\"}\n";
    expect(withCommonAnswerField(ok(claude), { agent: "claude", prompt: "p", resultJson: true }).stdout).toBe(claude);
  });
});

describe("run.result-json.session-id", () => {
  test("a native id is a non-empty string, anything else is null", () => {
    expect(nativeRunId("ses_1")).toBe("ses_1");
    for (const value of ["", undefined, null, 7, {}]) expect(nativeRunId(value)).toBeNull();
  });
  test("zai: the result frame's session_id is the block's", () => {
    const frame = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "OK", session_id: "3b535368-0000-4000-8000-000000000001" });
    const out = claudeFamilyResult(ok(frame), { agent: "zai", prompt: "p", resultJson: true }, "zai");
    expect(JSON.parse(out.stdout).codemux.session_id).toBe("3b535368-0000-4000-8000-000000000001");
  });
  test("openhands: the conversation id the run prints is the block's session id", () => {
    const wire = [
      JSON.stringify({ kind: "MessageEvent", source: "user", llm_message: { content: [{ type: "text", text: "p" }] } }),
      JSON.stringify({ kind: "MessageEvent", source: "agent", llm_message: { content: [{ type: "text", text: "OK" }] } }),
      "Conversation ID: 0123456789abcdef0123456789abcdef",
    ].join("\n");
    const out = openhandsResult(ok(wire), { agent: "openhands", prompt: "p", resultJson: true });
    expect(JSON.parse(out.stdout).codemux.session_id).toBe("0123456789abcdef0123456789abcdef");
  });
  test("pi: the session header's id is the run's session id", () => {
    const lines = [
      { type: "session", version: 3, id: "01a2a2c4-0d8c-7288-95a8-bfbb3515b3c8", cwd: "/w" },
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "OK" }], stopReason: "stop",
        usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 6, cost: { total: 0 } } } },
      { type: "agent_end", messages: [] },
    ];
    const parsed = parsePiResultEnvelope(lines.map((line) => JSON.stringify(line)).join("\n"));
    expect(parsed?.sessionId).toBe("01a2a2c4-0d8c-7288-95a8-bfbb3515b3c8");
    expect(parsePiResultEnvelope(JSON.stringify(lines[1]))?.sessionId ?? null).toBeNull();
  });
});

describe("run.answer-complete.truncation-signal", () => {
  const copilotWire = (finishReason: string): string => [
    { type: "user.message", data: { content: "p" } },
    { type: "assistant.usage", data: { model: "m", finishReason, inputTokens: 5, outputTokens: 1 } },
    { type: "assistant.message", data: { content: "PARTIAL", toolRequests: [] } },
    { type: "result", sessionId: "s1", exitCode: 0 },
  ].map((line) => JSON.stringify(line)).join("\n");
  test("copilot: a length finishReason on the last call sets truncated and prints the notice", () => {
    expect(parseCopilotResultEnvelope(copilotWire("length"))?.transcript.truncated).toBe(true);
    expect(parseCopilotResultEnvelope(copilotWire("stop"))?.transcript.truncated).toBe(false);
    const out = copilotResult(ok(copilotWire("length")), { agent: "copilot", prompt: "p", resultJson: true });
    expect(JSON.parse(out.stdout).codemux.truncated).toBe(true);
    expect(out.stderr).toContain("copilot reported a max-tokens or length stop");
  });
  test("copilot: an earlier call's length stop does not mark a later complete message", () => {
    const wire = [
      { type: "assistant.usage", data: { finishReason: "length" } }, { type: "assistant.message", data: { content: "cut" } },
      { type: "assistant.usage", data: { finishReason: "stop" } }, { type: "assistant.message", data: { content: "whole" } },
      { type: "result", sessionId: "s1", exitCode: 0 },
    ].map((line) => JSON.stringify(line)).join("\n");
    expect(parseCopilotResultEnvelope(wire)?.transcript.truncated).toBe(false);
  });
  test("kimi: the wire log's last main-agent step.end names the stop", () => {
    const step = (finishReason: string, agentId = "main"): string =>
      JSON.stringify({ type: "context.append_loop_event", agentId, event: { type: "step.end", step: 1, finishReason } });
    const write = (name: string, lines: string[]): string => { const path = join(scratch, name); fs.writeFileSync(path, lines.join("\n")); return path; };
    expect(kimiWireLengthStop(write("cut.jsonl", [step("stop"), step("max_tokens")]))).toBe(true);
    expect(kimiWireLengthStop(write("whole.jsonl", [step("max_tokens"), step("stop")]))).toBe(false);
    expect(kimiWireLengthStop(write("sub.jsonl", [step("stop"), step("max_tokens", "sub-1")]))).toBe(false);
    expect(kimiWireLengthStop(write("none.jsonl", [JSON.stringify({ type: "usage.record" })]))).toBe(false);
  });
  test("the meter reads a length stop on every wire", () => {
    const reads = (value: unknown): boolean => { const reading = new ResponseReading(); reading.observe(value); return reading.lengthStop; };
    expect(reads({ choices: [{ finish_reason: "length" }] })).toBe(true);
    expect(reads({ choices: [{ finish_reason: "stop" }] })).toBe(false);
    expect(reads({ type: "message_delta", delta: { stop_reason: "max_tokens" } })).toBe(true);
    expect(reads({ type: "message", stop_reason: "end_turn" })).toBe(false);
    expect(reads({ type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } })).toBe(true);
    expect(reads({ candidates: [{ index: 0, finishReason: "MAX_TOKENS" }] })).toBe(true);
  });
  for (const agent of ["qwen", "droid"] as const) test(`${agent}: the meter's last response sets truncated on an override run`, () => {
    const cut = summary([record({}), record({ lengthStop: true })]);
    expect(meterLengthStop(agent, cut)).toBe(true);
    expect(meterLengthStop(agent, summary([record({ lengthStop: true }), record({})]))).toBe(false);
    const stdout = `${JSON.stringify({ result: "PARTIAL", codemux: { agent, served_model: null, truncated: false } })}\n`;
    const out = withMeterReading(ok(stdout), { agent, prompt: "p", resultJson: true }, cut, {});
    expect(JSON.parse(out.stdout).codemux.truncated).toBe(true);
    expect(out.stderr).toContain(`${agent} reported a max-tokens or length stop`);
  });
  test("a harness with its own stop reason is not overruled by the meter", () => {
    expect(meterLengthStop("codex", summary([record({ lengthStop: true })]))).toBe(false);
  });
});

describe("run.usage.all-token-fields", () => {
  const aiderUsage = { input_tokens: null, output_tokens: 6, cached_input_tokens: null, total_tokens: null, cost_usd: null };
  test("aider: the meter fills input, cached and total on an override run", () => {
    const read = summary([record({}), record({})]);
    expect(meterTokenCounts(read)).toEqual({ input_tokens: 10, cached_input_tokens: 6, output_tokens: 6, total_tokens: 22 });
    const stdout = `${JSON.stringify({ reply: "OK", usage: aiderUsage, codemux: { agent: "aider", served_model: null, usage: aiderUsage } })}\n`;
    const out = withMeterReading({ ...ok(stdout), usage: { ...aiderUsage } }, { agent: "aider", prompt: "p", resultJson: true }, read, {});
    const envelope = JSON.parse(out.stdout);
    for (const block of [envelope.usage, envelope.codemux.usage, out.usage]) {
      expect(block).toMatchObject({ input_tokens: 10, output_tokens: 6, cached_input_tokens: 6, total_tokens: 22 });
    }
  });
  test("an incomplete reading fills nothing", () => {
    expect(meterTokenCounts(summary([record({})], { droppedRecords: 1 }))).toBeNull();
    expect(meterTokenCounts(summary([record({ usage: null })]))).toBeNull();
    expect(meterTokenCounts(summary([record({ complete: false })]))).toBeNull();
    expect(meterTokenCounts(summary([]))).toBeNull();
  });
  test("a count the harness reported is kept, and a disagreement fills nothing", () => {
    const counts = meterTokenCounts(summary([record({})]));
    const disagrees = { ...aiderUsage, output_tokens: 99 };
    expect(fillTokenCounts(disagrees, counts)).toBe(false);
    expect(disagrees.input_tokens).toBeNull();
    const agrees = { ...aiderUsage, output_tokens: 3 };
    expect(fillTokenCounts(agrees, counts)).toBe(true);
    expect(agrees).toMatchObject({ input_tokens: 5, cached_input_tokens: 3, output_tokens: 3, total_tokens: 11 });
  });
});

describe("run.result-json.restricted-network", () => {
  for (const restricted of [{ sandboxNoNet: true }, { sandboxTrust: "untrusted" as const }]) {
    test(`copilot: --result-json is accepted with ${Object.keys(restricted)[0]}, unobserved`, () => {
      const adapter = new CopilotAdapter({});
      const context: Parameters<CopilotAdapter["prepareCopilotModelRun"]>[1] = {};
      adapter.prepareCopilotModelRun({ agent: "copilot", prompt: "p", resultJson: true, ...restricted }, context);
      expect(context.copilotModelRun).toBeUndefined();
      expect(context.copilotModelArgv).toBeUndefined();
    });
  }
});
