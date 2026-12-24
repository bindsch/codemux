/** Review 24: the contracts reviewer (a Claude-family run) ended with
 * "a result frame follows the result frame" although the harness exited
 * 0. Claude Code prints a result when the agent ends its turn; a
 * background task that finishes later is delivered as a user message,
 * which opens another turn with a result of its own. The reader now
 * starts a new turn at such a user frame, as the copilot, gemini and
 * qwen readers do, and the fold keeps the boundary. An assistant message
 * after a result without that boundary joins the answer (review a34,
 * tests/review-a34-claude-late-message.test.ts; it failed the run before).
 * A result after a result is the run's (review 25,
 * tests/review25-claude-results.test.ts).
 * Pure parsing; the stream shape is built from the rule, not recorded. */
import { expect, test } from "bun:test";
import { claudeFamilyRunResult } from "../src/claude-family-run.js";
import { CLAUDE_TURN_STUB, ClaudeStreamFold, claudeStreamAnswer, foldLine } from "../src/claude-stream-answer.js";
import type { RunResult } from "../src/types.js";

const lines = (...frames: unknown[]): string => frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n";
const ran = (stdout: string): RunResult => ({ stdout, stderr: "", exitCode: 0, success: true });
const assistant = (text: string) => ({ type: "assistant", message: { id: `m-${text}`, content: [{ type: "text", text }], stop_reason: "end_turn" } });
const result = (text: string) => ({ type: "result", subtype: "success", is_error: false, result: text, usage: { input_tokens: 1, output_tokens: 1 } });
const notification = { type: "user", message: { role: "user", content: [{ type: "text", text: "<task-notification>done</task-notification>" }] }, parent_tool_use_id: null };
const toolResult = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t-1", content: "file text" }] }, parent_tool_use_id: null };
const subagentPrompt = { type: "user", message: { role: "user", content: "do this" }, parent_tool_use_id: "t-2" };

test("a user message after a result starts a turn; the run's result is the last turn's", () => {
  const stdout = lines(assistant("waiting for the task"), result("waiting for the task"), notification, assistant("final verdict"), result("final verdict"));
  const stream = claudeStreamAnswer(stdout);
  expect(stream.unclosedMessage).toBe(false);
  expect(stream.resultFrame?.result).toBe("final verdict");
  const run = claudeFamilyRunResult(ran(stdout), { agent: "zai", prompt: "x", resultJson: true }, "zai", undefined, undefined);
  expect(run.success).toBe(true);
  expect(JSON.parse(run.stdout).result).toBe("final verdict");
});

test("the fold keeps the turn boundary and sheds tool results and subagent frames", () => {
  expect(foldLine(JSON.stringify(notification))).toBe(CLAUDE_TURN_STUB);
  expect(foldLine(JSON.stringify(toolResult))).toBeNull();
  expect(foldLine(JSON.stringify(subagentPrompt))).toBeNull();
  const fold = new ClaudeStreamFold();
  fold.push(lines(assistant("one"), result("one"), notification, assistant("two"), result("two")));
  const folded = fold.finish();
  expect(folded).toContain(`${CLAUDE_TURN_STUB}\n`);
  expect(claudeStreamAnswer(folded).unclosedMessage).toBe(false);
  expect(claudeStreamAnswer(folded).resultFrame?.result).toBe("two");
});

test("a turn opened after a result owes its own result", () => {
  const stream = claudeStreamAnswer(lines(assistant("one"), result("one"), notification, assistant("two")));
  expect(stream.resultFrame).toBeNull();
  expect(claudeFamilyRunResult(ran(lines(assistant("one"), result("one"), notification, assistant("two"))), { agent: "claude", prompt: "x", resultJson: true }, "claude", undefined, undefined).success).toBe(false);
});

test("without a user message, an assistant message after the result joins the answer (review a34)", () => {
  // Before review a34 this failed the run. Claude Code 2.1.337 writes no
  // user frame for a queued notification's turn in an ordinary run.
  const late = claudeStreamAnswer(lines(assistant("one"), result("one"), assistant("late")));
  expect([late.unclosedMessage, late.resultFrame?.result, late.transcript.messages]).toEqual([true, "one", ["one", "late"]]);
  // Results in a row are held results and the last turn's: the last is the run's (review 25).
  const row = claudeStreamAnswer(lines(assistant("one"), result("one"), result("late")));
  expect([row.unclosedMessage, row.resultFrame?.result]).toEqual([false, "late"]);
  // Tool results and a subagent's prompt are not a turn boundary: the answer keeps the first turn's text.
  expect(claudeStreamAnswer(lines(assistant("one"), result("one"), toolResult, assistant("late"))).transcript.messages).toEqual(["one", "late"]);
  expect(claudeStreamAnswer(lines(assistant("one"), result("one"), subagentPrompt, result("late"))).unclosedMessage).toBe(false);
  // A result after the late message closes it and is the run's.
  const closed = claudeStreamAnswer(lines(assistant("one"), result("one"), assistant("late"), result("late")));
  expect([closed.unclosedMessage, closed.resultFrame?.result]).toEqual([false, "late"]);
  // A later user message still starts a turn, which owes its own result.
  const reopened = claudeStreamAnswer(lines(assistant("one"), result("one"), assistant("late"), notification, assistant("two"), result("two")));
  expect([reopened.unclosedMessage, reopened.resultFrame?.result, reopened.transcript.messages]).toEqual([false, "two", ["two"]]);
});
