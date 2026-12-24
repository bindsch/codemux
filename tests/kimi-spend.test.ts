import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertKimiRecordBudget, attachKimiSpendWatch, KimiSpendCapture, KimiSpendFold, kimiRecordedSpend, kimiRecordPrice, kimiRecordResult,
  kimiSessionDirectories, KimiSpendWatch, kimiStoppedResult, withKimiRecord,
} from "../src/adapters/kimi-spend.js";
import { parseKimiConfig } from "../src/kimi-hermetic.js";
import { kimiConfigRoute, pointKimiConfigAtMeter } from "../src/own-route-kimi.js";
import { AUDIT_NARROW } from "../src/parity/declarations-narrow-audit.js";
import { NOTE_NARROW } from "../src/parity/declarations-narrow-notes.js";
import { RUN_NARROW } from "../src/parity/declarations-narrow-run.js";
import type { RunContext } from "../src/run-context.js";
import type { RunRequest, RunResult } from "../src/types.js";

// Kimi's served model and spend limit on its own login, from Kimi's own
// session records. The record shapes are the ones Kimi Code 2.10.0 wrote
// live on 2026-12-24 (Linux, OAuth login): one `usage.record` per model
// request, and a `turn.ended` whose `modelSteps` name each request's model id.

const cleanup: string[] = [];
afterEach(() => { for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true }); });

function home(): string {
  const directory = mkdtempSync(join(tmpdir(), "kimi-spend-"));
  cleanup.push(directory);
  mkdirSync(join(directory, "sessions"), { recursive: true });
  return directory;
}

const usageLine = (agent: string, counts: Record<string, number>, model = "kimi-code/kimi-for-coding-highspeed"): string =>
  `${JSON.stringify({ type: "usage.record", agentId: agent, model, usage: counts, usageScope: "turn" })}\n`;
const turnEnded = (...models: string[]): string =>
  `${JSON.stringify({ type: "turn.ended", agentId: "main", turnId: 1, reason: "completed", modelSteps: models.map((model, step) => ({ step: step + 1, role: "step", model, provider: "openai", isKfc: true })) })}\n`;

function session(brandHome: string, id: string, agent = "main"): string {
  const directory = join(brandHome, "sessions", "wd_cwd_1", `session_${id}`, "agents", agent);
  mkdirSync(directory, { recursive: true });
  const path = join(directory, "wire.jsonl");
  writeFileSync(path, `${JSON.stringify({ type: "metadata" })}\n`);
  return path;
}

const STATED = kimiRecordPrice({ input: 1, output: 4 });
const REQUEST: RunRequest = { agent: "kimi", prompt: "p", resultJson: true, maxBudgetUsd: 0.01 } as RunRequest;
const RESULT: RunResult = { success: true, exitCode: 0, stdout: "", stderr: "" } as RunResult;
const envelope = (served: string | null = null): string =>
  `${JSON.stringify({ reply: "ok\n", events: [], session_id: "session_a", codemux: { agent: "kimi", served_model: served, failure_code: null } })}\n`;

describe("Kimi's recorded spend", () => {
  test("sums the requests of every agent's log, prices them, and names the models of the turn", () => {
    const brandHome = home();
    const main = session(brandHome, "a");
    appendFileSync(main, usageLine("main", { inputOther: 913, output: 13, inputCacheRead: 11008, inputCacheCreation: 0 }));
    appendFileSync(main, usageLine("sub-1", { inputOther: 500, output: 500 })); // another agent's request, counted from that agent's log only
    appendFileSync(main, turnEnded("kimi-for-coding-highspeed", "kimi-for-coding-highspeed"));
    appendFileSync(session(brandHome, "a", "sub-1"), usageLine("sub-1", { inputOther: 100, output: 10 }));
    const spend = kimiRecordedSpend(kimiSessionDirectories(brandHome), STATED.price);
    expect(spend.requests).toBe(2);
    expect(spend.usage).toEqual({ input_tokens: 1013, output_tokens: 23, cached_input_tokens: 11008, total_tokens: 12044, cost_usd: null });
    expect(spend.usd).toBeCloseTo((913 + 11008 + 100) / 1e6 + (13 + 10) * 4 / 1e6, 9);
    expect(spend.unpriced).toBeNull();
    expect(spend.models).toEqual(["kimi-for-coding-highspeed"]);
  });

  test("leaves a line Kimi has not finished writing for the next reading", () => {
    const brandHome = home();
    const main = session(brandHome, "a");
    appendFileSync(main, usageLine("main", { inputOther: 5, output: 3 }));
    appendFileSync(main, '{"type":"usage.record","agentId":"main","usage":{"inputOther":9');
    expect(kimiRecordedSpend(kimiSessionDirectories(brandHome), STATED.price).requests).toBe(1);
  });

  test("a model without a price and a record without a count are unpriced", () => {
    const brandHome = home();
    appendFileSync(session(brandHome, "a"), usageLine("main", { inputOther: 5, output: 3 }));
    expect(kimiRecordedSpend(kimiSessionDirectories(brandHome), kimiRecordPrice(null).price).unpriced).toBe("kimi-code/kimi-for-coding-highspeed");
    appendFileSync(session(brandHome, "b"), usageLine("main", { inputOther: 5 }));
    expect(kimiRecordedSpend([join(brandHome, "sessions", "wd_cwd_1", "session_b")], STATED.price).unpriced).toBe("a request whose record lacks a token count");
  });

  test("the table prices a model it lists, by the alias the record names", () => {
    const brandHome = home();
    appendFileSync(session(brandHome, "a"), usageLine("main", { inputOther: 1_000_000, output: 0 }, "openai/gpt-4o"));
    const spend = kimiRecordedSpend(kimiSessionDirectories(brandHome), kimiRecordPrice(null).price);
    expect(spend.unpriced).toBeNull();
    expect(spend.usd).toBeGreaterThan(0);
  });
});

describe("the watch", () => {
  test("counts only sessions that appear after it was built, and stops the run after the request that crosses the limit", () => {
    const brandHome = home();
    appendFileSync(session(brandHome, "old"), usageLine("main", { inputOther: 9_000_000, output: 0 }));
    const watch = new KimiSpendWatch(0.01, brandHome, STATED.price, STATED.source);
    let stops = 0;
    watch.poll(() => { stops++; });
    expect(watch.stopped).toBeNull();
    const wire = session(brandHome, "new");
    appendFileSync(wire, usageLine("main", { inputOther: 4000, output: 100 })); // 0.0044 USD
    watch.poll(() => { stops++; });
    expect(watch.stopped).toBeNull();
    appendFileSync(wire, usageLine("main", { inputOther: 6000, output: 100 })); // 0.0108 USD in all
    watch.poll(() => { stops++; });
    expect(watch.stopped).toBe("budget-limit");
    expect(stops).toBe(1);
    watch.poll(() => { stops++; });
    expect(stops).toBe(1);
    expect(watch.sessions()).toEqual([join(brandHome, "sessions", "wd_cwd_1", "session_new")]);
  });

  test("stops a run whose request it cannot price", () => {
    const brandHome = home();
    const table = kimiRecordPrice(null);
    const watch = new KimiSpendWatch(5, brandHome, table.price, table.source);
    appendFileSync(session(brandHome, "new"), usageLine("main", { inputOther: 1, output: 1 }));
    watch.poll();
    expect(watch.stopped).toBe("budget-unpriced");
  });

  test("the sinks start the watch, close stdin, and keep the stream", () => {
    const brandHome = home();
    const context = attachKimiSpendWatch({}, REQUEST, brandHome, { input: 1, output: 4 });
    expect(context.stdoutSink).toBeInstanceOf(KimiSpendCapture);
    let ended = 0;
    context.stdoutSink!.start!(() => { throw new Error("kimi reads no stdin"); }, () => { ended++; }, () => {}, undefined, () => {});
    context.stdoutSink!.push('{"role":"assistant"}\n');
    expect(context.stdoutSink!.finish()).toBe('{"role":"assistant"}\n');
    expect(ended).toBe(1);
    const plain = attachKimiSpendWatch({}, { ...REQUEST, resultJson: false }, brandHome, { input: 1, output: 4 });
    expect(plain.stdoutSink).toBeInstanceOf(KimiSpendFold);
    expect(attachKimiSpendWatch({}, { ...REQUEST, maxBudgetUsd: undefined }, brandHome, null).kimiSpend).toBeUndefined();
  });
});

describe("the limit's refusals", () => {
  test("a limit without a price is refused before launch", () => {
    expect(() => assertKimiRecordBudget({ ...REQUEST, model: "kimi-code/k3" }, null, false)).toThrow("from Kimi's token records, which need a price");
    expect(assertKimiRecordBudget({ ...REQUEST, model: "kimi-code/k3" }, { input: 1, output: 4 }, false)).toBe(true);
    expect(assertKimiRecordBudget({ ...REQUEST, model: "gpt-4o" }, null, false)).toBe(true);
    expect(assertKimiRecordBudget({ ...REQUEST, maxBudgetUsd: undefined }, null, false)).toBe(false);
  });
  test("a run whose stdout sink is taken is refused", () => {
    expect(() => assertKimiRecordBudget(REQUEST, { input: 1, output: 4 }, true)).toThrow("which a prompt past the argv bound uses");
    expect(() => assertKimiRecordBudget({ ...REQUEST, experimentMcp: "spec.json" } as RunRequest, { input: 1, output: 4 }, false)).toThrow("--experiment-mcp");
  });
});

describe("the record applied to a result", () => {
  test("a run without a limit gets the served model its record names", () => {
    const brandHome = home();
    const wire = session(brandHome, "a");
    appendFileSync(wire, usageLine("main", { inputOther: 5, output: 3 }) + turnEnded("kimi-for-coding-highspeed"));
    const context: RunContext = { kimiWireLogPath: wire };
    const applied = kimiRecordResult(RESULT, { ...REQUEST, maxBudgetUsd: undefined }, context, () => true, () => ({ ...RESULT, stdout: envelope() }));
    expect(applied.servedModel).toBe("kimi-for-coding-highspeed");
    expect(JSON.parse(applied.stdout).codemux.served_model).toBe("kimi-for-coding-highspeed");
    expect(JSON.parse(applied.stdout).codemux.budget).toBeUndefined();
    // A provider-override run and a metered run are left to the meter's reading.
    expect(kimiRecordResult(RESULT, REQUEST, context, () => false, () => ({ ...RESULT, stdout: envelope() })).servedModel).toBeUndefined();
    // Two model ids in one run: none is named.
    appendFileSync(wire, turnEnded("k3"));
    expect(withKimiRecord({ ...RESULT, stdout: envelope() }, { ...REQUEST, maxBudgetUsd: undefined }, wire).servedModel).toBeUndefined();
  });

  test("a finished run under a limit carries the budget block, and fails when its last request crossed the limit", () => {
    const brandHome = home();
    const watch = new KimiSpendWatch(0.01, brandHome, STATED.price, STATED.source);
    const wire = session(brandHome, "a");
    appendFileSync(wire, usageLine("main", { inputOther: 4000, output: 100 }) + turnEnded("k3"));
    const under = withKimiRecord({ ...RESULT, stdout: envelope() }, REQUEST, wire, watch);
    expect(under.success).toBe(true);
    expect(JSON.parse(under.stdout).codemux.budget).toEqual({ limit_usd: 0.01, spent_usd: 0.0044, cost_source: "stated-price", requests: 1 });
    appendFileSync(wire, usageLine("main", { inputOther: 6000, output: 100 }));
    const over = withKimiRecord({ ...RESULT, stdout: envelope() }, REQUEST, wire, watch);
    expect(over.success).toBe(false);
    expect(over.exitCode).toBe(1);
    expect(JSON.parse(over.stdout).codemux.failure_code).toBe("budget-limit");
    expect(over.stderr).toContain("the last request crossed it");
  });

  test("a run that answered while its record holds no request did not keep its limit", () => {
    const brandHome = home();
    const watch = new KimiSpendWatch(0.01, brandHome, STATED.price, STATED.source);
    const failed = withKimiRecord({ ...RESULT, stdout: envelope() }, REQUEST, session(brandHome, "a"), watch);
    expect(failed.success).toBe(false);
    expect(JSON.parse(failed.stdout).codemux.failure_code).toBe("budget-unpriced");
    expect(failed.stderr).toContain("so the spend limit was not kept");
  });

  test("a stopped run gets codemux's envelope with the recorded counts", () => {
    const brandHome = home();
    const watch = new KimiSpendWatch(0.01, brandHome, STATED.price, STATED.source);
    appendFileSync(session(brandHome, "new"), usageLine("main", { inputOther: 416, output: 66, inputCacheRead: 11520 }));
    watch.poll();
    expect(watch.stopped).toBe("budget-limit");
    const context: RunContext = { kimiSpend: watch };
    const stopped = kimiRecordResult({ ...RESULT, stdout: '{"role":"assistant"}\n' }, REQUEST, context, () => true, () => { throw new Error("not processed"); });
    expect(stopped).toEqual(kimiStoppedResult({ ...RESULT, stdout: '{"role":"assistant"}\n' }, REQUEST, watch));
    const output = JSON.parse(stopped.stdout);
    expect(stopped.exitCode).toBe(1);
    expect(output.session_id).toBe("session_new");
    expect(output.codemux.failure_code).toBe("budget-limit");
    expect(output.codemux.usage.total_tokens).toBe(12002);
    expect(output.codemux.budget).toEqual({ limit_usd: 0.01, spent_usd: 0.0122, cost_source: "stated-price", requests: 1 });
    expect(stopped.stderr).toContain("kimi was stopped");
  });
});

describe("Kimi's configuration route", () => {
  const CONFIG = [
    'default_model = "own/model-a"', "",
    '[providers."managed:kimi-code"]', 'type = "kimi"', 'base_url = "https://api.kimi.example/coding/v1"', "",
    '[providers."managed:kimi-code".oauth]', 'storage = "file"', "",
    "[providers.own]", 'type = "openai"', 'base_url = "https://llm.example/v1/"', 'api_key = "placeholder"', "",
    "[providers.other]", 'type = "anthropic"', 'base_url = "https://claude.example"', 'api_key = "placeholder"', "",
    '[models."own/model-a"]', 'provider = "own"', 'model = "model-a"', "",
    '[models."kimi-code/k3"]', 'provider = "managed:kimi-code"', 'model = "k3"', "",
    '[models."other/c"]', 'provider = "other"', 'model = "c"', "",
  ].join("\n");

  test("an API-key provider entry has a route, an OAuth login has none, and another type says why", () => {
    const config = parseKimiConfig(CONFIG);
    expect(kimiConfigRoute(config, undefined)).toEqual({ upstream: "https://llm.example/v1", providers: ["own"] });
    expect(kimiConfigRoute(config, "kimi-code/k3")).toBeNull();
    expect(kimiConfigRoute(config, "other/c")).toEqual({ unknown: "the Kimi provider other has the type anthropic, and the meter stands in front of the types kimi and openai only" });
    expect(kimiConfigRoute(config, "missing")).toEqual({ unknown: "Kimi's config.toml defines no model named missing" });
  });

  test("the private config.toml is pointed at the meter, and only the routed provider changes", () => {
    const kimiHome = home();
    writeFileSync(join(kimiHome, "config.toml"), CONFIG);
    pointKimiConfigAtMeter(kimiHome, undefined, "http://127.0.0.1:4010/v1");
    const written = parseKimiConfig(readFileSync(join(kimiHome, "config.toml"), "utf8")) as { providers: Record<string, { base_url: string; api_key?: string }> };
    expect(written.providers.own).toMatchObject({ base_url: "http://127.0.0.1:4010/v1", api_key: "placeholder" });
    expect(written.providers["managed:kimi-code"]!.base_url).toBe("https://api.kimi.example/coding/v1");
    expect(() => pointKimiConfigAtMeter(kimiHome, "kimi-code/k3", "http://127.0.0.1:4010/v1")).toThrow("names no endpoint the meter can stand in front of");
  });
});

describe("the parity declarations", () => {
  test("Kimi's own-login spend limit and served model are no gaps, and the limits of the record carrier are", () => {
    const agents = (cell: { gaps: ReadonlyArray<{ agents: readonly string[] }> }): string[] => cell.gaps.flatMap((entry) => [...entry.agents]);
    expect(agents(RUN_NARROW["run.max-budget-usd.own-login"])).not.toContain("kimi");
    expect(agents(RUN_NARROW["run.served-model-evidence.own-login"])).not.toContain("kimi");
    expect(agents(NOTE_NARROW["check.provider-override.served-model.own-login"])).not.toContain("kimi");
    expect(agents(AUDIT_NARROW["run.max-budget-usd.stops-before-overspend"])).toContain("kimi");
    expect(agents(RUN_NARROW["run.max-budget-usd.every-model"])).toContain("kimi");
  });
});
