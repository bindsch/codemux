import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GeminiAdapter } from "../src/adapters/gemini.js";
import { assertGeminiRecordBudget, geminiChatRecords, geminiRecordBudgetTried, GeminiSpendParser, GeminiSpendSink } from "../src/adapters/gemini-spend.js";
import { geminiStreamFold } from "../src/gemini-stream-answer.js";
import { RUN_NARROW } from "../src/parity/declarations-narrow-run.js";
import { StreamSpendWatch, streamSpendResult } from "../src/stream-spend.js";
import type { RunRequest, RunResult } from "../src/types.js";
import { isUnproven, TRY_UNPROVEN_ENV, UNPROVEN_CARRIERS } from "../src/unproven-carriers.js";

/** The chat record of a Gemini CLI 0.60.0 run against a stand-in endpoint, recorded on 2026-12-24 and scrubbed of
 * paths: the session line, the context, the prompt, a tool call (request 1, written twice under one id), its tool
 * result and the answer (request 2). Each request counts 1200 input and 2 output tokens on gemini-3.5-flash. */
const RECORD = readFileSync(join(import.meta.dir, "fixtures", "gemini-chat-record.jsonl"), "utf8");
const RECORD_LINES = RECORD.trim().split("\n");
const FIRST_ANSWER = 4, SECOND_ANSWER = 9;
/** The stream of another recorded run (the same day): its closing event counts 10 input and 6 output tokens on the model `stand-in`. */
const STREAM = readFileSync(join(import.meta.dir, "fixtures", "events-out", "gemini.native"), "utf8");
const RESULT = STREAM.trim().split("\n").at(-1)!;
const STATED = { input: 1, output: 2 };
const ONE = (1200 * 1 + 2 * 2) / 1e6;
const request = (extra: Partial<RunRequest> = {}): RunRequest => ({ agent: "gemini", prompt: "p", maxBudgetUsd: 1, ...extra }) as RunRequest;
const raw = (extra: Partial<RunResult> = {}): RunResult => ({ success: true, exitCode: 0, stdout: "", stderr: "", ...extra }) as RunResult;
function edited(line: string, change: (message: Record<string, any>) => void): string {
  const message = JSON.parse(line);
  change(message);
  return JSON.stringify(message);
}
/** The closing event with these per-model statistics. */
const result = (models: Record<string, unknown>): string => edited(RESULT, (event) => { event.stats.models = models; });
const stats = (input: number, output: number, total = input + output, cached = 0) => ({ total_tokens: total, input_tokens: input, output_tokens: output, cached, input: input - cached });

const roots: string[] = [];
function watched(limit: number, stated: { input: number; output: number } | null = STATED, graceMs?: number) {
  const root = mkdtempSync(join(tmpdir(), "gemini-spend-"));
  roots.push(root);
  const chats = join(root, "project", "chats");
  mkdirSync(chats, { recursive: true });
  writeFileSync(join(chats, "session-2026-12-23T10-00-00000000.jsonl"), RECORD); // an earlier chat: not this run's
  const watch = new StreamSpendWatch("gemini", "Gemini CLI", limit, stated);
  const parser = new GeminiSpendParser(watch, [root, join(root, "absent")], graceMs);
  const sink = new GeminiSpendSink(geminiStreamFold(), "the prompt", watch, parser, 3_600_000);
  const calls = { stops: 0, written: [] as string[], ended: 0 };
  const stop = (): void => { calls.stops++; };
  sink.start((line) => { calls.written.push(line); }, () => { calls.ended++; }, () => undefined, undefined, stop);
  const path = join(chats, "session-2026-12-24T17-42-154b90c3.jsonl");
  return { root, watch, parser, sink, calls, path, poll: () => sink.poll(stop),
    write: (...lines: string[]) => { for (const line of lines) appendFileSync(path, `${line}\n`); } };
}

const saved = process.env[TRY_UNPROVEN_ENV];
afterEach(() => {
  if (saved === undefined) delete process.env[TRY_UNPROVEN_ENV]; else process.env[TRY_UNPROVEN_ENV] = saved;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("the limit of a Gemini CLI run without a meter route, from Gemini's chat record", () => {
  test("a recorded run within its limit: each answer is one request, a message written twice counts once, an earlier chat does not count", () => {
    const { watch, sink, calls, write, poll, parser, root } = watched(1);
    expect(geminiChatRecords([root])).toHaveLength(1);
    poll();
    expect(watch.requests).toBe(0);
    write(...RECORD_LINES.slice(0, FIRST_ANSWER + 1));
    poll();
    expect(watch.budget()).toEqual({ limit_usd: 1, spent_usd: Number(ONE.toFixed(6)), cost_source: "stated-price", requests: 1 });
    write(...RECORD_LINES.slice(FIRST_ANSWER + 1));
    poll(); poll();
    expect(watch.requests).toBe(2);
    expect(parser.records()).toHaveLength(1);
    sink.push(result({ "gemini-3.5-flash": stats(2400, 4) }));
    sink.finish();
    expect(watch.budget()).toEqual({ limit_usd: 1, spent_usd: Number((2 * ONE).toFixed(6)), cost_source: "stated-price", requests: 2 });
    expect(watch.usage).toMatchObject({ input_tokens: 2400, output_tokens: 4, cached_input_tokens: 0 });
    expect([...watch.models]).toEqual(["gemini-3.5-flash"]);
    expect(watch.stopped).toBeNull();
    expect(watch.final(true)).toBeNull();
    expect(calls).toEqual({ stops: 0, written: ["the prompt"], ended: 1 });
  });

  test("the answer that crosses the limit stops the run once, between two lines of the stream", () => {
    const { watch, calls, write, poll } = watched(0.001);
    write(...RECORD_LINES.slice(0, FIRST_ANSWER));
    poll();
    expect(watch.stopped).toBeNull();
    write(RECORD_LINES[FIRST_ANSWER]!);
    poll();
    expect(watch.stopped).toBe("budget-limit");
    write(...RECORD_LINES.slice(FIRST_ANSWER + 1));
    poll(); poll();
    expect(calls.stops).toBe(1);
    expect(watch.requests).toBe(1);
    expect(watch.diagnostic("budget-limit")).toContain("reached its spend limit of 0.001 USD (0.001204 USD at the stated price over 1 model request(s)); gemini was stopped");
  });

  test("a line Gemini has not finished writing is left for the next reading", () => {
    const { watch, path, poll } = watched(1);
    const answer = RECORD_LINES[FIRST_ANSWER]!;
    appendFileSync(path, answer.slice(0, 80));
    poll();
    expect(watch.requests).toBe(0);
    expect(watch.unpriced).toBeNull();
    appendFileSync(path, `${answer.slice(80)}\n`);
    poll();
    expect(watch.requests).toBe(1);
  });

  test("thinking and tool tokens are priced as output, and the cached part of the prompt at the cached price", () => {
    const { watch, write, poll } = watched(1);
    write(edited(RECORD_LINES[FIRST_ANSWER]!, (message) => { message.tokens = { input: 1000, output: 10, cached: 400, thoughts: 50, tool: 5, total: 1065 }; }));
    poll();
    expect(watch.usage).toMatchObject({ input_tokens: 600, output_tokens: 65, cached_input_tokens: 400 });
  });

  test("fails closed: an answer without counts, a count that is missing, a model without a price", () => {
    const silent = watched(1);
    silent.write(edited(RECORD_LINES[FIRST_ANSWER]!, (message) => { delete message.tokens; }));
    silent.poll();
    expect(silent.watch.stopped).toBe("budget-unpriced");
    expect(silent.calls.stops).toBe(1);
    expect(silent.watch.diagnostic("budget-unpriced")).toContain("Gemini CLI reported a model answer whose record carries no token counts, which codemux cannot price");
    const partial = watched(1);
    partial.write(edited(RECORD_LINES[FIRST_ANSWER]!, (message) => { delete message.tokens.total; }));
    partial.poll();
    expect(partial.watch.unpriced).toBe("a model answer whose record lacks a token count");
    const unpriced = watched(1, null);
    unpriced.write(RECORD_LINES[FIRST_ANSWER]!);
    unpriced.poll();
    expect(unpriced.watch.unpriced).toBe("the model gemini-3.5-flash");
    // A run that answered while its record holds no request.
    const empty = watched(1);
    empty.sink.push(`${result({ "gemini-3.5-flash": stats(1200, 2) })}\n`);
    empty.sink.finish();
    expect(empty.watch.final(false)).toBeNull();
    expect(empty.watch.final(true)).toBe("budget-unpriced");
  });

  test("a record that cannot be read fails the limit after the grace time, and at once at the last reading", () => {
    const lasting = watched(1, STATED, 0);
    symlinkSync(join(lasting.root, "project", "chats", "session-2026-12-23T10-00-00000000.jsonl"), lasting.path);
    lasting.poll();
    expect(lasting.watch.stopped).toBe("budget-unpriced");
    expect(lasting.watch.unpriced).toContain("a chat record codemux could not read (");
    const moment = watched(1);
    symlinkSync(join(moment.root, "project", "chats", "session-2026-12-23T10-00-00000000.jsonl"), moment.path);
    moment.poll();
    expect(moment.watch.stopped).toBeNull();
    moment.sink.finish();
    expect(moment.watch.final(true)).toBe("budget-unpriced");
  });

  test("the closing event: tokens the statistics count above the record are priced by model and added, and stop nothing", () => {
    const { watch, sink, calls, write } = watched(0.0025);
    write(...RECORD_LINES);
    // The record is read at the closing event, without a reading before it.
    sink.push(`${result({ "gemini-3.5-flash": stats(2500, 4, 2544, 50), "gemini-3.5-flash-lite": stats(300, 20) })}\n`);
    expect(watch.requests).toBe(2);
    expect(watch.stopped).toBeNull();
    expect(calls.stops).toBe(0);
    // 100 more input tokens (50 of them cached, at the input price here) and 40 more output tokens on the first model, and the router's model whole.
    expect(watch.budget().spent_usd).toBe(Number((2 * ONE + (100 + 40 * 2) / 1e6 + (300 + 20 * 2) / 1e6).toFixed(6)));
    expect([...watch.models]).toEqual(["gemini-3.5-flash", "gemini-3.5-flash-lite"]);
    sink.finish();
    expect(watch.final(true)).toBe("budget-limit");
    const processed = raw({ stdout: `${JSON.stringify({ response: "OK", codemux: { failure_code: null } })}\n` });
    const late = streamSpendResult(raw(), request({ resultJson: true, maxBudgetUsd: 0.0025 }), watch, "response", () => processed);
    expect(late).toMatchObject({ success: false, exitCode: 1 });
    expect(JSON.parse(late.stdout)).toMatchObject({ response: "OK", codemux: { failure_code: "budget-limit", budget: { requests: 2 } } });
  });

  test("review a34: record lines that name no model are not counted again by the closing statistics", () => {
    const { watch, sink, write } = watched(1);
    write(...RECORD_LINES.map((line) => line.includes('"type":"gemini"') ? edited(line, (message) => { delete message.model; }) : line));
    sink.push(`${result({ "gemini-3.5-flash": stats(2400, 4) })}\n`);
    expect(watch.requests).toBe(2);
    expect(watch.budget().spent_usd).toBe(Number((2 * ONE).toFixed(6)));
    // What the statistics count above the unnamed lines is still added.
    const more = watched(1);
    more.write(...RECORD_LINES.map((line) => line.includes('"type":"gemini"') ? edited(line, (message) => { delete message.model; }) : line));
    more.sink.push(`${result({ "gemini-3.5-flash": stats(2500, 4) })}\n`);
    expect(more.watch.budget().spent_usd).toBe(Number((2 * ONE + 100 / 1e6).toFixed(6)));
  });

  test("the closing event: statistics that cannot be read fail the limit; a model the table does not price fails it too", () => {
    const cut = watched(1);
    cut.write(...RECORD_LINES);
    cut.sink.push(`${edited(RESULT, (event) => { delete event.stats; })}\n`);
    expect(cut.watch.unpriced).toBe("a closing event without readable statistics");
    expect(cut.calls.stops).toBe(0);
    const fraction = watched(1);
    fraction.write(...RECORD_LINES);
    fraction.sink.push(`${result({ "gemini-3.5-flash": { ...stats(2400, 4), output_tokens: 1.5 } })}\n`);
    expect(fraction.watch.unpriced).toBe("a closing event without readable token counts");
    const other = watched(1, null);
    other.sink.push(`${result({ "no-such-model-in-the-table": stats(10, 6) })}\n`);
    expect(other.watch.unpriced).toBe("the model no-such-model-in-the-table");
  });

  test("a stopped run gets codemux's envelope with the counted usage", () => {
    const { watch, write, poll } = watched(0.001);
    write(...RECORD_LINES.slice(0, FIRST_ANSWER + 1));
    poll();
    const envelope = streamSpendResult(raw({ stdout: "partial" }), request({ resultJson: true }), watch, "response", () => { throw new Error("not processed"); });
    expect(envelope).toMatchObject({ success: false, exitCode: 1 });
    expect(JSON.parse(envelope.stdout)).toMatchObject({ response: "", codemux: { agent: "gemini", failure_code: "budget-limit", served_model: null, budget: { requests: 1, spent_usd: 0.001204 } } });
    expect(RECORD_LINES[SECOND_ANSWER]).toContain('"content":"OK"');
  });

  test("a limit the watch cannot keep is refused before the launch", () => {
    expect(() => assertGeminiRecordBudget(request({ experimentMcp: "/x.json" } as Partial<RunRequest>), STATED)).toThrow("which an --experiment-mcp run does not use");
    expect(() => assertGeminiRecordBudget(request({ model: "gemini-2.5-flash" }), null))
      .toThrow("from the token counts of Gemini's chat record, which need a price: set CODEMUX_GEMINI_PROVIDER_INPUT_USD_PER_MTOK and CODEMUX_GEMINI_PROVIDER_OUTPUT_USD_PER_MTOK");
    expect(() => assertGeminiRecordBudget(request(), STATED)).not.toThrow();
  });
});

describe("the Gemini carrier is unproven", () => {
  const PRICE = { CODEMUX_GEMINI_PROVIDER_INPUT_USD_PER_MTOK: "1", CODEMUX_GEMINI_PROVIDER_OUTPUT_USD_PER_MTOK: "2" };
  function home(settings?: unknown): { root: string; cwd: string; adapter: (extra?: NodeJS.ProcessEnv) => GeminiAdapter } {
    const root = mkdtempSync(join(tmpdir(), "gemini-spend-home-"));
    roots.push(root);
    mkdirSync(join(root, ".gemini"));
    // The working directory is outside the home: Gemini refuses a directory under a .gemini settings file.
    const cwd = mkdtempSync(join(tmpdir(), "gemini-spend-cwd-"));
    roots.push(cwd);
    if (settings !== undefined) writeFileSync(join(root, ".gemini", "settings.json"), JSON.stringify(settings));
    return { root, cwd, adapter: (extra = {}) => new GeminiAdapter({ HOME: root, PATH: "/usr/bin:/bin", ...extra }).forMeteredCommand() };
  }
  const GOOGLE = { security: { auth: { selectedType: "oauth-personal" } } };

  test("refused as before without CODEMUX_TRY_UNPROVEN, and the cell stays a gap", () => {
    const { root, cwd, adapter } = home(GOOGLE);
    expect(isUnproven("run.max-budget-usd.own-login", "gemini")).toBe(true);
    expect(UNPROVEN_CARRIERS["run.max-budget-usd.own-login"].gemini).toContain("--max-budget-usd");
    expect(RUN_NARROW["run.max-budget-usd.own-login"].gaps.some((gap) => gap.agents.includes("gemini"))).toBe(true);
    delete process.env[TRY_UNPROVEN_ENV];
    expect(geminiRecordBudgetTried()).toBe(false);
    expect(adapter(PRICE).recordsBudget()).toBe(false);
    expect(() => adapter(PRICE).validateRunRequest(request({ cwd }))).toThrow("gemini has no spend limit flag; --max-budget-usd is unsupported");
    process.env[TRY_UNPROVEN_ENV] = "1";
    expect(adapter(PRICE).recordsBudget()).toBe(true);
    expect(() => adapter(PRICE).validateRunRequest(request({ cwd }))).not.toThrow();
    // Not a run or check command: no record route.
    expect(new GeminiAdapter({ HOME: root, PATH: "/usr/bin:/bin" }).recordsBudget()).toBe(false);
    // A provider override run keeps its limit through the meter.
    expect(adapter({ CODEMUX_GEMINI_PROVIDER_BASE_URL: "http://127.0.0.1:9", CODEMUX_GEMINI_PROVIDER_API_KEY: "k", CODEMUX_GEMINI_PROVIDER_MODEL: "m" }).recordsBudget()).toBe(false);
  });

  test("an API-key login keeps the meter; a tried launch on a Google account login gets the watch's sink", () => {
    const keyed = home({ security: { auth: { selectedType: "gemini-api-key" } } });
    const google = home(GOOGLE);
    process.env[TRY_UNPROVEN_ENV] = "1";
    const metered = keyed.adapter({ ...PRICE, GEMINI_API_KEY: "k" });
    metered.validateRunRequest(request({ cwd: keyed.cwd }));
    expect(metered.recordsBudget()).toBe(false);
    const own = google.adapter(PRICE);
    const limited = request({ cwd: google.cwd, resultJson: true });
    own.validateRunRequest(limited);
    const context = own.prepareRun(limited);
    try {
      expect(context.stdoutSink).toBeInstanceOf(GeminiSpendSink);
      const sink = context.stdoutSink as GeminiSpendSink;
      // The run's record, in the private home a --result-json run starts from.
      const chats = join(context.geminiHermeticHome!.home, ".gemini", "tmp", "project", "chats");
      mkdirSync(chats, { recursive: true });
      writeFileSync(join(chats, "session-2026-12-24T17-42-154b90c3.jsonl"), RECORD);
      sink.push(STREAM);
      const done = own.processRunResult(raw({ stdout: sink.finish() }), limited, context);
      expect(done.success).toBe(true);
      // Two recorded requests, and the 10 input and 6 output tokens the closing event counts on a model the record does not name.
      expect(JSON.parse(done.stdout).codemux).toMatchObject({ failure_code: null,
        budget: { limit_usd: 1, spent_usd: Number((2 * ONE + (10 + 6 * 2) / 1e6).toFixed(6)), cost_source: "stated-price", requests: 2 } });
      const plain = own.prepareRun(request({ cwd: google.cwd, maxBudgetUsd: undefined }));
      expect(plain.stdoutSink).not.toBeInstanceOf(GeminiSpendSink);
      own.cleanupRunSync(plain);
    } finally { own.cleanupRunSync(context); }
    expect(() => google.adapter().prepareRun(limited)).toThrow("which need a price");
  });
});
