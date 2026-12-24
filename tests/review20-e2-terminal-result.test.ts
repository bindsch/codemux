/**
 * Review 20, edges 7: a structured answer needs its terminal result frame,
 * and no frame of the turn may follow it. Each parser is given a stream
 * without the terminal frame and a stream with a frame after it; both fail,
 * and the late frame's text never joins the answer. Pure parsing: no
 * harness is started.
 */
import { describe, expect, test } from "bun:test";
import { agyAnswerTranscript } from "../src/agy-answer.js";
import * as agyAnswer from "../src/agy-answer.js";
import { claudeFamilyRunResult } from "../src/claude-family-run.js";
import { claudeStreamAnswer } from "../src/claude-stream-answer.js";
import { parseGeminiStream } from "../src/gemini-stream-answer.js";
import { parseGooseTranscript } from "../src/goose-answer.js";
import { parseClineResultEnvelope } from "../src/result-envelope/cline.js";
import { copilotPlainResult, copilotResult, parseCopilotResultEnvelope } from "../src/result-envelope/copilot.js";
import { cursorResult, parseCursorResultEnvelope } from "../src/result-envelope/cursor.js";
import { parseDroidResultEnvelope } from "../src/result-envelope/droid.js";
import { kimiResult } from "../src/result-envelope/kimi.js";
import { parseQwenResultEnvelope, qwenPlainResult, qwenResult } from "../src/result-envelope/qwen.js";
import { parseCopilotSessionTurn } from "../src/session/copilot-session.js";
import { parseCursorSessionTurn } from "../src/session/cursor-session.js";
import { parseQwenSessionTurn } from "../src/session/qwen-session.js";
import type { RunRequest, RunResult } from "../src/types.js";

const lines = (...frames: unknown[]): string => frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n";
const ran = (stdout: string): RunResult => ({ stdout, stderr: "", exitCode: 0, success: true });
const LATE = "LATE-TEXT-AFTER-RESULT";

describe("copilot", () => {
  const message = (content: string) => ({ type: "assistant.message", data: { content } });
  const result = { type: "result", sessionId: "s-1", exitCode: 0 };
  const request: RunRequest = { agent: "copilot", prompt: "x", resultJson: true };

  test("a complete stream succeeds", () => {
    const run = copilotResult(ran(lines(message("OK"), result)), request);
    expect(run.success).toBe(true);
    expect(JSON.parse(run.stdout).content).toBe("OK");
    expect(copilotPlainResult(ran(lines(message("OK"), result))).stdout).toBe("OK\n");
  });

  test("an assistant message without the result line fails", () => {
    const stdout = lines(message("OK"));
    expect(parseCopilotResultEnvelope(stdout)?.streamDefect).toBe("no result line");
    const run = copilotResult(ran(stdout), request);
    expect(run.success).toBe(false);
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("copilot reported no result line");
    expect(JSON.parse(run.stdout).codemux.failure_code).toBe("harness-error");
    const plain = copilotPlainResult(ran(stdout));
    expect(plain.success).toBe(false);
    expect(plain.stdout).toBe("");
  });

  test("a frame after the result line fails and is not read", () => {
    const stdout = lines(message("OK"), result, message(LATE));
    const run = copilotResult(ran(stdout), request);
    expect(run.success).toBe(false);
    expect(run.stderr).toContain("a assistant.message frame after its result line");
    expect(run.stdout).not.toContain(LATE);
    expect(copilotPlainResult(ran(stdout)).success).toBe(false);
    const turn = parseCopilotSessionTurn(stdout, { knownSessionId: "s-1" });
    expect(turn.errorText).toContain("after its result line");
  });

  test("a user message after the result line starts a turn that owes its own result line", () => {
    const user = { type: "user.message", data: { content: "next" } };
    expect(parseCopilotResultEnvelope(lines(message("one"), result, user, message("two"), result))?.streamDefect).toBeNull();
    expect(parseCopilotResultEnvelope(lines(message("one"), result, user, message("two")))?.streamDefect).toBe("no result line");
  });
});

describe("cursor", () => {
  const assistant = (text: string) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] }, session_id: "s-1" });
  const result = { type: "result", subtype: "success", is_error: false, result: "OK", session_id: "s-1" };
  const usage = { type: "usage", subtype: "model_call", usage: { inputTokens: 900, outputTokens: 900, cacheReadTokens: 0, cacheWriteTokens: 0 } };
  const request: RunRequest = { agent: "cursor", prompt: "x", resultJson: true };

  test("a complete stream succeeds", () => {
    expect(cursorResult(ran(lines(assistant("OK"), result)), request).success).toBe(true);
  });

  test("frames after the result line fail the run and are not read", () => {
    const stdout = lines(assistant("OK"), result, assistant(LATE), usage);
    const parsed = parseCursorResultEnvelope(stdout)!;
    expect(parsed.trailingFrame).toBe("assistant");
    expect(parsed.answer).toBe("OK");
    expect(parsed.usage.output_tokens).not.toBe(900);
    const run = cursorResult(ran(stdout), request);
    expect(run.success).toBe(false);
    expect(run.stderr).toContain("a assistant frame after its result line");
    expect(run.stdout).not.toContain(LATE);
    const turn = parseCursorSessionTurn(stdout, { sessionId: "s-1" });
    expect(turn.failed).toBe(true);
    expect(turn.failureReason).toContain("after its result line");
  });

  test("a second result line after the first fails too", () => {
    expect(parseCursorResultEnvelope(lines(assistant("OK"), result, { ...result, result: LATE }))?.trailingFrame).toBe("result");
  });

  test("a user frame after the result line starts a turn that owes its own result line", () => {
    const user = { type: "user", message: { role: "user", content: [{ type: "text", text: "next" }] } };
    expect(parseCursorResultEnvelope(lines(assistant("one"), result, user, assistant("two"), result))?.trailingFrame).toBeNull();
    expect(parseCursorResultEnvelope(lines(assistant("one"), result, user, assistant("two")))).toBeNull();
  });
});

describe("qwen", () => {
  const assistant = (text: string) => ({ type: "assistant", message: { id: `m-${text}`, content: [{ type: "text", text }] } });
  const result = { type: "result", subtype: "success", is_error: false, result: "OK", session_id: "s-1", usage: { input_tokens: 1, output_tokens: 1 } };
  const request: RunRequest = { agent: "qwen", prompt: "x", resultJson: true };

  test("a complete stream succeeds", () => {
    expect(qwenResult(ran(lines(assistant("OK"), result)), request).success).toBe(true);
    expect(qwenPlainResult(ran(lines(assistant("OK"), result))).stdout).toBe("OK\n");
  });

  test("a message after the result message fails the run and is not read", () => {
    const stdout = lines(assistant("OK"), result, assistant(LATE));
    const parsed = parseQwenResultEnvelope(stdout)!;
    expect(parsed.trailingFrame).toBe("assistant");
    expect(parsed.answer).toBe("OK");
    const run = qwenResult(ran(stdout), request);
    expect(run.success).toBe(false);
    expect(run.stderr).toContain("a assistant message after its result message");
    expect(run.stdout).not.toContain(LATE);
    const plain = qwenPlainResult(ran(stdout));
    expect(plain.success).toBe(false);
    expect(plain.stdout).toBe("");
    const turn = parseQwenSessionTurn(stdout, { knownSessionId: "s-1" });
    expect(turn.isError).toBe(true);
    expect(turn.errorMessage).toContain("after its result message");
  });

  test("the legacy array form needs the result message last too", () => {
    expect(parseQwenResultEnvelope(`${JSON.stringify([assistant("OK"), result])}\n`)?.trailingFrame).toBeNull();
    expect(parseQwenResultEnvelope(`${JSON.stringify([assistant("OK"), result, assistant(LATE)])}\n`)?.trailingFrame).toBe("assistant");
    // The first result message is the terminal one: a later one cannot replace its verdict.
    const failed = { type: "result", subtype: "error_during_execution", is_error: true, error: { message: "boom" } };
    const parsed = parseQwenResultEnvelope(lines(assistant("OK"), failed, result))!;
    expect(parsed.isError).toBe(true);
    expect(parsed.trailingFrame).toBe("result");
  });
});

describe("the other stream readers hold the same two rules", () => {
  test("claude and zai: a message after the result frame joins the answer (review a34); a second result is the run's (review 25)", () => {
    const assistant = (text: string) => ({ type: "assistant", message: { id: `m-${text}`, content: [{ type: "text", text }], stop_reason: "end_turn" } });
    const result = { type: "result", subtype: "success", is_error: false, result: "OK", usage: { input_tokens: 1, output_tokens: 1 } };
    expect(claudeStreamAnswer(lines(assistant("OK"), result)).unclosedMessage).toBe(false);
    const stdout = lines(assistant("OK"), result, assistant(LATE));
    const stream = claudeStreamAnswer(stdout);
    // Claude Code 2.1.337 runs a turn on a queued notification after it
    // wrote a result, with no user frame before it: the message is the
    // agent's, and the harness's own verdict stands (review a34,
    // tests/review-a34-claude-late-message.test.ts).
    expect(stream.unclosedMessage).toBe(true);
    expect(stream.transcript.messages.join("")).toContain(LATE);
    // Claude Code 2.1.337 writes the held results of earlier turns and
    // then the last turn's, in a row: the last one is the run's result,
    // and its text is not dropped (review 25).
    const later = claudeStreamAnswer(lines(assistant("OK"), result, { ...result, result: LATE }));
    expect(later.resultFrame?.result).toBe(LATE);
    expect(later.unclosedMessage).toBe(false);
    for (const resultJson of [true, false]) {
      const run = claudeFamilyRunResult(ran(stdout), { agent: "claude", prompt: "x", resultJson }, "claude", undefined, undefined);
      expect(run.success).toBe(true);
      expect(run.stderr).toContain("an assistant message follows the last result frame and no result closes it");
      expect(run.stdout).toContain(LATE);
    }
    expect(claudeFamilyRunResult(ran(lines(assistant("OK"), result)), { agent: "claude", prompt: "x", resultJson: true }, "claude", undefined, undefined).success).toBe(true);
  });

  test("gemini: a frame after the result event makes the envelope an error one", () => {
    const init = { type: "init", session_id: "s-1" };
    const assistant = (content: string) => ({ type: "message", role: "assistant", content });
    const result = { type: "result", status: "success", stats: {} };
    expect(parseGeminiStream(lines(init, assistant("OK"), result))?.envelope.error).toBeUndefined();
    const late = parseGeminiStream(lines(init, assistant("OK"), result, assistant(LATE)))!;
    expect(String(late.envelope.error)).toContain("a message frame after its terminal result");
    expect(late.envelope.response).toBe("OK");
    // A user message starts a turn that owes its own result event.
    const user = { type: "message", role: "user", content: "next" };
    expect(String(parseGeminiStream(lines(init, assistant("one"), result, user, assistant("two")))?.envelope.error))
      .toContain("no successful terminal result");
  });

  test("droid: a frame after the completion event or the result object fails the answer", () => {
    const assistant = (text: string) => ({ type: "message", role: "assistant", text });
    const completion = { type: "completion", finalText: "OK", session_id: "s-1" };
    expect(parseDroidResultEnvelope(lines(assistant("OK"), completion))?.isError).toBe(false);
    const stream = parseDroidResultEnvelope(lines(assistant("OK"), completion, assistant(LATE)))!;
    expect(stream.isError).toBe(true);
    expect(stream.errorMessage).toContain("a message frame after the terminal completion frame");
    expect(stream.answer).toBe("OK");
    const object = { type: "result", subtype: "success", is_error: false, result: "OK", session_id: "s-1" };
    const legacy = parseDroidResultEnvelope(lines(object, assistant(LATE)))!;
    expect(legacy.isError).toBe(true);
    expect(legacy.errorMessage).toContain("after the terminal result frame");
  });

  test("cline: an event after run_result is no answer, except the abort notices it documents", () => {
    const text = (value: string) => ({ type: "agent_event", event: { type: "content_end", contentType: "text", text: value } });
    const result = { type: "run_result", text: "OK", finishReason: "completed" };
    expect(parseClineResultEnvelope(lines(text("OK"), result))?.answer).toBe("OK");
    expect(parseClineResultEnvelope(lines(text("OK"), result, { type: "run_aborted" }))?.answer).toBe("OK");
    expect(parseClineResultEnvelope(lines(text("OK"), result, text(LATE)))).toBeNull();
    expect(parseClineResultEnvelope(lines(text("OK"), result, { type: "run_start", sessionId: "s" }))).toBeNull();
  });

  test("goose: a frame after the complete event is an error of the stream", () => {
    const message = (value: string) => ({ type: "message", message: { role: "assistant", content: [{ type: "text", text: value }] } });
    const complete = { type: "complete", total_tokens: 3 };
    expect(parseGooseTranscript(lines(message("OK"), complete))?.errorMessage).toBeNull();
    const late = parseGooseTranscript(lines(message("OK"), complete, message(LATE)))!;
    expect(late.errorMessage).toBe("a message frame after the complete event");
    expect(late.answer).toBe("OK");
  });

  test("kimi: an assistant line after the resume hint fails the run", () => {
    const id = "session_11111111-2222-3333-4444-555555555555";
    const hint = { role: "meta", type: "session.resume_hint", session_id: id, command: `kimi -r ${id}`, content: `To resume this session: kimi -r ${id}` };
    const run = kimiResult(ran(lines({ role: "assistant", content: "OK" }, hint, { role: "assistant", content: LATE })),
      { agent: "kimi", prompt: "x", resultJson: true }, "/nonexistent/kimi-home");
    expect(run.success).toBe(false);
    expect(`${run.stderr}${run.stdout}`).toContain("an assistant line after its session.resume_hint");
  });

  test("agy: a step or result frame after the result frame makes the envelope an error one", () => {
    const terminal = (agyAnswer as unknown as { agyTerminalEnvelope?: (stdout: string, transcript: ReturnType<typeof agyAnswerTranscript>) => string }).agyTerminalEnvelope;
    expect(typeof terminal).toBe("function");
    const step = (text: string, index: number) => ({ event: "step_update", step_update: { step_type: "agent_response", text_delta: text, conversation_id: "c", step_index: index } });
    const result = { event: "result", result: { status: "SUCCESS", response: "OK", usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 } } };
    const good = lines(step("OK", 1), result);
    expect(JSON.parse(terminal!(good, agyAnswerTranscript(good))).status).toBe("SUCCESS");
    const late = lines(step("OK", 1), result, step(LATE, 2));
    const transcript = agyAnswerTranscript(late);
    expect(transcript?.messages.join("")).not.toContain(LATE);
    const envelope = JSON.parse(terminal!(late, transcript));
    expect(envelope.status).toBe("ERROR");
    expect(envelope.error).toContain("a step_update frame after its result frame");
    expect(envelope.usage.input_tokens).toBe(1);
    // The first result frame is the terminal one.
    const second = lines(result, { event: "result", result: { status: "SUCCESS", response: LATE } });
    expect(JSON.parse(terminal!(second, null)).error).toContain("a result frame after its result frame");
    expect(terminal!(lines(step("OK", 1)), null)).toBe("{}");
  });
});
