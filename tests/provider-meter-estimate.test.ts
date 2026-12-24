/** The cost estimate of a metered run: `usage.cost_estimate_usd` with
 * `cost_source: "provider-meter"`, beside a null `cost_usd` only. It is
 * what carries `run.cost` on a provider-override run of copilot, droid,
 * gemini, kimi, openhands and qwen, which report no dollar cost themselves.
 * Real adapters over a synthetic environment and an in-process endpoint;
 * no harness is run. */
import { afterEach, describe, expect, test } from "bun:test";
import { getAdapter } from "../src/adapters/index.js";
import { withEnvelopeCostEstimate } from "../src/cost-estimate.js";
import { PARITY } from "../src/parity/index.js";
import { meterEstimate, writeMeterEstimate } from "../src/provider-meter/estimate.js";
import { openRunMeter, withMeterReading, type RunMeter } from "../src/provider-meter/launch.js";
import type { MeterRecord, MeterSummary } from "../src/provider-meter/proxy.js";
import { readProviderOverride } from "../src/provider-override.js";
import type { AgentId, RunRequest, RunResult } from "../src/types.js";

const METER_COST: AgentId[] = ["agy", "copilot", "droid", "gemini", "kimi", "openhands", "qwen"];

const open: RunMeter[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];
afterEach(async () => {
  for (const meter of open.splice(0)) await meter.close();
  for (const server of servers.splice(0)) await server.stop(true);
});

/** An endpoint that answers every chat completion with 1200 prompt and 3 completion tokens. */
function endpoint(model = "served-model", usage: Record<string, unknown> = { prompt_tokens: 1200, completion_tokens: 3, total_tokens: 1203 }): string {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ id: "c1", object: "chat.completion", model,
    choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage }) });
  servers.push(server);
  return `http://127.0.0.1:${server.port}/v1`;
}

function environment(agent: AgentId, base: string, price: boolean): NodeJS.ProcessEnv {
  const prefix = `CODEMUX_${agent.toUpperCase()}_PROVIDER_`;
  return { PATH: "", HOME: "/nonexistent-home", [`${prefix}BASE_URL`]: base, [`${prefix}API_KEY`]: "synthetic-key", [`${prefix}MODEL`]: "asked-model",
    ...(price ? { [`${prefix}INPUT_USD_PER_MTOK`]: "100", [`${prefix}OUTPUT_USD_PER_MTOK`]: "100" } : {}) };
}

const chat = (base: string): Promise<Response> => fetch(`${base}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "asked-model", messages: [{ role: "user", content: "hi" }] }) });
const noCost = { input_tokens: 5, output_tokens: 1, cached_input_tokens: 0, total_tokens: 6, cost_usd: null };
const answered = (agent: AgentId, usage: Record<string, unknown> = noCost, mirror = false): RunResult =>
  ({ stdout: `${JSON.stringify({ reply: "OK", ...(mirror ? { usage } : {}), codemux: { agent, served_model: null, failure_code: null, usage } })}\n`, stderr: "", exitCode: 0, success: true });

async function metered(agent: AgentId, env: NodeJS.ProcessEnv, result: RunResult, request: Partial<RunRequest> = {}): Promise<RunResult> {
  const full: RunRequest = { agent, prompt: "synthetic", autonomy: "high", resultJson: true, ...request };
  const meter = openRunMeter(getAdapter(agent, env), full, { networkRestricted: false, printOnly: false });
  expect(meter, `${agent} gets a provider meter`).not.toBeNull();
  open.push(meter!);
  expect((await chat(readProviderOverride(agent, env)!.baseUrl!)).status).toBe(200);
  return meter!.finish(result, full);
}

const record = (fields: Partial<MeterRecord>): MeterRecord => ({ path: "/v1/chat/completions", wire: "openai-chat", status: 200, requestedModel: "asked", servedModel: "served",
  usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 1, reportedCostUsd: null, priceKnown: true }, costUsd: 0.5, refused: null, loweredOutputCap: false, complete: true, ...fields });
const summary = (records: MeterRecord[]): MeterSummary => ({ records, servedModel: null, spentUsd: 0, stop: null, contextRefusals: 0 });
const priced = { price: () => null, priceStated: true };

describe("the meter's cost estimate", () => {
  test("is the sum over answered model requests, named by the price that was used", () => {
    expect(meterEstimate(summary([record({}), record({ costUsd: 0.25 })]), priced)).toEqual({ usd: 0.75, price: "stated", reason: null });
    expect(meterEstimate(summary([record({})]), { price: () => null })).toEqual({ usd: 0.5, price: "table", reason: null });
    const reported = record({ usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 1, reportedCostUsd: 0.5, priceKnown: true } });
    expect(meterEstimate(summary([reported]), priced)).toEqual({ usd: 0.5, price: "endpoint", reason: null });
    // One response priced from tokens: the estimate names the token price.
    expect(meterEstimate(summary([reported, record({})]), priced)).toMatchObject({ usd: 1, price: "stated" });
    // A request that was refused, one that failed upstream, and a call that is no model request do not count.
    expect(meterEstimate(summary([record({}), record({ refused: "budget-limit", costUsd: null }), record({ status: 500, costUsd: null, usage: null }),
      record({ wire: null, costUsd: null, usage: null })]), priced)).toMatchObject({ usd: 0.5 });
  });

  test("is null with its reason when the run cannot be priced in full", () => {
    expect(meterEstimate(summary([]), priced)).toEqual({ usd: null, price: null, reason: "no-model-request" });
    expect(meterEstimate(summary([record({ wire: null, costUsd: null })]), priced)).toMatchObject({ reason: "no-model-request" });
    expect(meterEstimate(summary([record({}), record({ costUsd: null })]), priced)).toEqual({ usd: null, price: null, reason: "no-price" });
    expect(meterEstimate(summary([record({ costUsd: null, usage: null })]), priced)).toMatchObject({ reason: "incomplete-usage" });
    expect(meterEstimate(summary([record({ costUsd: null, complete: false })]), priced)).toMatchObject({ reason: "incomplete-usage" });
    // A policy that prices nothing makes no statement.
    expect(meterEstimate(summary([record({})]), {})).toBeNull();
  });

  test("is written beside a null cost_usd only, and into a top-level copy of the block", () => {
    const estimate = { usd: 0.5, price: "stated", reason: null } as const;
    const usage = { ...noCost };
    const envelope = { usage: { ...noCost }, codemux: { usage } };
    expect(writeMeterEstimate(envelope, envelope.codemux, estimate)).toBe(true);
    expect(usage).toEqual({ ...noCost, cost_estimate_usd: 0.5, cost_source: "provider-meter", cost_estimate_price: "stated" } as never);
    expect(envelope.usage).toEqual(usage);
    // A harness's own differently shaped usage is left as received.
    const native = { usage: { tokens: 6 }, codemux: { usage: { ...noCost } } };
    writeMeterEstimate(native, native.codemux, estimate);
    expect(native.usage).toEqual({ tokens: 6 });
    // A harness-reported cost is never joined by an estimate.
    const reported = { codemux: { usage: { ...noCost, cost_usd: 0.25 } } };
    expect(writeMeterEstimate(reported, reported.codemux, estimate)).toBe(false);
    expect(reported.codemux.usage).toEqual({ ...noCost, cost_usd: 0.25 });
    expect(writeMeterEstimate({}, {}, estimate)).toBe(false);
    const none = { codemux: { usage: { ...noCost } } };
    writeMeterEstimate(none, none.codemux, { usd: null, price: null, reason: "no-price" });
    expect(none.codemux.usage).toEqual({ ...noCost, cost_estimate_usd: null, cost_source: "provider-meter", cost_estimate_reason: "no-price" } as never);
  });
});

describe("run.cost carried by the meter on the override route", () => {
  test("each harness declares the cell with its route and stays without a reported cost", () => {
    for (const agent of METER_COST) {
      const state = PARITY[agent]["run.cost"];
      expect(state.state, agent).toBe("supported");
      if (state.state === "supported") expect(state.note, agent).toMatch(/^Override route only\. .*cost_estimate_usd.*Live on 2026-12-11, (?:Linux|macOS), through codemux/);
    }
    // No override route to meter: cursor. Its cell is the list-price estimate of its own counts (tests/cursor-spend.test.ts).
    const cursor = PARITY.cursor["run.cost"];
    expect(cursor.state).toBe("supported");
    if (cursor.state === "supported") expect(cursor.note).not.toMatch(/^Override route only\./);
  });

  test.each(METER_COST)("%s: an override run without a spend limit carries the labeled estimate at the stated price; cost_usd stays null", async (agent) => {
    const result = await metered(agent, environment(agent, endpoint(), true), answered(agent, noCost, true));
    expect(result.success).toBe(true);
    const envelope = JSON.parse(result.stdout);
    // 1203 tokens at 100 USD per million.
    expect(envelope.codemux.usage.cost_estimate_usd).toBeCloseTo(0.1203, 6);
    expect(envelope.codemux.usage).toMatchObject({ cost_usd: null, cost_source: "provider-meter", cost_estimate_price: "stated", input_tokens: 5 });
    expect(envelope.codemux.usage.cost_estimate_reason).toBeUndefined();
    expect(envelope.usage).toEqual(envelope.codemux.usage);
    expect(envelope.codemux.budget).toBeUndefined();
    // The result's own usage, which the ledger stores, is not changed.
    expect(result.usage).toBeUndefined();
  });

  test("without a stated price the table prices a listed model, and an unlisted one gives null with the reason", async () => {
    const listed = await metered("qwen", environment("qwen", endpoint("gpt-4o"), false), answered("qwen"));
    expect(JSON.parse(listed.stdout).codemux.usage).toMatchObject({ cost_source: "provider-meter", cost_estimate_price: "table" });
    expect(JSON.parse(listed.stdout).codemux.usage.cost_estimate_usd).toBeGreaterThan(0);
    const unlisted = await metered("droid", environment("droid", endpoint(), false), answered("droid"));
    expect(unlisted.success).toBe(true);
    expect(JSON.parse(unlisted.stdout).codemux.usage).toMatchObject({ cost_usd: null, cost_estimate_usd: null, cost_source: "provider-meter", cost_estimate_reason: "no-price" });
  });

  test("the endpoint's own reported cost is used as it is; a spend limit adds the budget block beside the estimate", async () => {
    const reported = await metered("openhands", environment("openhands", endpoint("served-model", { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11, cost: 0.02 }), true), answered("openhands"));
    expect(JSON.parse(reported.stdout).codemux.usage).toMatchObject({ cost_estimate_usd: 0.02, cost_estimate_price: "endpoint" });
    const limited = await metered("gemini", environment("gemini", endpoint(), true), answered("gemini"), { maxBudgetUsd: 5 });
    const block = JSON.parse(limited.stdout).codemux;
    expect(block.budget).toMatchObject({ limit_usd: 5, requests: 1 });
    expect(block.usage.cost_estimate_usd).toBeCloseTo(block.budget.spent_usd, 9);
  });

  test("a harness-reported cost is kept and gets no estimate; a run with no model request says so", async () => {
    const own = await metered("qwen", environment("qwen", endpoint(), true), answered("qwen", { ...noCost, cost_usd: 0.25 }));
    expect(JSON.parse(own.stdout).codemux.usage).toEqual({ ...noCost, cost_usd: 0.25 });
    const request: RunRequest = { agent: "droid", prompt: "synthetic", resultJson: true };
    const silent = withMeterReading(answered("droid"), request, summary([]), priced);
    expect(JSON.parse(silent.stdout).codemux.usage).toMatchObject({ cost_estimate_usd: null, cost_source: "provider-meter", cost_estimate_reason: "no-model-request" });
  });

  test("codemux's list-price estimate keeps the meter's figure and replaces only its null", () => {
    const request: RunRequest = { agent: "codex", prompt: "synthetic", model: "gpt-4o", resultJson: true };
    const tokens = { input_tokens: 1000, output_tokens: 10, cached_input_tokens: 0, total_tokens: 1010, cost_usd: null };
    const run = (usage: Record<string, unknown>): Record<string, unknown> => {
      const result = withEnvelopeCostEstimate({ ...answered("codex", usage), usage: tokens }, "default", request, Date.now());
      return JSON.parse(result.stdout).codemux.usage;
    };
    const plain = run(tokens);
    expect(typeof plain.cost_estimate_usd).toBe("number");
    expect(plain.cost_source).toBeUndefined();
    expect(run({ ...tokens, cost_estimate_usd: 0.5, cost_source: "provider-meter", cost_estimate_price: "stated" }))
      .toEqual({ ...tokens, cost_estimate_usd: 0.5, cost_source: "provider-meter", cost_estimate_price: "stated" });
    expect(run({ ...tokens, cost_estimate_usd: null, cost_source: "provider-meter", cost_estimate_reason: "no-price" })).toEqual(plain);
  });
});
