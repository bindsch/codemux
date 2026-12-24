/** Review 20, edge findings 1, 2, 6 and 8: spend on error responses,
 * cumulative usage that goes down, the tool loop's unbounded body read,
 * and Goose's cost provenance. In-process fakes only; no harness is run. */
import { afterEach, describe, expect, test } from "bun:test";
import { appendCallRecord, appendSessionCallRecord, appendSessionTurnCallRecord, type SessionCallContext } from "../src/call-log.js";
import { costIsHarnessEstimate } from "../src/cost-source.js";
import { maxCharge, maxTokens } from "../src/complete/cumulative-usage.js";
import { ResponseAccounting } from "../src/complete/response-accounting.js";
import { ProviderMeter } from "../src/provider-meter/proxy.js";
import { readResponse } from "../src/provider-meter/wire.js";
import { gooseResult, parseGooseResultEnvelope } from "../src/result-envelope/goose.js";
import { ChatToolLoop, type LoopToolSource } from "../src/tool-loop/chat-loop.js";
import type { RunRequest, RunResult } from "../src/types.js";
import { ledgerScratch, upstreamFor } from "./helpers/complete-fakes.js";

type Json = Record<string, unknown>;
const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

const sse = (events: unknown[]): string => events.map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join("");

/** A meter in front of an endpoint that answers with `replies`, in order. */
function metered(replies: Array<() => Response>, policy: ConstructorParameters<typeof ProviderMeter>[1]) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => { await request.text(); return replies.shift()!(); } });
  const meter = new ProviderMeter(`http://127.0.0.1:${server.port}/v1`, policy);
  const base = meter.start();
  let finished = false;
  cleanups.push(async () => { if (!finished) await meter.finish(0); await server.stop(true); });
  const chat = (): Promise<Response> => fetch(`${base}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "asked", messages: [{ role: "user", content: "hi" }] }) });
  return { meter, chat, finish: () => { finished = true; return meter.finish(); } };
}

/** Waits until the meter has settled `count` records. */
async function settled(meter: ProviderMeter, count: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (meter.summary().records.filter((record) => record.complete).length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("finding 1: an error response that states usage is charged", () => {
  const budget = { limitUsd: 0.5, price: () => ({ input: 1, output: 1 }) };

  test("a 500 with usage.cost counts toward the limit and closes the gate", async () => {
    const h = metered([
      () => Response.json({ error: { message: "the stream failed" }, usage: { cost: 0.75 } }, { status: 500 }),
      () => Response.json({ model: "m", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
    ], { budget });
    const first = await h.chat();
    expect(first.status).toBe(500);
    expect(((await first.json()) as { error: Json }).error.message).toBe("the stream failed");
    await settled(h.meter, 1);
    // The next request is refused: the billed error used the whole limit.
    expect((await h.chat()).status).toBe(400);
    const summary = await h.finish();
    expect(summary.spentUsd).toBe(0.75);
    expect(summary.stop).toBe("budget-limit");
    expect(summary.records[0]).toMatchObject({ status: 500, costUsd: 0.75, usage: null, complete: true });
    expect(summary.records[1]!.refused).toBe("budget-limit");
  });

  test("a 429 with token usage is priced by the table; one without usage costs nothing", async () => {
    const h = metered([
      () => Response.json({ error: { message: "overloaded" }, usage: { prompt_tokens: 100_000, completion_tokens: 0, total_tokens: 100_000 } }, { status: 429 }),
      () => Response.json({ error: { message: "bad request" } }, { status: 400 }),
      () => new Response("<html>bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } }),
    ], { budget });
    for (let i = 0; i < 3; i++) await (await h.chat()).text();
    const summary = await h.finish();
    expect(summary.stop).toBeNull();
    expect(summary.spentUsd).toBeCloseTo(0.1, 10);
    expect(summary.records[0]!.costUsd).toBeCloseTo(0.1, 10);
    expect(summary.records.map((record) => [record.status, record.costUsd === null, record.complete])).toEqual([[429, false, true], [400, true, true], [502, true, true]]);
  });

  test("an error whose usage cannot be read leaves the spend unknown", async () => {
    const h = metered([() => Response.json({ error: { message: "x" }, usage: { cost: "a lot" } }, { status: 500 })], { budget });
    await (await h.chat()).text();
    expect((await h.finish()).stop).toBe("budget-unpriced");
  });
});

describe("finding 2: cumulative usage never goes down within one response", () => {
  test("the shared helper keeps the largest value of each counter", () => {
    expect(maxTokens({ input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 10 }, { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 }))
      .toEqual({ input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 10 });
    // The same prompt with a larger cached part moves tokens; it adds none.
    expect(maxTokens({ input: 100, cacheRead: 0, cacheWrite: 0, output: 1 }, { input: 20, cacheRead: 80, cacheWrite: 0, output: 5 }))
      .toEqual({ input: 20, cacheRead: 80, cacheWrite: 0, output: 5 });
    expect(maxCharge(5, 0.01)).toBe(5);
    expect(maxCharge(null, 0.01)).toBe(0.01);
    expect(maxCharge(5, null)).toBe(5);
  });

  test("the meter's reader: 1,000,000 tokens then 1 settles as 1,000,000", async () => {
    const { reading, complete } = await readResponse("text/event-stream", new Response(sse([
      { model: "m", choices: [], usage: { prompt_tokens: 1_000_000, completion_tokens: 50, total_tokens: 1_000_050 } },
      { model: "m", choices: [], usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 } },
      "[DONE]",
    ])).body);
    expect(complete).toBe(true);
    expect(reading.usage).toMatchObject({ input: 1_000_000, output: 50 });
    const anthropic = await readResponse("text/event-stream", new Response(sse([
      { type: "message_start", message: { model: "c", usage: { input_tokens: 900_000, output_tokens: 1 } } },
      { type: "message_delta", usage: { input_tokens: 2, output_tokens: 700 } },
      { type: "message_delta", usage: { output_tokens: 3 } },
      { type: "message_stop" },
    ])).body);
    expect(anthropic.reading.usage).toMatchObject({ input: 900_000, output: 700 });
    const gemini = await readResponse("text/event-stream", new Response(sse([
      { candidates: [{ index: 0 }], usageMetadata: { promptTokenCount: 800_000, candidatesTokenCount: 40, totalTokenCount: 800_040 } },
      { candidates: [{ index: 0, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } },
    ])).body);
    expect(gemini.reading.usage).toMatchObject({ input: 800_000, output: 40 });
  });

  test("codemux complete's accounting: counts and the reported charge keep their maximum", () => {
    const accounting = new ResponseAccounting(upstreamFor({ baseUrl: "http://127.0.0.1:1/v1" } as Parameters<typeof upstreamFor>[0], "openai"));
    accounting.observe({ usage: { prompt_tokens: 1_000_000, completion_tokens: 50, total_tokens: 1_000_050, cost: 5 } });
    accounting.observe({ usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1, cost: 0.01 } });
    expect(accounting.usage).toMatchObject({ input: 1_000_000, output: 50, reportedCostUsd: 5 });
    expect(accounting.settlement("stop").costKnown).toBe(true);
  });
});

describe("finding 6: the tool loop bounds a 2xx body in bytes and in time", () => {
  const source: LoopToolSource = { tools: async () => [], call: async () => "" };
  function loop(body: () => ReadableStream<Uint8Array>, responseLimits: Json) {
    const made = new ChatToolLoop("https://endpoint.invalid/v1", source, { responseLimits,
      send: async () => new Response(body(), { status: 200, headers: { "content-type": "application/json" } }) });
    const url = made.start();
    cleanups.push(() => made.stop());
    return fetch(`${url}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) });
  }

  test("a body past the byte bound is a 502 codemux_response_too_large, and the read stops", async () => {
    let sent = 0, canceled = false;
    const response = await loop(() => new ReadableStream<Uint8Array>({
      pull(controller) { sent += 1; controller.enqueue(new Uint8Array(1024).fill(0x20)); },
      cancel() { canceled = true; },
    }), { maxBytes: 8 * 1024 });
    expect(response.status).toBe(502);
    expect(((await response.json()) as { error: Json }).error.code).toBe("codemux_response_too_large");
    expect(canceled).toBe(true);
    // The endless body was not read past the bound (plus the stream's own queue).
    expect(sent).toBeLessThan(32);
  }, 10_000);

  test("a body that stalls is a 502 codemux_upstream_timeout", async () => {
    const stalled = await loop(() => new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("{\"id\":")); },
    }), { idleMs: 50 });
    expect(stalled.status).toBe(502);
    const error = ((await stalled.json()) as { error: Json }).error;
    expect(error.code).toBe("codemux_upstream_timeout");
    expect(error.message).toContain("no bytes of its answer for 50 ms");
  }, 10_000);

  test("a body that keeps arriving past the total bound is a 502 codemux_upstream_timeout", async () => {
    const slow = await loop(() => new ReadableStream<Uint8Array>({
      async pull(controller) { await new Promise((resolve) => setTimeout(resolve, 20)); controller.enqueue(new Uint8Array([0x20])); },
    }), { idleMs: 1000, totalMs: 150 });
    expect(slow.status).toBe(502);
    expect(((await slow.json()) as { error: Json }).error.message).toContain("did not end within 150 ms");
  }, 10_000);
});

describe("finding 8: a Goose estimate is never recorded as billed", () => {
  const stdout = (usage: Json): string => `${JSON.stringify({ role: "assistant", content: "OK", usage })}\n`;
  const counts = { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const request: RunRequest = { agent: "goose", prompt: "hi", resultJson: true } as RunRequest;
  const ran = (usage: Json): RunResult => ({ stdout: stdout(usage), stderr: "", exitCode: 0, success: true });

  function ledgerSource(usage: Json): { envelope: Json; source: unknown; stored: Json } {
    const scratch = ledgerScratch();
    cleanups.push(scratch.cleanup);
    const result = gooseResult(ran(usage), request);
    appendCallRecord({ ts: "2026-12-12T10:00:00.000Z", kind: "run", agent: "goose", model: null, model_effective: null, provider: "default",
      session_id: null, turn_id: null, autonomy: "read-only", hermetic: false, sandboxed: false, exit_code: 0, finish: null,
      duration_ms: 1, cwd: "/repo", labels: null, usage: result.usage! }, scratch.environment);
    const record = scratch.records()[0]!;
    return { envelope: (JSON.parse(result.stdout) as { codemux: { usage: Json } }).codemux.usage, source: record.cost_source, stored: record.usage as unknown as Json };
  }

  test("costSource estimated reaches the envelope and the ledger as harness-estimate", () => {
    const estimated = ledgerSource({ ...counts, cost: 0.4, costSource: "estimated" });
    expect(estimated.envelope).toMatchObject({ cost_usd: 0.4, cost_source: "harness-estimate" });
    expect(estimated.source).toBe("harness-estimate");
    // The ledger states the claim once, on the record.
    expect(estimated.stored.cost_source).toBeUndefined();
    expect(ledgerSource({ ...counts, cost: 0.4, costSource: "some_new_kind" }).source).toBe("harness-estimate");
  });

  test("a provider-reported cost, and one without a statement, keep the general rule", () => {
    const reported = ledgerSource({ ...counts, cost: 0.4, costSource: "provider_reported" });
    expect(reported.envelope.cost_source).toBeUndefined();
    expect(reported.source).toBe("billed");
    expect(ledgerSource({ ...counts, cost: 0.4 }).source).toBe("billed");
    expect(ledgerSource({ ...counts, costSource: "estimated" }).source).toBeNull();
  });

  test("a transcript with one estimated message is an estimate as a whole", () => {
    const parsed = parseGooseResultEnvelope(JSON.stringify({ messages: [
      { id: "a", role: "assistant", content: [{ type: "text", text: "one" }], metadata: { usage: { ...counts, cost: 0.1, costSource: "provider_reported" } } },
      { id: "b", role: "assistant", content: [{ type: "text", text: "two" }], metadata: { usage: { ...counts, cost: 0.2, costSource: "estimated" } } },
    ], metadata: {} }));
    expect(parsed?.usage.cost_usd).toBeCloseTo(0.3, 10);
    expect(costIsHarnessEstimate(parsed!.usage)).toBe(true);
  });

  test("a session's closing record follows its turns", () => {
    const scratch = ledgerScratch();
    cleanups.push(scratch.cleanup);
    const context: SessionCallContext = { agent: "goose", model: null, modelAlias: null, provider: "default", autonomy: "low", hermetic: false, sandboxed: true, cwd: "/repo" };
    const turn = parseGooseResultEnvelope(stdout({ ...counts, cost: 0.4, costSource: "estimated" }))!.usage;
    appendSessionTurnCallRecord(context, "s-estimated", "t1", Date.now(), "completed", turn, null, scratch.environment);
    // The drivers' fold keeps the numbers only.
    const folded = { input_tokens: 10, output_tokens: 2, cached_input_tokens: 0, total_tokens: 12, cost_usd: 0.4 };
    appendSessionCallRecord(context, "s-estimated", Date.now(), "ended", 0, folded, scratch.environment);
    appendSessionCallRecord(context, "s-other", Date.now(), "ended", 0, folded, scratch.environment);
    expect(scratch.records().map((record) => [record.kind, record.session_id, record.cost_source])).toEqual([
      ["session_turn", "s-estimated", "harness-estimate"], ["session", "s-estimated", "harness-estimate"], ["session", "s-other", "billed"]]);
  });
});
