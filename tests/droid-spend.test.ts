import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DroidAdapter } from "../src/adapters/droid.js";
import { assertDroidRecordBudget, droidRecordBudgetTried, droidSessionRoots, DroidSpendParser } from "../src/adapters/droid-spend.js";
import { RUN_NARROW } from "../src/parity/declarations-narrow-run.js";
import { droidStreamFold } from "../src/result-envelope/droid.js";
import { RecordSpendSink, StreamSpendWatch, streamSpendResult } from "../src/stream-spend.js";
import type { RunRequest, RunResult } from "../src/types.js";
import { isUnproven, TRY_UNPROVEN_ENV, UNPROVEN_CARRIERS } from "../src/unproven-carriers.js";

/** The settings file of a Droid 0.221.0 session after a two-request run against a stand-in endpoint, recorded on
 * 2026-12-24: 2400 input and 4 output tokens in all, 1200 and 2 per request. The same run showed 1200 and 2 on disk
 * while its second request waited for the answer. */
const SETTINGS = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "droid-session-settings.json"), "utf8")) as Record<string, any>;
/** The stream of another recorded run: its first line names the session, its closing event counts 10 input and 6 output tokens. */
const STREAM = readFileSync(join(import.meta.dir, "fixtures", "events-out", "droid.native"), "utf8");
const STREAM_LINES = STREAM.trim().split("\n");
const INIT = STREAM_LINES[0]!, COMPLETION = STREAM_LINES.at(-1)!;
const SESSION = JSON.parse(INIT).session_id as string;
const STATED = { input: 1, output: 2 };
const ONE = (1200 * 1 + 2 * 2) / 1e6;
const request = (extra: Partial<RunRequest> = {}): RunRequest => ({ agent: "droid", prompt: "p", maxBudgetUsd: 1, ...extra }) as RunRequest;
const raw = (extra: Partial<RunResult> = {}): RunResult => ({ success: true, exitCode: 0, stdout: "", stderr: "", ...extra }) as RunResult;
const block = (input: number, output: number, extra: Record<string, number> = {}) =>
  ({ inputTokens: input, outputTokens: output, cacheCreationTokens: 0, cacheReadTokens: 0, thinkingTokens: 0, factoryCredits: 0, ...extra });
/** The recorded settings file with these totals. */
const settings = (own: unknown, inclusive: unknown = own, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ ...SETTINGS, tokenUsage: own, inclusiveTokenUsage: inclusive, ...extra }, null, 2);
/** The closing event with this usage. */
const completion = (usage: unknown): string => `${JSON.stringify({ ...JSON.parse(COMPLETION), usage })}\n`;
const usage = (input: number, output: number) => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, factory_credits: 0 });

const roots: string[] = [];
function watched(limit: number, stated: { input: number; output: number } | null = STATED, graceMs?: number) {
  const root = mkdtempSync(join(tmpdir(), "droid-spend-"));
  roots.push(root);
  const directory = join(root, "sessions", "-work-project");
  mkdirSync(directory, { recursive: true });
  // Another session's file in the same directory: not this run's.
  writeFileSync(join(directory, "00000000-0000-4000-8000-000000000000.settings.json"), settings(block(9_000_000, 9_000_000)));
  const watch = new StreamSpendWatch("droid", "Droid", limit, stated);
  const parser = new DroidSpendParser(watch, [join(root, "absent"), join(root, "sessions")], graceMs);
  const sink = new RecordSpendSink(droidStreamFold(), "the prompt", watch, parser, 3_600_000);
  const calls = { stops: 0, written: [] as string[], ended: 0 };
  const stop = (): void => { calls.stops++; };
  sink.start((line) => { calls.written.push(line); }, () => { calls.ended++; }, () => undefined, undefined, stop);
  const path = join(directory, `${SESSION}.settings.json`);
  return { root, watch, sink, calls, path, poll: () => sink.poll(stop), write: (content: string) => writeFileSync(path, content) };
}

const saved = process.env[TRY_UNPROVEN_ENV];
afterEach(() => {
  if (saved === undefined) delete process.env[TRY_UNPROVEN_ENV]; else process.env[TRY_UNPROVEN_ENV] = saved;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("the limit of a Droid run without a meter route, from the totals of Droid's session", () => {
  test("a run within its limit: each reading prices what the totals gained, and another session's file does not count", () => {
    const { watch, sink, calls, write, poll } = watched(1);
    write(settings(block(1200, 2)));
    poll();
    expect(watch.requests).toBe(0); // the stream has not named the session yet
    sink.push(`${INIT}\n`);
    poll();
    expect(watch.budget()).toEqual({ limit_usd: 1, spent_usd: Number(ONE.toFixed(6)), cost_source: "stated-price", requests: 1 });
    poll();
    expect(watch.requests).toBe(1);
    write(JSON.stringify(SETTINGS));
    poll();
    expect(watch.requests).toBe(2);
    sink.push(completion(usage(2400, 4)));
    sink.finish();
    expect(watch.budget()).toEqual({ limit_usd: 1, spent_usd: Number((2 * ONE).toFixed(6)), cost_source: "stated-price", requests: 2 });
    expect(watch.usage).toMatchObject({ input_tokens: 2400, output_tokens: 4, cached_input_tokens: 0 });
    expect([...watch.models]).toEqual(["custom:codemux-own-route"]);
    expect(watch.stopped).toBeNull();
    expect(watch.final(true)).toBeNull();
    expect(calls).toEqual({ stops: 0, written: ["the prompt"], ended: 1 });
  });

  test("the totals that cross the limit stop the run once", () => {
    const { watch, sink, calls, write, poll } = watched(0.001);
    sink.push(`${INIT}\n`);
    poll();
    expect(watch.stopped).toBeNull();
    write(settings(block(1200, 2)));
    poll();
    expect(watch.stopped).toBe("budget-limit");
    write(JSON.stringify(SETTINGS));
    poll(); poll();
    expect(calls.stops).toBe(1);
    expect(watch.requests).toBe(1);
    expect(watch.diagnostic("budget-limit")).toContain("reached its spend limit of 0.001 USD (0.001204 USD at the stated price over 1 model request(s)); droid was stopped");
    const envelope = streamSpendResult(raw({ stdout: "partial" }), request({ resultJson: true }), watch, "result", () => { throw new Error("not processed"); });
    expect(JSON.parse(envelope.stdout)).toMatchObject({ result: "", codemux: { agent: "droid", failure_code: "budget-limit", budget: { requests: 1, spent_usd: 0.001204 } } });
  });

  test("the totals with a subagent's session count; cache and thinking tokens are priced; a total that falls is not subtracted", () => {
    const { watch, sink, write, poll } = watched(1);
    sink.push(`${INIT}\n`);
    write(settings(block(1000, 10, { cacheReadTokens: 400, cacheCreationTokens: 100, thinkingTokens: 50 }), block(1500, 30, { cacheReadTokens: 400, cacheCreationTokens: 100, thinkingTokens: 50 })));
    poll();
    expect(watch.usage).toMatchObject({ input_tokens: 1500, output_tokens: 80, cached_input_tokens: 500 });
    write(settings(block(200, 5)));
    poll();
    expect(watch.requests).toBe(1);
    expect(watch.unpriced).toBeNull();
  });

  test("a file Droid is rewriting is read again; one that stays unreadable fails the limit, at once at the last reading", () => {
    const half = watched(1);
    half.sink.push(`${INIT}\n`);
    half.write(settings(block(1200, 2)).slice(0, 200));
    half.poll();
    expect(half.watch.requests).toBe(0);
    expect(half.watch.unpriced).toBeNull();
    half.write(settings(block(1200, 2)));
    half.poll();
    expect(half.watch.requests).toBe(1);
    const lasting = watched(1, STATED, 0);
    lasting.sink.push(`${INIT}\n`);
    symlinkSync(join(lasting.root, "sessions", "-work-project", "00000000-0000-4000-8000-000000000000.settings.json"), lasting.path);
    lasting.poll();
    expect(lasting.watch.stopped).toBe("budget-unpriced");
    expect(lasting.watch.unpriced).toContain("a session settings file codemux could not read (");
    const end = watched(1);
    end.sink.push(`${INIT}\n`);
    end.write("{");
    end.poll();
    expect(end.watch.stopped).toBeNull();
    end.sink.finish();
    expect(end.watch.final(true)).toBe("budget-unpriced");
  });

  test("fails closed: totals that cannot be read, a model without a price, a run that answered while its totals show no token", () => {
    const broken = watched(1);
    broken.sink.push(`${INIT}\n`);
    broken.write(settings({ inputTokens: 1.5, outputTokens: 2 }));
    broken.poll();
    expect(broken.watch.stopped).toBe("budget-unpriced");
    expect(broken.watch.unpriced).toBe("a session settings file without readable token totals");
    const unpriced = watched(1, null);
    unpriced.sink.push(`${INIT}\n`);
    unpriced.write(settings(block(1200, 2)));
    unpriced.poll();
    expect(unpriced.watch.unpriced).toBe("the model custom:codemux-own-route");
    // What Droid records when the provider's answers carry no usage: zeros in the file and in the closing event.
    const silent = watched(1);
    silent.sink.push(`${INIT}\n`);
    silent.write(settings(block(0, 0)));
    silent.sink.push(completion(usage(0, 0)));
    silent.sink.finish();
    expect(silent.watch.final(false)).toBeNull();
    expect(silent.watch.final(true)).toBe("budget-unpriced");
    expect(silent.watch.diagnostic("budget-unpriced")).toContain("reported no model request with token counts");
    // A session id that is not a plain name is not used as a file name.
    const odd = watched(1);
    odd.sink.push(`${JSON.stringify({ ...JSON.parse(INIT), session_id: "../x" })}\n`);
    odd.write(settings(block(1200, 2)));
    odd.poll();
    expect(odd.watch.requests).toBe(0);
  });

  test("the closing event: tokens it counts above the file are priced and added, and stop nothing; unreadable counts fail the limit", () => {
    const { watch, sink, calls, write } = watched(0.0013);
    sink.push(`${INIT}\n`);
    write(settings(block(1200, 2)));
    // The file is read at the closing event, without a reading before it.
    sink.push(completion(usage(1300, 6)));
    expect(watch.requests).toBe(1);
    expect(watch.stopped).toBeNull();
    expect(calls.stops).toBe(0);
    expect(watch.budget().spent_usd).toBe(Number((ONE + (100 + 4 * 2) / 1e6).toFixed(6)));
    sink.finish();
    expect(watch.final(true)).toBe("budget-limit");
    const processed = raw({ stdout: `${JSON.stringify({ result: "OK", codemux: { failure_code: null } })}\n` });
    const late = streamSpendResult(raw(), request({ resultJson: true, maxBudgetUsd: 0.0013 }), watch, "result", () => processed);
    expect(late).toMatchObject({ success: false, exitCode: 1 });
    expect(JSON.parse(late.stdout)).toMatchObject({ result: "OK", codemux: { failure_code: "budget-limit", budget: { requests: 1 } } });
    const cut = watched(1);
    cut.sink.push(`${INIT}\n`);
    cut.write(settings(block(1200, 2)));
    cut.sink.push(completion(undefined));
    expect(cut.watch.unpriced).toBe("a closing event without readable token counts");
    expect(cut.calls.stops).toBe(0);
  });

  test("a limit the watch cannot keep is refused before the launch", () => {
    expect(() => assertDroidRecordBudget(request({ experimentMcp: "/x.json" } as Partial<RunRequest>), STATED)).toThrow("which an --experiment-mcp run does not use");
    expect(() => assertDroidRecordBudget(request({ model: "no-such-model-in-the-table" }), null))
      .toThrow("from the token totals of Droid's session, which need a price: set CODEMUX_DROID_PROVIDER_INPUT_USD_PER_MTOK and CODEMUX_DROID_PROVIDER_OUTPUT_USD_PER_MTOK");
    expect(() => assertDroidRecordBudget(request({ model: "claude-opus-4-5" }), null)).not.toThrow();
    expect(droidSessionRoots("/h/.factory", "/h/.factory/.codemux-hermetic/x")).toEqual(["/h/.factory/sessions", "/h/.factory/.codemux-hermetic/x/.factory/sessions"]);
  });
});

describe("the Droid carrier is unproven", () => {
  const PRICE = { CODEMUX_DROID_PROVIDER_INPUT_USD_PER_MTOK: "1", CODEMUX_DROID_PROVIDER_OUTPUT_USD_PER_MTOK: "2" };
  function home(): { root: string; cwd: string; adapter: (extra?: NodeJS.ProcessEnv) => DroidAdapter } {
    const root = mkdtempSync(join(tmpdir(), "droid-spend-home-")), cwd = mkdtempSync(join(tmpdir(), "droid-spend-cwd-"));
    roots.push(root, cwd);
    mkdirSync(join(root, ".factory"));
    return { root, cwd, adapter: (extra = {}) => new DroidAdapter({ HOME: root, PATH: "/usr/bin:/bin", ...extra }).forMeteredCommand() };
  }

  test("refused as before without CODEMUX_TRY_UNPROVEN, and the cell stays a gap", () => {
    const { root, cwd, adapter } = home();
    expect(isUnproven("run.max-budget-usd.own-login", "droid")).toBe(true);
    expect(UNPROVEN_CARRIERS["run.max-budget-usd.own-login"].droid).toContain("--max-budget-usd");
    expect(RUN_NARROW["run.max-budget-usd.own-login"].gaps.some((gap) => gap.agents.includes("droid"))).toBe(true);
    delete process.env[TRY_UNPROVEN_ENV];
    expect(droidRecordBudgetTried()).toBe(false);
    expect(adapter(PRICE).recordsBudget()).toBe(false);
    expect(() => adapter(PRICE).validateRunRequest(request({ cwd, model: "claude-opus-4-5" }))).toThrow("droid has no spend limit flag; --max-budget-usd is unsupported");
    process.env[TRY_UNPROVEN_ENV] = "1";
    expect(adapter(PRICE).recordsBudget()).toBe(true);
    expect(() => adapter(PRICE).validateRunRequest(request({ cwd, model: "claude-opus-4-5" }))).not.toThrow();
    // Not a run or check command: no record route.
    expect(new DroidAdapter({ HOME: root, PATH: "/usr/bin:/bin" }).recordsBudget()).toBe(false);
    // A provider override run keeps its limit through the meter.
    expect(adapter({ CODEMUX_DROID_PROVIDER_BASE_URL: "http://127.0.0.1:9/v1", CODEMUX_DROID_PROVIDER_API_KEY: "k", CODEMUX_DROID_PROVIDER_MODEL: "m" }).recordsBudget()).toBe(false);
  });

  test("a tried launch on a Factory model gets the watch's sink, and its result carries the budget block", () => {
    const { root, cwd, adapter } = home();
    process.env[TRY_UNPROVEN_ENV] = "1";
    const own = adapter();
    const limited = request({ cwd, model: "claude-opus-4-5", resultJson: true });
    own.validateRunRequest(limited);
    const context = own.prepareRun(limited);
    try {
      expect(context.stdoutSink).toBeInstanceOf(RecordSpendSink);
      const sink = context.stdoutSink as RecordSpendSink;
      const directory = join(root, ".factory", "sessions", "-work-project");
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, `${SESSION}.settings.json`), settings(block(10, 6), block(10, 6), { model: "claude-opus-4-5" }));
      sink.push(STREAM);
      const done = own.processRunResult(raw({ stdout: sink.finish() }), limited, context);
      expect(done.success).toBe(true);
      // 10 input and 6 output tokens at the list price of the session's model (5 and 25 USD per million tokens).
      expect(JSON.parse(done.stdout)).toMatchObject({ result: "DONE", codemux: { failure_code: null,
        budget: { limit_usd: 1, spent_usd: Number(((10 * 5 + 6 * 25) / 1e6).toFixed(6)), cost_source: "price-table", requests: 1 } } });
      const plain = own.prepareRun(request({ cwd, model: "claude-opus-4-5", maxBudgetUsd: undefined }));
      expect(plain.stdoutSink).not.toBeInstanceOf(RecordSpendSink);
      own.cleanupRunSync(plain);
    } finally { own.cleanupRunSync(context); }
    expect(() => adapter().prepareRun(request({ cwd, model: "no-such-model-in-the-table" }))).toThrow("which need a price");
  });
});
