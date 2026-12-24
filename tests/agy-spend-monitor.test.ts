/** The spend limit and the recorded token counts of an agy run on its own
 * login (src/adapters/agy-spend-monitor.ts). Fixtures only: a synthetic
 * conversation database and a stand-in child; no harness and no model is
 * started. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgyAdapter } from "../src/adapters/agy.js";
import { AgySpendMonitor, agyRecordedSpend, agyStoppedResult, attachAgySpendMonitor, withAgyRecordedSpend } from "../src/adapters/agy-spend-monitor.js";
import { parseAgyModelRequest } from "../src/agy-experiment-evidence.js";
import { runCapturedCommand } from "../src/process-runner.js";
import type { RunRequest, RunResult } from "../src/types.js";
import { agyModelRequestBytes, writeAgyConversation } from "./helpers/agy-conversation.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-agy-spend-test-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const ID = "5e14ec83-a7a4-4bfc-b3fc-a0c1d2e3f405";
type Usage = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
type Row = [model: string | null, usage?: Usage];
const row = ([model, usage]: Row): Buffer => agyModelRequestBytes([], [], model, usage);
let homes = 0;
const homeWith = (rows: Row[], id = ID): string => {
  const home = join(root, `home-${homes++}`), conversations = join(home, ".gemini", "antigravity-cli", "conversations");
  mkdirSync(conversations, { recursive: true });
  writeAgyConversation(join(conversations, `${id}.db`), rows.map(row));
  return home;
};
// The two requests of the live run of 2026-12-12 (Linux, agy 1.5.29).
const FIRST: Row = ["gemini-4-hydrogen", { input: 10030, output: 63 }];
const SECOND: Row = ["gemini-4-hydrogen", { input: 2163, output: 54, cacheRead: 7981 }];
// gemini-4-hydrogen: 1.5 input, 7.5 output, 0.075 cached input, USD per million tokens.
const usd = (input: number, output: number, cached = 0): number => (input * 1.5 + output * 7.5 + cached * 0.075) / 1e6;
const TS = "2026-12-12T00:00:00.000Z";
const init = `${JSON.stringify({ event: "init", conversation_id: ID, init: {} })}\n`;
const resultFrame = (input: number, output: number, cacheRead: number): string => `${JSON.stringify({ event: "result", result: {
  conversation_id: ID, status: "SUCCESS", response: "OK", usage: { input_tokens: input, output_tokens: output, cache_read_tokens: cacheRead, total_tokens: input + output } } })}\n`;
const request: RunRequest = { agent: "agy", prompt: "synthetic", autonomy: "high", model: "gemini-4-hydrogen-low", resultJson: true, maxBudgetUsd: 0.01 };
const ownLogin = (home = "/nonexistent-home"): AgyAdapter => new AgyAdapter({ PATH: "", HOME: home });

describe("agy request record: usage", () => {
  test("a row's ModelUsageStats is read by field number, and a row without counts has no usage", () => {
    expect(parseAgyModelRequest(0, row(SECOND)).usage).toEqual({ input: 2163, output: 54, cacheRead: 7981, cacheWrite: 0 });
    expect(parseAgyModelRequest(0, row(["gemini-4-hydrogen", { cacheWrite: 5 }])).usage).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 5 });
    // The model enum alone (a request that got no answer) is not a count.
    expect(parseAgyModelRequest(0, row([null, {}])).usage).toBeUndefined();
    expect(parseAgyModelRequest(0, row(["gemini-4-hydrogen"])).usage).toBeUndefined();
  });

  test("the recorded requests are summed and priced at list prices by served model", () => {
    const requests = [FIRST, SECOND, [null, {}] as Row].map((entry, index) => parseAgyModelRequest(index, row(entry)));
    const spend = agyRecordedSpend(requests, "gemini-4-hydrogen-low", TS);
    expect(spend.requests).toBe(2);
    expect(spend.usage).toEqual({ input_tokens: 12193, output_tokens: 117, cached_input_tokens: 7981, total_tokens: 20291, cost_usd: null });
    expect(spend.usd).toBeCloseTo(usd(12193, 117, 7981), 12);
    expect(spend.unpriced).toBeNull();
    expect(spend.servedModel).toBe("gemini-4-hydrogen");
    expect(agyRecordedSpend([], undefined, TS)).toMatchObject({ requests: 0, usd: 0, unpriced: null, servedModel: null });
  });

  test("a recorded model without a list price is named, and the priced requests still count", () => {
    const requests = [FIRST, ["synthetic-unlisted-model", { input: 5, output: 1 }] as Row].map((entry, index) => parseAgyModelRequest(index, row(entry)));
    const spend = agyRecordedSpend(requests, "gemini-4-hydrogen-low", TS);
    expect(spend.unpriced).toBe("synthetic-unlisted-model");
    expect(spend.usd).toBeCloseTo(usd(10030, 63), 12);
    expect(spend.servedModel).toBeNull();
  });
});

describe("agy spend monitor", () => {
  const started = (monitor: AgySpendMonitor) => {
    const calls = { written: [] as string[], ended: 0, stopped: 0, aborted: 0 };
    monitor.start((line) => calls.written.push(line), () => { calls.ended += 1; }, () => { calls.aborted += 1; }, undefined, () => { calls.stopped += 1; });
    return calls;
  };

  test("it writes the prompt once, and stops the run once when the recorded requests cross the limit", () => {
    const below = new AgySpendMonitor(1, "gemini-4-hydrogen-low", "PROMPT\n", [undefined, homeWith([FIRST, SECOND])], 60_000);
    const quiet = started(below);
    expect(quiet).toMatchObject({ written: ["PROMPT\n"], ended: 1 });
    below.poll(); // no conversation id on stdout yet
    below.push(init);
    below.poll();
    expect(below.stopped).toBeNull();
    expect(quiet.stopped).toBe(0);
    expect(below.finish()).toBe(init);

    // One request (0.0155 USD) is past a limit of 0.01.
    const over = new AgySpendMonitor(0.01, "gemini-4-hydrogen-low", "PROMPT\n", [homeWith([FIRST])], 60_000);
    const calls = started(over);
    over.push(init);
    over.poll();
    over.poll();
    expect(over.stopped).toBe("budget-limit");
    expect(calls).toMatchObject({ stopped: 1, aborted: 0, ended: 1 });
    over.finish();
  });

  test("a model without a list price stops the run: the limit cannot be kept over it", () => {
    const monitor = new AgySpendMonitor(5, undefined, "PROMPT\n", [homeWith([["synthetic-unlisted-model", { input: 5, output: 1 }]])], 60_000);
    const calls = started(monitor);
    monitor.push(init);
    monitor.poll();
    expect(monitor.stopped).toBe("budget-unpriced");
    expect(calls.stopped).toBe(1);
    monitor.finish();
  });

  test("an unreadable record changes nothing during the run", () => {
    const monitor = new AgySpendMonitor(0.01, undefined, "PROMPT\n", [join(root, "absent")], 60_000);
    const calls = started(monitor);
    monitor.push(init);
    monitor.poll();
    expect(monitor.stopped).toBeNull();
    expect(calls.stopped).toBe(0);
    monitor.finish();
  });

  test("the runner's stop ends a live child and returns its output as a failed run", async () => {
    const home = homeWith([FIRST]);
    const monitor = new AgySpendMonitor(0.01, "gemini-4-hydrogen-low", "PROMPT\n", [home], 20);
    // The stand-in reads its prompt, prints an init frame, and stays alive like a run between two requests.
    const child = `const text = await Bun.stdin.text(); if (text !== "PROMPT\\n") process.exit(9);
      process.stdout.write(${JSON.stringify(init)}); setInterval(() => {}, 1000);`;
    const result = await runCapturedCommand([process.execPath, "-e", child], { cwd: root, env: {}, timeoutMs: 20_000, stdoutSink: monitor });
    expect(monitor.stopped).toBe("budget-limit");
    expect(result.success).toBe(false);
    expect(result.timedOut).toBeUndefined();
    expect(result.stdout).toBe(init);
    const stopped = agyStoppedResult(result, request, [home], monitor);
    expect(stopped.exitCode).toBe(1);
    expect(stopped.stderr).toContain("reached its spend limit of 0.01 USD");
    const envelope = JSON.parse(stopped.stdout);
    expect(envelope.status).toBe("ERROR");
    expect(envelope.codemux).toMatchObject({
      agent: "agy", model: "gemini-4-hydrogen-low", served_model: "gemini-4-hydrogen", failure_code: "budget-limit",
      usage: { input_tokens: 10030, output_tokens: 63, cached_input_tokens: 0, total_tokens: 10093, cost_usd: null },
      budget: { limit_usd: 0.01, cost_source: "price-table", requests: 1 },
    });
    expect(envelope.codemux.budget.spent_usd).toBeCloseTo(usd(10030, 63), 12);
    // Without --result-json the stop shows as the exit code and the stderr line.
    expect(agyStoppedResult(result, { ...request, resultJson: false }, [home], monitor)).toMatchObject({ stdout: "", exitCode: 1, success: false });
  }, 30_000);
});

describe("agy finished run: the record's counts and the limit's verdict", () => {
  const finished = (stream: string, usage: RunResult["usage"]): RunResult => ({
    stdout: `${JSON.stringify({ status: "SUCCESS", response: "OK", codemux: { agent: "agy", usage, failure_code: null } })}\n`,
    stderr: "", exitCode: 0, success: true, usage, servedModel: "gemini-4-hydrogen", scanSurface: stream });
  // What the envelope parser makes of the frame: it takes the cache reads out of the input.
  const parsed = { input_tokens: 4212, output_tokens: 117, cached_input_tokens: 7981, total_tokens: 12310, cost_usd: null };
  const stream = init + resultFrame(12193, 117, 7981);
  const plain = { ...request, maxBudgetUsd: undefined };

  test("the recorded input is uncached input when the record's sums equal the run's own report", () => {
    const home = homeWith([FIRST, SECOND]);
    const result = withAgyRecordedSpend(finished(stream, parsed), plain, stream, [undefined, home]);
    const recorded = { input_tokens: 12193, output_tokens: 117, cached_input_tokens: 7981, total_tokens: 20291, cost_usd: null };
    expect(result.usage).toEqual(recorded);
    expect(JSON.parse(result.stdout).codemux).toEqual({ agent: "agy", usage: recorded, failure_code: null });
    expect(result.success).toBe(true);
    // A record that disagrees with the report, or holds no count, changes nothing.
    const before = finished(stream, parsed);
    expect(withAgyRecordedSpend(before, plain, stream, [homeWith([FIRST])])).toBe(before);
    expect(withAgyRecordedSpend(before, plain, stream, [homeWith([["gemini-4-hydrogen"]])])).toBe(before);
    expect(withAgyRecordedSpend(before, plain, stream, [join(root, "absent")])).toBe(before);
  });

  test("a run that ends under its limit carries the budget block, and one that ends over it fails", () => {
    const home = homeWith([FIRST, SECOND]);
    const under = withAgyRecordedSpend(finished(stream, parsed), { ...request, maxBudgetUsd: 5 }, stream, [home], new AgySpendMonitor(5, request.model, "", [home]));
    expect(under.success).toBe(true);
    expect(JSON.parse(under.stdout).codemux.budget).toEqual({ limit_usd: 5, spent_usd: usd(12193, 117, 7981), cost_source: "price-table", requests: 2 });
    expect(JSON.parse(under.stdout).codemux.failure_code).toBeNull();
    const over = withAgyRecordedSpend(finished(stream, parsed), request, stream, [home], new AgySpendMonitor(0.01, request.model, "", [home]));
    expect(over).toMatchObject({ success: false, exitCode: 1 });
    expect(over.stderr).toContain("the last request crossed it");
    expect(JSON.parse(over.stdout).codemux.failure_code).toBe("budget-limit");
  });

  test("a run that answered with no readable record fails closed: its limit was not kept", () => {
    const absent = join(root, "absent");
    const result = withAgyRecordedSpend(finished(stream, parsed), request, stream, [absent], new AgySpendMonitor(0.01, request.model, "", [absent]));
    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(result.stderr).toContain("so the spend limit was not kept");
    expect(JSON.parse(result.stdout).codemux).toMatchObject({ failure_code: "budget-unpriced", budget: { spent_usd: 0, requests: 0 } });
  });
});

describe("agy --max-budget-usd on its own login", () => {
  test("a run or check accepts the flag, a session or TUI adapter refuses it, and a run whose sink is taken refuses it", () => {
    expect(() => attachAgySpendMonitor({ stdoutSink: new AgySpendMonitor(1, undefined, "", []) }, request, "", [])).toThrow("--experiment-mcp");
    expect(() => ownLogin().forMeteredCommand().validateRunRequest(request)).not.toThrow();
    expect(() => ownLogin().validateRunRequest(request)).toThrow("agy has no spend limit flag; --max-budget-usd is unsupported");
    expect(ownLogin().forMeteredCommand().recordsBudget()).toBe(true);
    const override = new AgyAdapter({ PATH: "", HOME: "/nonexistent-home", CODEMUX_AGY_PROVIDER_BASE_URL: "http://127.0.0.1:8011", CODEMUX_AGY_PROVIDER_API_KEY: "synthetic-key" });
    expect(override.forMeteredCommand().recordsBudget()).toBe(false);
  });

  test("the run gets the monitor as its stdout sink, and a run without a limit or on an override gets none", () => {
    const context = ownLogin().forMeteredCommand().prepareRun(request);
    expect(context.stdoutSink).toBeInstanceOf(AgySpendMonitor);
    expect(context.agySpend).toBe(context.stdoutSink as AgySpendMonitor);
    expect(context.agySpend!.limitUsd).toBe(0.01);
    expect(ownLogin().forMeteredCommand().prepareRun({ ...request, maxBudgetUsd: undefined }).stdoutSink).toBeUndefined();
    const override = new AgyAdapter({ PATH: "", HOME: "/nonexistent-home", CODEMUX_AGY_PROVIDER_BASE_URL: "http://127.0.0.1:8011", CODEMUX_AGY_PROVIDER_API_KEY: "synthetic-key" });
    expect(override.forMeteredCommand().prepareRun(request).stdoutSink).toBeUndefined();
  });
});
