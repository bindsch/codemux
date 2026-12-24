import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CursorAdapter } from "../src/adapters/cursor.js";
import { assertCursorBudgetModel, CursorSpendMonitor, cursorListCost, cursorRecordedUsage, cursorStoppedResult, withCursorRecord } from "../src/adapters/cursor-spend.js";
import { cursorChatDirectory, cursorChatId, cursorRecordedModels, cursorServedModel, readCursorChatRecord } from "../src/cursor-chat-record.js";
import { estimateCallCost } from "../src/cost-estimate.js";
import { RUN_DECLARATIONS } from "../src/parity/declarations-run.js";
import { cursorResult } from "../src/result-envelope/cursor.js";
import type { RunRequest, RunResult } from "../src/types.js";
import { minimalPath, runCli } from "./helpers/cli.js";
import { cursorReasoningBlob, cursorStateBlob, cursorStateRoot, cursorSystemBlob, cursorTextBlob, writeCursorChat } from "./helpers/cursor-chat.js";

// Cursor's served model, list-price cost and spend limit, from Cursor's
// own reports: the chat record's model names and the stream's usage
// frames. Live on 2026-12-13 (Cursor 2026.12.10, macOS); the shapes below
// are the ones those runs recorded.

const CHAT = "64011d76-2d5b-4683-aa45-c7ff1cc7fb27";
const TS = "2026-12-13T00:00:00Z";
const cleanup: string[] = [];
afterEach(() => { for (const directory of cleanup.splice(0)) rmSync(directory, { recursive: true, force: true }); });

const systemBlob = cursorSystemBlob, reasoningBlob = cursorReasoningBlob, textBlob = cursorTextBlob;

/** A state root with one chat whose store holds the given blobs. */
function stateRoot(blobs: Array<string | Uint8Array>, chat = CHAT): string {
  const root = cursorStateRoot(chat, blobs);
  cleanup.push(root);
  return root;
}

const frame = (value: unknown) => `${JSON.stringify(value)}\n`;
const init = frame({ type: "system", subtype: "init", apiKeySource: "login", cwd: "/work", session_id: CHAT, model: "Composer 2.5", permissionMode: "default" });
const call = (input: number, output: number, read = 0, write = 0) => frame({ type: "usage", subtype: "model_call", model_call_id: "c",
  usage: { inputTokens: input, outputTokens: output, cacheReadTokens: read, cacheWriteTokens: write }, session_id: CHAT, timestamp_ms: 1 });
// The result line of a live run: its usage is the turn's own counts, and no model_call frame precedes it.
const result = (usage: Record<string, number>) => frame({ type: "result", subtype: "success", duration_ms: 1, duration_api_ms: 1, is_error: false,
  result: "OK", session_id: CHAT, request_id: "r", usage });
const answer = frame({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "OK" }] }, session_id: CHAT });
const done = frame({ type: "result", subtype: "success", duration_ms: 1, duration_api_ms: 1, is_error: false, result: "OK", session_id: CHAT, request_id: "r" });
const request = (extra: Partial<RunRequest> = {}): RunRequest => ({ agent: "cursor", prompt: "p", resultJson: true, ...extra });
const finished = (stdout: string): RunResult => ({ success: true, exitCode: 0, stdout, stderr: "", durationMs: 1 } as RunResult);

describe("the model a Cursor chat record names", () => {
  test("the stream's one session id is the chat id", () => {
    expect(cursorChatId(init + answer + done)).toBe(CHAT);
    expect(cursorChatId(init + frame({ type: "result", session_id: "1b91a970-7a85-421e-b9d0-09b06665b637" }))).toBeNull();
    expect(cursorChatId(frame({ type: "result", session_id: "../../x" }))).toBeNull();
    expect(cursorChatId("not a frame\n")).toBeNull();
  });

  test("an assistant message's reasoning part names the full id", () => {
    const root = stateRoot([systemBlob("grok-4.7"), reasoningBlob("grok-4.7-low"), new Uint8Array([0, 1, 2, 255])]);
    expect(cursorRecordedModels(cursorChatDirectory(root, CHAT))).toEqual(["grok-4.7-low"]);
    expect(cursorServedModel(root, CHAT)).toBe("grok-4.7-low");
  });

  test("a reply without a reasoning part falls back to the system message's model", () => {
    const root = stateRoot([systemBlob("gpt-6-sol"), textBlob()]);
    expect(cursorServedModel(root, CHAT)).toBe("gpt-6-sol");
  });

  test("two models, no name, no chat and a bad id report no served model", () => {
    expect(cursorServedModel(stateRoot([reasoningBlob("composer-2.5"), reasoningBlob("grok-4.7-low")]), CHAT)).toBeNull();
    const unnamed = stateRoot([textBlob(), "not json", '{"role":"assistant" broken']);
    expect(cursorRecordedModels(cursorChatDirectory(unnamed, CHAT))).toEqual([]);
    expect(cursorServedModel(unnamed, CHAT)).toBeNull();
    expect(cursorServedModel(unnamed, "1b91a970-7a85-421e-b9d0-09b06665b637")).toBeNull();
    expect(cursorServedModel(unnamed, null)).toBeNull();
    expect(cursorChatDirectory(unnamed, "../x")).toBeNull();
    expect(cursorRecordedModels(null)).toBeNull();
  });

  test("a chats directory that is a link is not read", () => {
    const real = stateRoot([reasoningBlob("composer-2.5")]);
    const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-cursor-link-")));
    cleanup.push(root);
    symlinkSync(join(real, "chats"), join(root, "chats"));
    expect(cursorChatDirectory(root, CHAT)).toBeNull();
    expect(cursorServedModel(root, CHAT)).toBeNull();
  });
});

describe("the served model and the list-price estimate on a Cursor run", () => {
  test("the envelope and the result carry the recorded model", () => {
    const root = stateRoot([systemBlob("gpt-6-sol"), textBlob()]);
    const stream = init + call(3, 5, 24793) + answer + done;
    const result = withCursorRecord(cursorResult(finished(stream), request({ model: "gpt-6-sol" })), request({ model: "gpt-6-sol" }), stream, root);
    expect(result.servedModel).toBe("gpt-6-sol");
    const envelope = JSON.parse(result.stdout);
    expect(envelope.codemux.served_model).toBe("gpt-6-sol");
    expect(envelope.codemux.budget).toBeUndefined();
    expect(result.exitCode).toBe(0);
  });

  test("a run without a record keeps a null served model and its result", () => {
    const stream = init + call(3, 5) + answer + done;
    const built = cursorResult(finished(stream), request());
    expect(withCursorRecord(built, request(), stream, stateRoot([], "1b91a970-7a85-421e-b9d0-09b06665b637"))).toBe(built);
  });

  test("a plain run records the served model for the ledger", () => {
    const root = stateRoot([reasoningBlob("composer-2.5")]);
    const stream = init + call(3, 5) + answer + done;
    const plain = { ...finished("OK\n"), usage: { input_tokens: 3, output_tokens: 5, cached_input_tokens: 0, total_tokens: 8, cost_usd: null } };
    const result = withCursorRecord(plain, request({ resultJson: false }), stream, root);
    expect(result.servedModel).toBe("composer-2.5");
    expect(result.stdout).toBe("OK\n");
  });

  test("a Cursor id is priced as the provider model it names", () => {
    const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000, cached_input_tokens: 1_000_000, total_tokens: 3_000_000, cost_usd: null };
    // gpt-6-sol: 2 input, 10 output, 0.2 cached input per million tokens.
    expect(cursorListCost(usage, "gpt-6-sol", "gpt-6-sol", TS)).toBeCloseTo(12.2, 6);
    expect(cursorListCost(usage, "gpt-6-sol", null, TS)).toBeCloseTo(12.2, 6);
    expect(cursorListCost(usage, undefined, "gpt-6-sol-none", TS)).toBeCloseTo(12.2, 6);
    expect(cursorListCost(usage, undefined, "claude-opus-5-5-high", TS)).not.toBeNull();
    expect(cursorListCost(usage, "gpt-6-sol", "composer-2.5", TS)).toBeNull();
    expect(cursorListCost(usage, undefined, "gpt-6-sol-none-fast", TS)).toBeNull();
    expect(cursorListCost(usage, "gpt-6-sol-fast", null, TS)).toBeNull();
    expect(cursorListCost(usage, undefined, null, TS)).toBeNull();
    // Another agent's ids are not rewritten.
    expect(estimateCallCost({ ts: TS, agent: "codex", model: "gpt-6-sol-none", model_effective: null, provider: "default", usage, exit_code: 0 })).toBeNull();
  });

  test("the cells are supported", () => {
    for (const feature of ["run.cost", "run.served-model-evidence", "run.max-budget-usd"] as const) {
      expect(RUN_DECLARATIONS.cursor[feature].state, feature).toBe("supported");
    }
  });
});

describe("the model requests a Cursor chat record holds", () => {
  test("each conversation state is one request, and equal neighbors are one", () => {
    const root = stateRoot([systemBlob("gpt-6-sol"), cursorStateBlob(24801), cursorStateBlob(24801), textBlob(),
      cursorStateBlob(30000), cursorStateBlob(30000), new Uint8Array([0, 1, 2, 255]), "plain text", '{"role":"user","content":"x"}']);
    expect(readCursorChatRecord(cursorChatDirectory(root, CHAT))).toEqual({ models: ["gpt-6-sol"], requests: [24801, 30000] });
  });

  test("a blob that is not a conversation state is not a request", () => {
    // No turns, a turn id of the wrong length, no token details, and token details without a count.
    const root = stateRoot([cursorStateBlob(500, { turns: 0 }), cursorStateBlob(500, { turnBytes: 8 }),
      cursorStateBlob(500, { details: false }), cursorStateBlob(0)]);
    expect(readCursorChatRecord(cursorChatDirectory(root, CHAT))?.requests).toEqual([]);
  });

  test("the first request is a cache read except the caller's prompt, then cache reads plus the new tokens", () => {
    expect(cursorRecordedUsage([], 300)).toMatchObject({ input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 });
    // A 300-byte prompt counts as 100 uncached tokens; the rest of the first request is Cursor's cached prompt.
    expect(cursorRecordedUsage([24801], 300)).toMatchObject({ input_tokens: 100, cached_input_tokens: 24701, total_tokens: 24801 });
    expect(cursorRecordedUsage([24801, 30000], 300)).toMatchObject({ input_tokens: 5299, cached_input_tokens: 49502, total_tokens: 54801 });
    // A request smaller than the one before it (a summarized conversation) is all uncached.
    expect(cursorRecordedUsage([24801, 30000, 9000], 300)).toMatchObject({ input_tokens: 14299, cached_input_tokens: 49502 });
    // A prompt larger than the first request's count is capped at the count; byte counts round up.
    expect(cursorRecordedUsage([50], 3000)).toMatchObject({ input_tokens: 50, cached_input_tokens: 0 });
    expect(cursorRecordedUsage([50], 4)).toMatchObject({ input_tokens: 2, cached_input_tokens: 48 });
  });

  test("the live four-request record is priced near the run's own counts, not ten times over (cursor-b live run)", () => {
    // The counts of the live run on gpt-6-sol-none (2026-12-13): 24891, 24958, 25025, 25045, sum 99919;
    // the run's own counts gave 0.0216616 USD. The first request alone used to be priced at 0.049782 USD.
    const first = cursorListCost(cursorRecordedUsage([24891], 120), "gpt-6-sol", "gpt-6-sol", "2026-12-13T00:00:00.000Z")!;
    expect(first).toBeLessThan(0.01);
    expect(first).toBeCloseTo((40 * 2 + 24851 * 0.2) / 1e6, 10);
    const all = cursorListCost(cursorRecordedUsage([24891, 24958, 25025, 25045], 120), "gpt-6-sol", "gpt-6-sol", "2026-12-13T00:00:00.000Z")!;
    expect(all).toBeGreaterThan(0.0199);
    expect(all).toBeLessThan(0.0217);
  });
});

describe("the Cursor spend monitor", () => {
  const monitor = (limit: number, model: string | undefined, root: string) => {
    // A long interval: the tests take each reading themselves.
    const sink = new CursorSpendMonitor(limit, model, "prompt", root, 3_600_000);
    const seen = { written: [] as string[], ended: 0, stopped: 0 };
    sink.start((line) => seen.written.push(line), () => { seen.ended += 1; }, () => {}, "/work", () => { seen.stopped += 1; });
    cleanupSinks.push(sink);
    return { sink, seen };
  };
  const cleanupSinks: CursorSpendMonitor[] = [];
  afterEach(() => { for (const sink of cleanupSinks.splice(0)) sink.finish(); });

  test("it writes the prompt, closes stdin, and lets a run under the limit finish", () => {
    const root = stateRoot([systemBlob("gpt-6-sol"), cursorStateBlob(24801), textBlob()]);
    const { sink, seen } = monitor(1, "gpt-6-sol-none", root);
    expect(seen.written).toEqual(["prompt"]);
    expect(seen.ended).toBe(1);
    // Before any frame the chat is not known, so nothing is read.
    sink.poll();
    expect(sink.chat).toBeNull();
    const stream = init + answer + result({ inputTokens: 3, outputTokens: 5, cacheReadTokens: 24793, cacheWriteTokens: 0 });
    // A frame cut by a chunk boundary is read once it is complete.
    sink.push(stream.slice(0, 40)); sink.poll();
    expect(sink.chat).toBeNull();
    sink.push(stream.slice(40)); sink.poll();
    expect(sink.chat).toBe(CHAT);
    expect(sink.stopped).toBeNull();
    expect(seen.stopped).toBe(0);
    expect(sink.finish()).toBe(stream);
    expect(sink.keptBytes()).toBe(Buffer.byteLength(stream));
    const req = request({ model: "gpt-6-sol", maxBudgetUsd: 1 });
    const done = withCursorRecord(cursorResult(finished(stream), req), req, stream, root, sink);
    expect(done.exitCode).toBe(0);
    const block = JSON.parse(done.stdout).codemux;
    expect(block.failure_code).toBeNull();
    expect(block.served_model).toBe("gpt-6-sol");
    // A finished run is judged on its own counts, not on the estimate made during the run.
    expect(block.budget).toEqual({ limit_usd: 1, spent_usd: (3 * 2 + 5 * 10 + 24793 * 0.2) / 1e6, cost_source: "price-table", requests: 1 });
  });

  test("it stops the run once the recorded requests reach the limit, and the envelope is codemux's", () => {
    const root = stateRoot([systemBlob("gpt-6-sol"), cursorStateBlob(4000)]);
    const { sink, seen } = monitor(0.05, "gpt-6-sol", root);
    sink.push(init);
    sink.poll();
    // 4000 tokens, nearly all a cache read at 0.2 USD per million: under the limit.
    expect(sink.stopped).toBeNull();
    writeCursorChat(root, CHAT, [cursorStateBlob(30000)], true);
    sink.poll();
    // 26000 new tokens at 2 and 4000 cached at 0.2, plus the first request: 2 prompt tokens at 2, 3998 cached at 0.2.
    expect(sink.stopped).toBe("budget-limit");
    expect(seen.stopped).toBe(1);
    sink.poll();
    expect(seen.stopped).toBe(1);
    const req = request({ model: "gpt-6-sol", maxBudgetUsd: 0.05 });
    const stopped = cursorStoppedResult({ ...finished(sink.finish()), exitCode: 143, success: false }, req, sink);
    expect(stopped.exitCode).toBe(1);
    expect(stopped.success).toBe(false);
    expect(stopped.servedModel).toBe("gpt-6-sol");
    expect(stopped.stderr).toContain("the run reached its spend limit of 0.05 USD");
    expect(stopped.stderr).toContain("over 2 model request(s)); cursor was stopped");
    const envelope = JSON.parse(stopped.stdout);
    expect(envelope.is_error).toBe(true);
    expect(envelope.codemux.failure_code).toBe("budget-limit");
    expect(envelope.codemux.session_id).toBe(CHAT);
    expect(envelope.codemux.usage).toMatchObject({ input_tokens: 26002, cached_input_tokens: 7998, output_tokens: 0 });
    expect(envelope.codemux.budget).toMatchObject({ limit_usd: 0.05, cost_source: "price-table", requests: 2 });
    expect(envelope.codemux.budget.spent_usd).toBeCloseTo((26002 * 2 + 7998 * 0.2) / 1e6, 12);
    // A plain run prints nothing of its own.
    expect(cursorStoppedResult(finished(sink.finish()), { ...req, resultJson: false }, sink).stdout).toBe("");
  });

  test("a finished run whose own counts reach the limit fails with budget-limit", () => {
    const root = stateRoot([systemBlob("gpt-6-sol"), cursorStateBlob(20100), textBlob()]);
    const sink = new CursorSpendMonitor(0.01, "gpt-6-sol", "prompt", root);
    const stream = init + answer + result({ inputTokens: 20_000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 });
    const req = request({ model: "gpt-6-sol", maxBudgetUsd: 0.01 });
    const done = withCursorRecord(cursorResult(finished(stream), req), req, stream, root, sink);
    expect(done.exitCode).toBe(1);
    expect(done.stderr).toContain("the last request crossed it");
    expect(JSON.parse(done.stdout).codemux.failure_code).toBe("budget-limit");
  });

  test("review a34: a result line without usage is priced from the chat record's counts", () => {
    const root = stateRoot([systemBlob("gpt-6-sol"), cursorStateBlob(20100), textBlob()]);
    const req = request({ model: "gpt-6-sol", maxBudgetUsd: 5 });
    const stream = init + answer + done;
    const built = cursorResult(finished(stream), req);
    // The adapter's usage block for such a line holds no count.
    expect(built.usage).toMatchObject({ input_tokens: null, output_tokens: null });
    const read = withCursorRecord(built, req, stream, root, new CursorSpendMonitor(5, "gpt-6-sol", "prompt", root));
    expect([read.exitCode, read.success]).toEqual([0, true]);
    expect(read.stderr).not.toContain("no list price");
    const budget = JSON.parse(read.stdout).codemux.budget;
    expect(budget).toMatchObject({ limit_usd: 5, requests: 1 });
    expect(budget.spent_usd).toBeGreaterThan(0);
    // The same counts over a lower limit fail as the limit, not as unpriced.
    const low = withCursorRecord(built, { ...req, maxBudgetUsd: 0.000001 }, stream, root, new CursorSpendMonitor(0.000001, "gpt-6-sol", "prompt", root));
    expect(JSON.parse(low.stdout).codemux.failure_code).toBe("budget-limit");
  });

  test("a recorded model without a list price stops the run after its first request", () => {
    const root = stateRoot([reasoningBlob("composer-2.5")]);
    const { sink, seen } = monitor(5, undefined, root);
    sink.push(init);
    sink.poll();
    // No request is recorded yet: nothing to price, nothing to stop.
    expect(sink.stopped).toBeNull();
    writeCursorChat(root, CHAT, [cursorStateBlob(24046)], true);
    sink.poll();
    expect(sink.stopped).toBe("budget-unpriced");
    expect(seen.stopped).toBe(1);
    const stopped = cursorStoppedResult(finished(sink.finish()), request({ maxBudgetUsd: 5 }), sink);
    expect(stopped.stderr).toContain("served by composer-2.5, which has no list price");
    expect(JSON.parse(stopped.stdout).codemux.failure_code).toBe("budget-unpriced");
  });

  test("a default-model run is priced by the recorded model", () => {
    const root = stateRoot([systemBlob("gpt-6-sol"), cursorStateBlob(24801), textBlob()]);
    const { sink } = monitor(5, undefined, root);
    sink.push(init);
    sink.poll();
    expect(sink.stopped).toBeNull();
    expect(sink.read()).toEqual({ models: ["gpt-6-sol"], requests: [24801] });
  });

  test("a run that failed before any tokens were reported or recorded gets no budget verdict", () => {
    const root = stateRoot([]);
    const sink = new CursorSpendMonitor(5, "gpt-6-sol", "prompt", root);
    const failed = { ...finished(init), success: false, exitCode: 1 };
    const done = withCursorRecord(failed, request({ model: "gpt-6-sol", maxBudgetUsd: 5 }), init, root, sink);
    expect(done.exitCode).toBe(1);
    expect(done.stderr).toBe("");
  });
});

describe("cursor --max-budget-usd on the command line", () => {
  test("a requested model without a list price is refused before any launch", () => {
    expect(() => assertCursorBudgetModel("composer-2.5", TS)).toThrow(
      "cursor keeps --max-budget-usd at codemux's list prices, and model 'composer-2.5' has none");
    expect(() => assertCursorBudgetModel("gpt-6-sol-none-fast", TS)).toThrow("has none");
    expect(() => assertCursorBudgetModel("gpt-6-sol-none", TS)).not.toThrow();
    expect(() => assertCursorBudgetModel(undefined, TS)).not.toThrow();
    expect(() => assertCursorBudgetModel("auto", TS)).not.toThrow();
  });

  test("the adapter declares the limit on run and check only", () => {
    const adapter = new CursorAdapter(() => null, { HOME: "/nonexistent-home", PATH: "/usr/bin" });
    expect(adapter.capabilities().budgetLimit).toBe(true);
    expect(adapter.recordsBudget()).toBe(false);
    expect(adapter.forMeteredCommand().recordsBudget()).toBe(true);
  });

  test("a session refuses the flag", async () => {
    const { stderr, exitCode } = await runCli(["session", "-a", "cursor", "--max-budget-usd", "5"], { PATH: minimalPath() });
    expect(exitCode).toBe(64);
    expect(stderr).toContain("--max-budget-usd is not supported on a session for cursor");
  });
});
