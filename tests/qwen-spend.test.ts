import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QwenAdapter } from "../src/adapters/qwen.js";
import { assertQwenRecordBudget, QwenSpendParser, qwenRecordBudgetTried } from "../src/adapters/qwen-spend.js";
import { RUN_NARROW } from "../src/parity/declarations-narrow-run.js";
import { qwenStreamFold } from "../src/qwen-stream-answer.js";
import { StreamSpendSink, StreamSpendWatch, streamSpendResult } from "../src/stream-spend.js";
import type { RunRequest, RunResult } from "../src/types.js";
import { isUnproven, TRY_UNPROVEN_ENV, UNPROVEN_CARRIERS } from "../src/unproven-carriers.js";

/** A run of Qwen Code 0.24.0 against a stand-in endpoint, recorded on 2026-12-24: the init line, a state line, a
 * tool call (request 1), its tool result, the answer (request 2) and the result message. */
const RECORDED = readFileSync(join(import.meta.dir, "fixtures", "events-out", "qwen.native"), "utf8");
const LINES = RECORDED.trim().split("\n");
const [, , TOOL_CALL, TOOL_RESULT, ANSWER, RESULT] = LINES as [string, string, string, string, string, string];
const STATED = { input: 1, output: 2 };
const request = (extra: Partial<RunRequest> = {}): RunRequest => ({ agent: "qwen", prompt: "p", maxBudgetUsd: 1, ...extra }) as RunRequest;
const raw = (extra: Partial<RunResult> = {}): RunResult => ({ success: true, exitCode: 0, stdout: "", stderr: "", ...extra }) as RunResult;
/** A recorded line with fields of its message replaced. */
function edited(line: string, change: (message: Record<string, any>) => void): string {
  const message = JSON.parse(line);
  change(message);
  return JSON.stringify(message);
}
const withUsage = (line: string, usage: unknown): string => edited(line, (message) => { message.message.usage = usage; });

function watched(limit: number, stated: { input: number; output: number } | null = STATED) {
  const watch = new StreamSpendWatch("qwen", "Qwen Code", limit, stated);
  const sink = new StreamSpendSink(qwenStreamFold(), "the prompt", watch, new QwenSpendParser(watch));
  const calls = { stops: 0, written: [] as string[], ended: 0 };
  sink.start((line) => { calls.written.push(line); }, () => { calls.ended++; }, () => undefined, undefined, () => { calls.stops++; });
  return { watch, sink, calls, lines: (...lines: string[]) => { for (const line of lines) sink.push(`${line}\n`); } };
}

const saved = process.env[TRY_UNPROVEN_ENV];
afterEach(() => { if (saved === undefined) delete process.env[TRY_UNPROVEN_ENV]; else process.env[TRY_UNPROVEN_ENV] = saved; });

describe("the limit of a Qwen Code run without a meter route, from the usage of Qwen's stream", () => {
  test("a recorded run within its limit: two requests are counted, and the run's own sink gets the stream unchanged", () => {
    const { watch, sink, calls } = watched(1);
    // Chunks that cut lines apart.
    for (let offset = 0; offset < RECORDED.length; offset += 97) sink.push(RECORDED.slice(offset, offset + 97));
    const alone = qwenStreamFold();
    alone.push(RECORDED);
    expect(sink.finish()).toBe(alone.finish());
    expect(watch.budget()).toEqual({ limit_usd: 1, spent_usd: Number((10e-6 + 12e-6).toFixed(6)), cost_source: "stated-price", requests: 2 });
    expect(watch.usage).toMatchObject({ input_tokens: 10, output_tokens: 6, cached_input_tokens: 0, total_tokens: 16 });
    expect(watch.stopped).toBeNull();
    expect(watch.final(true)).toBeNull();
    expect(calls).toEqual({ stops: 0, written: ["the prompt"], ended: 1 });
  });

  test("the request that crosses the limit stops the run once, and later lines are not counted", () => {
    const { watch, calls, lines } = watched(0.00001);
    lines(LINES[0]!, LINES[1]!);
    expect(watch.stopped).toBeNull();
    lines(TOOL_CALL);
    expect(watch.stopped).toBe("budget-limit");
    lines(TOOL_RESULT, ANSWER, RESULT);
    expect(calls.stops).toBe(1);
    expect(watch.requests).toBe(1);
    expect(watch.diagnostic("budget-limit")).toContain("reached its spend limit of 0.00001 USD (0.000011 USD at the stated price over 1 model request(s)); qwen was stopped");
  });

  test("a request printed as two messages is one request: the earlier message carries zeros", () => {
    const { watch, lines } = watched(1);
    lines(withUsage(ANSWER, { input_tokens: 0, output_tokens: 0 }), TOOL_CALL, TOOL_RESULT, ANSWER, RESULT);
    expect(watch.requests).toBe(2);
    expect(watch.final(true)).toBeNull();
  });

  test("a request whose messages carry no count is unpriced at its tool result, and at the result message", () => {
    const tool = watched(1);
    tool.lines(withUsage(TOOL_CALL, { input_tokens: 0, output_tokens: 0 }));
    expect(tool.watch.stopped).toBeNull();
    tool.lines(TOOL_RESULT);
    expect(tool.watch.stopped).toBe("budget-unpriced");
    expect(tool.calls.stops).toBe(1);
    expect(tool.watch.diagnostic("budget-unpriced")).toContain("Qwen Code reported a model request whose messages carry no token count, which codemux cannot price");
    const last = watched(1);
    last.lines(TOOL_CALL, TOOL_RESULT, withUsage(ANSWER, { input_tokens: 0, output_tokens: 0 }), edited(RESULT, (message) => { message.usage = { input_tokens: 5, output_tokens: 3 }; }));
    expect(last.watch.stopped).toBe("budget-unpriced");
    // A subagent's tool result does not end the main agent's request.
    const sub = watched(1);
    sub.lines(withUsage(TOOL_CALL, { input_tokens: 0, output_tokens: 0 }), edited(TOOL_RESULT, (message) => { message.parent_tool_use_id = "call_1"; }));
    expect(sub.watch.stopped).toBeNull();
  });

  test("a subagent's message stops the run as budget-unpriced: its requests carry no counts", () => {
    const { watch, lines } = watched(1);
    lines(TOOL_CALL, TOOL_RESULT, edited(ANSWER, (message) => { message.parent_tool_use_id = "call_standin_1"; }));
    expect(watch.stopped).toBe("budget-unpriced");
    expect(watch.unpriced).toContain("a subagent's model request");
  });

  test("a result message that counts more than the assistant messages is unpriced", () => {
    const { watch, lines } = watched(1);
    lines(TOOL_CALL, TOOL_RESULT, ANSWER, edited(RESULT, (message) => { message.usage.input_tokens = 900; }));
    expect(watch.stopped).toBe("budget-unpriced");
    expect(watch.unpriced).toBe("900 input and 6 output tokens in its result message where its assistant messages count 10 and 6 (a subagent's or an internal request)");
  });

  test("prices: the list price of the model the message names, no price, cached input, and a total above input plus output", () => {
    const named = (model: string): string => edited(ANSWER, (message) => { message.message.model = model; message.message.usage = { input_tokens: 1000, output_tokens: 10, cache_read_input_tokens: 400, total_tokens: 1010 }; });
    const list = watched(1, null);
    list.lines(named("gpt-5-mini"));
    // gpt-5-mini: 0.25 and 2 USD per million tokens, cached input 0.025.
    expect(list.watch.budget()).toMatchObject({ cost_source: "price-table", requests: 1 });
    expect(list.watch.usage).toMatchObject({ input_tokens: 600, cached_input_tokens: 400, output_tokens: 10 });
    expect(list.watch.usd).toBeGreaterThan(0);
    const none = watched(1, null);
    none.lines(TOOL_CALL);
    expect(none.watch.stopped).toBe("budget-unpriced");
    expect(none.watch.unpriced).toBe("the model stand-in");
    const thinking = watched(1);
    thinking.lines(withUsage(ANSWER, { input_tokens: 100, output_tokens: 10, total_tokens: 150 }));
    expect(thinking.watch.usage).toMatchObject({ input_tokens: 100, output_tokens: 50 });
    const inconsistent = watched(1);
    inconsistent.lines(withUsage(ANSWER, { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 11 }));
    expect(inconsistent.watch.stopped).toBe("budget-unpriced");
  });

  test("a line the watch cannot read is unpriced, and a run that answered without a counted request too", () => {
    const cut = watched(1);
    cut.lines(TOOL_CALL.slice(0, 200));
    expect(cut.watch.unpriced).toBe("a message line codemux could not read");
    const absent = watched(1);
    absent.lines(edited(ANSWER, (message) => { delete message.message.usage; }));
    expect(absent.watch.unpriced).toBe("an assistant message without readable token counts");
    const silent = watched(1);
    silent.lines(LINES[0]!);
    expect(silent.watch.final(false)).toBeNull();
    expect(silent.watch.final(true)).toBe("budget-unpriced");
    expect(silent.watch.diagnostic("budget-unpriced")).toContain("reported no model request with token counts");
    // A last line without a newline is read when the stream ends.
    const tail = watched(0.00001);
    tail.sink.push(TOOL_CALL);
    expect(tail.watch.requests).toBe(0);
    tail.sink.finish();
    expect(tail.watch.stopped).toBe("budget-limit");
  });

  test("the result: a stopped run gets codemux's envelope, and a run that ended gets the budget block and the verdict", () => {
    const stopped = watched(0.00001);
    stopped.lines(TOOL_CALL);
    const envelope = streamSpendResult(raw({ stdout: "partial" }), request({ resultJson: true }), stopped.watch, "result", () => { throw new Error("not processed"); });
    expect(envelope).toMatchObject({ success: false, exitCode: 1 });
    expect(JSON.parse(envelope.stdout)).toMatchObject({ result: "", codemux: { agent: "qwen", failure_code: "budget-limit", served_model: null, budget: { requests: 1, spent_usd: 0.000011 } } });
    expect(streamSpendResult(raw(), request(), stopped.watch, "result", () => raw()).stdout).toBe("");
    const within = watched(1);
    within.lines(TOOL_CALL, TOOL_RESULT, ANSWER, RESULT);
    const processed = raw({ stdout: `${JSON.stringify({ result: "DONE", codemux: { failure_code: null } })}\n` });
    const done = streamSpendResult(raw(), request({ resultJson: true }), within.watch, "result", () => processed);
    expect(done.success).toBe(true);
    expect(JSON.parse(done.stdout).codemux).toEqual({ failure_code: null, budget: { limit_usd: 1, spent_usd: 0.000022, cost_source: "stated-price", requests: 2 } });
    // The last request crossed the limit: the run ended by itself and fails.
    const crossed = watched(0.00002);
    crossed.lines(TOOL_CALL, TOOL_RESULT);
    crossed.watch.count({ model: "stand-in", input: 5, output: 3, cacheRead: 0, cacheWrite: 0 });
    const late = streamSpendResult(raw(), request({ resultJson: true }), crossed.watch, "result", () => processed);
    expect(late).toMatchObject({ success: false, exitCode: 1 });
    expect(JSON.parse(late.stdout).codemux.failure_code).toBe("budget-limit");
    expect(late.stderr).toContain("the last request crossed it");
  });

  test("a limit the watch cannot keep is refused before the launch", () => {
    expect(() => assertQwenRecordBudget(request({ experimentMcp: "/x.json" } as Partial<RunRequest>), STATED)).toThrow("which an --experiment-mcp run does not use");
    expect(() => assertQwenRecordBudget(request(), null)).toThrow("which need a price: set CODEMUX_QWEN_PROVIDER_INPUT_USD_PER_MTOK and CODEMUX_QWEN_PROVIDER_OUTPUT_USD_PER_MTOK");
    expect(() => assertQwenRecordBudget(request({ model: "no-such-model-in-the-table" }), null)).toThrow("which need a price");
    expect(() => assertQwenRecordBudget(request({ model: "gpt-5-mini" }), null)).not.toThrow();
    expect(() => assertQwenRecordBudget(request(), STATED)).not.toThrow();
  });
});

describe("the Qwen carrier is unproven", () => {
  const PRICE = { CODEMUX_QWEN_PROVIDER_INPUT_USD_PER_MTOK: "1", CODEMUX_QWEN_PROVIDER_OUTPUT_USD_PER_MTOK: "2" };
  function home(settings?: unknown): { root: string; adapter: (extra?: NodeJS.ProcessEnv) => QwenAdapter } {
    const root = mkdtempSync(join(tmpdir(), "qwen-spend-"));
    mkdirSync(join(root, ".qwen"));
    if (settings !== undefined) writeFileSync(join(root, ".qwen", "settings.json"), JSON.stringify(settings));
    return { root, adapter: (extra = {}) => new QwenAdapter(() => "/opt/bin/qwen", { HOME: root, PATH: "/usr/bin:/bin", ...extra }).forMeteredCommand() };
  }

  test("refused as before without CODEMUX_TRY_UNPROVEN, and the cell stays a gap", () => {
    const { root, adapter } = home();
    try {
      expect(isUnproven("run.max-budget-usd.own-login", "qwen")).toBe(true);
      expect(UNPROVEN_CARRIERS["run.max-budget-usd.own-login"].qwen).toContain("--max-budget-usd");
      expect(RUN_NARROW["run.max-budget-usd.own-login"].gaps.some((gap) => gap.agents.includes("qwen"))).toBe(true);
      delete process.env[TRY_UNPROVEN_ENV];
      expect(qwenRecordBudgetTried()).toBe(false);
      expect(adapter(PRICE).recordsBudget()).toBe(false);
      expect(() => adapter(PRICE).validateRunRequest(request({ cwd: root }))).toThrow("qwen has no spend limit flag; --max-budget-usd is unsupported");
      process.env[TRY_UNPROVEN_ENV] = "1";
      expect(adapter(PRICE).recordsBudget()).toBe(true);
      expect(() => adapter(PRICE).validateRunRequest(request({ cwd: root }))).not.toThrow();
      // Not a run or check command: no record route.
      expect(new QwenAdapter(() => "/opt/bin/qwen", { HOME: root, PATH: "/usr/bin:/bin" }).recordsBudget()).toBe(false);
      // A provider override run keeps its limit through the meter.
      expect(adapter({ CODEMUX_QWEN_PROVIDER_BASE_URL: "http://127.0.0.1:9/v1", CODEMUX_QWEN_PROVIDER_API_KEY: "k", CODEMUX_QWEN_PROVIDER_MODEL: "m" }).recordsBudget()).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("a login with a meter route keeps the meter; a tried launch without one gets the watch's sink", () => {
    const routed = home({ security: { auth: { selectedType: "openai", baseUrl: "http://127.0.0.1:9/v1" } }, model: { name: "m" } });
    const oauth = home({ security: { auth: { selectedType: "qwen-oauth" } } });
    process.env[TRY_UNPROVEN_ENV] = "1";
    try {
      const metered = routed.adapter(PRICE);
      metered.validateRunRequest(request({ cwd: routed.root }));
      expect(metered.recordsBudget()).toBe(false);
      const own = oauth.adapter(PRICE);
      const limited = request({ cwd: oauth.root, resultJson: true });
      own.validateRunRequest(limited);
      const context = own.prepareRun(limited);
      try {
        expect(context.stdoutSink).toBeInstanceOf(StreamSpendSink);
        const sink = context.stdoutSink as StreamSpendSink;
        sink.push(RECORDED);
        const result = own.processRunResult(raw({ stdout: sink.finish() }), limited, context);
        expect(result.success).toBe(true);
        expect(JSON.parse(result.stdout)).toMatchObject({ result: "DONE", codemux: { failure_code: null, budget: { requests: 2, cost_source: "stated-price" } } });
        // Without a limit the run keeps its plain fold.
        const plain = own.prepareRun(request({ cwd: oauth.root, maxBudgetUsd: undefined }));
        expect(plain.stdoutSink).not.toBeInstanceOf(StreamSpendSink);
        own.cleanupRunSync(plain);
      } finally { own.cleanupRunSync(context); }
      expect(() => oauth.adapter().prepareRun(limited)).toThrow("which need a price");
    } finally {
      rmSync(routed.root, { recursive: true, force: true });
      rmSync(oauth.root, { recursive: true, force: true });
    }
  });
});
