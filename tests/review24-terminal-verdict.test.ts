/** Review 24, findings 6 to 8: a terminal record without its verdict
 * field, or with one of the wrong type, was read as a success (Cursor
 * and Qwen without `subtype`, Copilot without `exitCode`, Droid with
 * `is_error: "true"`); Gemini dropped a severity-error event that came
 * before a successful result; OpenHands accepted a partly written error
 * frame as the end of a good answer. One table over all 16 harnesses:
 * the good stream succeeds, and every listed defect fails the run. Pure
 * parsing; no harness is started. */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { claudeFamilyRunResult } from "../src/claude-family-run.js";
import { parseGooseTranscript } from "../src/goose-answer.js";
import { parseAgyResultEnvelope } from "../src/result-envelope/agy.js";
import { parseClineResultEnvelope } from "../src/result-envelope/cline.js";
import { verdictFieldsDefect } from "../src/result-envelope/common.js";
import { copilotResult } from "../src/result-envelope/copilot.js";
import { cursorResult } from "../src/result-envelope/cursor.js";
import { droidResult } from "../src/result-envelope/droid.js";
import { geminiStreamResult } from "../src/result-envelope/gemini.js";
import { openhandsResult } from "../src/result-envelope/openhands.js";
import { piResult } from "../src/result-envelope/pi.js";
import { qwenResult } from "../src/result-envelope/qwen.js";
import { malformedFrameLine } from "../src/stream-frame-lines.js";
import { AGENT_IDS, type RunRequest, type RunResult } from "../src/types.js";

type Frame = Record<string, unknown>;
const lines = (...frames: unknown[]): string => frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n";
const ran = (stdout: string): RunResult => ({ stdout, stderr: "", exitCode: 0, success: true });
const request = (agent: string): RunRequest => ({ agent, prompt: "x", resultJson: true } as RunRequest);
const without = (frame: Frame, key: string): Frame => { const { [key]: _dropped, ...rest } = frame; return rest; };
/** A frame the harness was cut while writing: no newline, not JSON. */
const CUT = '{"type":"error","message":"provider fai';

interface Row {
  /** Whether the run succeeds on this stdout. */
  succeeds(stdout: string): boolean;
  good: string;
  /** Each defect's name and stdout; every one must fail. */
  defects: Record<string, string>;
}
/** A harness whose wire has no terminal verdict record to mutate, with the test file that covers its terminal rule. */
interface Elsewhere { why: string; coveredBy: string }

const claudeAssistant = { type: "assistant", message: { id: "m-1", content: [{ type: "text", text: "OK" }], stop_reason: "end_turn" } };
const claudeResult: Frame = { type: "result", subtype: "success", is_error: false, result: "OK", usage: { input_tokens: 1, output_tokens: 1 } };
const claudeFamily = (agent: "claude" | "zai"): Row => ({
  succeeds: (stdout) => claudeFamilyRunResult(ran(stdout), request(agent), agent, undefined, undefined).success,
  good: lines(claudeAssistant, claudeResult),
  defects: {
    // An absent verdict field is accepted on this wire: the string `result` is its success evidence (result-envelope/claude.ts).
    "is_error as a string": lines(claudeAssistant, { ...claudeResult, is_error: "false" }),
    "subtype as a number": lines(claudeAssistant, { ...claudeResult, subtype: 0 }),
    "a cut frame after the result": lines(claudeAssistant, claudeResult) + CUT,
  },
});

const cursorAssistant = { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "OK" }] }, session_id: "s-1" };
const cursorEnd: Frame = { type: "result", subtype: "success", is_error: false, result: "OK", session_id: "s-1" };
const qwenAssistant = { type: "assistant", message: { id: "m-OK", content: [{ type: "text", text: "OK" }] } };
const qwenEnd: Frame = { type: "result", subtype: "success", is_error: false, result: "OK", session_id: "s-1", usage: { input_tokens: 1, output_tokens: 1 } };
const droidObject: Frame = { type: "result", subtype: "success", is_error: false, result: "OK", session_id: "s-1" };
const droidMessage = { type: "message", role: "assistant", text: "OK" };
const droidCompletion = { type: "completion", finalText: "OK", session_id: "s-1" };
const copilotMessage = { type: "assistant.message", data: { content: "OK" } };
const copilotEnd: Frame = { type: "result", sessionId: "s-1", exitCode: 0 };
const geminiInit = { type: "init", session_id: "s-1" };
const geminiMessage = { type: "message", role: "assistant", content: "OK" };
const geminiEnd: Frame = { type: "result", status: "success", stats: {} };
const gooseMessage = { type: "message", message: { role: "assistant", content: [{ type: "text", text: "OK" }] } };
const gooseWhole = (metadata: unknown): string => `${JSON.stringify({ messages: [{ role: "assistant", content: [{ type: "text", text: "OK" }] }], metadata }, null, 2)}\n`;
const clineText = { type: "agent_event", event: { type: "content_end", contentType: "text", text: "OK" } };
const clineEnd: Frame = { type: "run_result", text: "OK", finishReason: "completed" };
const agyEnvelope: Frame = { status: "SUCCESS", response: "OK", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 } };
const piMessage = (stopReason: unknown, text = "OK"): Frame => ({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], model: "m",
  ...(stopReason === undefined ? {} : { stopReason }) } });
const openhandsMessage = { kind: "MessageEvent", source: "agent", llm_message: { role: "assistant", content: [{ type: "text", text: "OK" }] } };

const structured = (run: (result: RunResult, request: RunRequest) => RunResult, agent: string) => (stdout: string): boolean => run(ran(stdout), request(agent)).success;

const TABLE: Record<string, Row | Elsewhere> = {
  claude: claudeFamily("claude"),
  zai: claudeFamily("zai"),
  cursor: {
    succeeds: structured(cursorResult, "cursor"), good: lines(cursorAssistant, cursorEnd),
    defects: {
      "a result without subtype": lines(cursorAssistant, without(cursorEnd, "subtype")),
      "a result without is_error": lines(cursorAssistant, without(cursorEnd, "is_error")),
      "is_error as a string": lines(cursorAssistant, { ...cursorEnd, is_error: "false" }),
      "subtype as null": lines(cursorAssistant, { ...cursorEnd, subtype: null }),
      "a cut frame after the result": lines(cursorAssistant, cursorEnd) + CUT,
    },
  },
  qwen: {
    succeeds: structured(qwenResult, "qwen"), good: lines(qwenAssistant, qwenEnd),
    defects: {
      "a result without subtype": lines(qwenAssistant, without(qwenEnd, "subtype")),
      "a result without is_error": lines(qwenAssistant, without(qwenEnd, "is_error")),
      "is_error as a string": lines(qwenAssistant, { ...qwenEnd, is_error: "false" }),
      "a cut frame after the result": lines(qwenAssistant, qwenEnd) + CUT,
    },
  },
  droid: {
    succeeds: structured(droidResult, "droid"), good: lines(droidObject),
    defects: {
      "the review's case: is_error as the string \"true\"": lines({ ...droidObject, is_error: "true" }),
      "a result without is_error": lines(without(droidObject, "is_error")),
      "a result without subtype": lines(without(droidObject, "subtype")),
      "an error event before the completion": lines(droidMessage, { type: "error", message: "provider failed" }, droidCompletion),
      "a stream without its completion event": lines(droidMessage),
      "a cut frame after the completion": lines(droidMessage, droidCompletion) + CUT,
    },
  },
  copilot: {
    succeeds: structured(copilotResult, "copilot"), good: lines(copilotMessage, copilotEnd),
    defects: {
      "the review's case: a result line without exitCode": lines(copilotMessage, without(copilotEnd, "exitCode")),
      "exitCode as a string": lines(copilotMessage, { ...copilotEnd, exitCode: "0" }),
      "exitCode as a fraction": lines(copilotMessage, { ...copilotEnd, exitCode: 0.5 }),
      "a session error before the result": lines(copilotMessage, { type: "session.error", data: { message: "provider failed" } }, copilotEnd),
      "a cut frame after the result": lines(copilotMessage, copilotEnd) + CUT,
    },
  },
  gemini: {
    succeeds: structured((result, run) => geminiStreamResult(result, run), "gemini"), good: lines(geminiInit, geminiMessage, geminiEnd),
    defects: {
      "the review's case: a severity-error event before a successful result": lines(geminiInit, geminiMessage, { type: "error", severity: "error", message: "provider failed" }, geminiEnd),
      "a severity-error event without a message": lines(geminiInit, geminiMessage, { type: "error", severity: "error" }, geminiEnd),
      "an error event without a severity": lines(geminiInit, geminiMessage, { type: "error", message: "provider failed" }, geminiEnd),
      "a result without status": lines(geminiInit, geminiMessage, without(geminiEnd, "status")),
      "status as a boolean": lines(geminiInit, geminiMessage, { ...geminiEnd, status: true }),
      "a cut frame after the result": lines(geminiInit, geminiMessage, geminiEnd) + CUT,
    },
  },
  goose: {
    succeeds: (stdout) => { const parsed = parseGooseTranscript(stdout); return parsed !== null && parsed.errorMessage === null; },
    good: lines(gooseMessage, { type: "complete", total_tokens: 3 }),
    defects: {
      "an error event before the complete event": lines(gooseMessage, { type: "error", error: "provider failed" }, { type: "complete", total_tokens: 3 }),
      "a stream without its complete event": lines(gooseMessage),
      "a cut frame after the complete event": lines(gooseMessage, { type: "complete", total_tokens: 3 }) + CUT,
      "whole-JSON output without a status": gooseWhole({ total_tokens: 3 }),
      "whole-JSON output whose status is not a string": gooseWhole({ total_tokens: 3, status: 1 }),
      "whole-JSON output with another status": gooseWhole({ total_tokens: 3, status: "interrupted" }),
    },
  },
  cline: {
    succeeds: (stdout) => parseClineResultEnvelope(stdout)?.finishReason === "completed",
    good: lines(clineText, clineEnd),
    defects: {
      "a run_result without finishReason": lines(clineText, without(clineEnd, "finishReason")),
      "finishReason as a boolean": lines(clineText, { ...clineEnd, finishReason: true }),
      "a stream without run_result": lines(clineText),
    },
  },
  agy: {
    succeeds: (stdout) => { const parsed = parseAgyResultEnvelope(stdout); return parsed !== null && !parsed.isError; },
    good: lines(agyEnvelope),
    defects: {
      "an envelope without status": lines(without(agyEnvelope, "status")),
      "status as a boolean": lines({ ...agyEnvelope, status: true }),
      "an empty status": lines({ ...agyEnvelope, status: "" }),
      "a SUCCESS status beside an error": lines({ ...agyEnvelope, error: { message: "failed" } }),
    },
  },
  pi: {
    succeeds: structured(piResult, "pi"), good: lines(piMessage("stop")),
    defects: {
      "a final message without stopReason": lines(piMessage(undefined)),
      "stopReason as a number": lines(piMessage(1)),
      "the review's case: a run that ended on an open tool call": lines(piMessage("stop", "first"), piMessage("toolUse", "calling a tool")),
      "an error stop": lines({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "OK" }], stopReason: "error", errorMessage: "provider failed" } }),
      "a cut frame after the final message": lines(piMessage("stop")) + CUT,
    },
  },
  openhands: {
    succeeds: structured((result, run) => openhandsResult(result, run), "openhands"), good: lines(openhandsMessage),
    defects: {
      "a conversation error after the answer": lines(openhandsMessage, { kind: "ConversationErrorEvent", code: "LLMError", detail: "provider failed" }),
      "the review's case: a partly written conversation error, no newline": lines(openhandsMessage) + '{"kind":"ConversationErrorEvent","code":"LLMErr',
      "the same partial frame with a newline": lines(openhandsMessage) + '{"kind":"ConversationErrorEvent","code":"LLMErr\n',
    },
  },
  codex: { why: "the verdict is the turn.completed event of a typed grammar, not a field of a record", coveredBy: "tests/result-envelope-codex-grammar.test.ts" },
  kimi: { why: "the terminal line is the session.resume_hint and the verdict is read from the wire log on disk", coveredBy: "tests/review20-e2-terminal-result.test.ts" },
  opencode: { why: "the envelope is built from the exported session, which has no terminal verdict record", coveredBy: "tests/opencode-result-json.test.ts" },
  aider: { why: "Aider prints no structured stream; the verdict is read from its chat history", coveredBy: "tests/result-envelope-aider.test.ts" },
};

test("the table has a row for every supported harness", () => {
  expect(Object.keys(TABLE).sort()).toEqual([...AGENT_IDS].sort());
});

for (const [agent, row] of Object.entries(TABLE)) {
  if ("coveredBy" in row) {
    test(`${agent}: no terminal verdict record (${row.why}); its terminal rule is tested in ${row.coveredBy}`, () => {
      expect(existsSync(join(import.meta.dir, "..", row.coveredBy))).toBe(true);
    });
    continue;
  }
  describe(agent, () => {
    test("the good stream succeeds", () => { expect(row.succeeds(row.good)).toBe(true); });
    for (const [name, stdout] of Object.entries(row.defects)) {
      test(`${name} fails the run`, () => { expect(row.succeeds(stdout)).toBe(false); });
    }
  });
}

test("the shared verdict rule: both fields, both well typed", () => {
  expect(verdictFieldsDefect({ subtype: "success", is_error: false })).toBeNull();
  expect(verdictFieldsDefect({ subtype: "error_max_turns", is_error: true })).toBeNull();
  expect(verdictFieldsDefect({ is_error: false })).toBe("a result without a subtype");
  expect(verdictFieldsDefect({ subtype: "", is_error: false })).toContain("subtype");
  expect(verdictFieldsDefect({ subtype: "success" })).toBe("a result without is_error");
  expect(verdictFieldsDefect({ subtype: "success", is_error: "true" })).toBe("a result whose is_error is not a boolean");
});

test("the shared frame rule: a cut last line that opens a frame is malformed; cut plain text is not", () => {
  const frame = '{"type":"result"}\n';
  expect(malformedFrameLine(frame + CUT)).toBe(2);
  expect(malformedFrameLine(`${frame}[1,`)).toBe(2);
  expect(malformedFrameLine(`${frame}Goodbye`)).toBeNull();
  expect(malformedFrameLine(frame)).toBeNull();
  // A complete last frame without a newline is a frame.
  expect(malformedFrameLine('{"type":"result"}')).toBeNull();
});
