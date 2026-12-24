/** The provider meter against an in-process fake endpoint: forwarding,
 * what the records hold, and the three caps. No harness is run. */
import { afterEach, describe, expect, test } from "bun:test";
import { applyOutputCap, requestWire, requestedModel } from "../src/provider-meter/policy.js";
import { decodeRequestBody, ProviderMeter } from "../src/provider-meter/proxy.js";

interface Seen { path: string; authorization: string | null; body: Record<string, unknown> | null; encoding: string | null }

const servers: Array<ReturnType<typeof Bun.serve>> = [];
const meters: ProviderMeter[] = [];

/** A fake OpenAI-compatible endpoint: answers with `usage`, or with `reply(seen)`. */
function upstream(reply?: (seen: Seen) => Response): { url: string; seen: Seen[] } {
  const seen: Seen[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
    const url = new URL(request.url);
    const text = await request.text();
    const entry: Seen = { path: `${url.pathname}${url.search}`, authorization: request.headers.get("authorization"),
      body: text === "" ? null : JSON.parse(text), encoding: request.headers.get("accept-encoding") };
    seen.push(entry);
    return reply?.(entry) ?? Response.json({ model: "served-model", choices: [{ message: { content: "OK" } }],
      usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 } });
  } });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}`, seen };
}

function meter(...args: ConstructorParameters<typeof ProviderMeter>): { meter: ProviderMeter; base: string } {
  const made = new ProviderMeter(...args);
  meters.push(made);
  return { meter: made, base: made.start() };
}

const chat = (base: string, body: Record<string, unknown> = { model: "asked", messages: [{ role: "user", content: "hi" }] }): Promise<Response> =>
  fetch(`${base}/chat/completions`, { method: "POST", headers: { authorization: "Bearer synthetic-key", "content-type": "application/json" }, body: JSON.stringify(body) });

afterEach(async () => {
  for (const made of meters.splice(0)) await made.finish();
  for (const server of servers.splice(0)) await server.stop(true);
});

describe("provider meter proxy", () => {
  test("forwards path, query, key and body to the override host and returns the response bytes", async () => {
    const fake = upstream();
    const { meter: made, base } = meter(`${fake.url}/v1?api-version=7`);
    // The base URL's query is not in the URL the harness is given; the meter adds it when it forwards.
    expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/cmx-[0-9a-f]{32}\/v1$/);
    const response = await fetch(`${base}/chat/completions`, { method: "POST",
      headers: { authorization: "Bearer synthetic-key" }, body: JSON.stringify({ model: "asked", messages: [] }) });
    expect(response.status).toBe(200);
    expect((await response.json() as { model: string }).model).toBe("served-model");
    expect(fake.seen).toEqual([{ path: "/v1/chat/completions?api-version=7", authorization: "Bearer synthetic-key",
      body: { model: "asked", messages: [] }, encoding: "identity" }]);
    const summary = await made.finish();
    expect(summary.servedModel).toBe("served-model");
    expect(summary.records).toEqual([{ path: "/v1/chat/completions", wire: "openai-chat", status: 200, requestedModel: "asked",
      servedModel: "served-model", usage: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 100, reportedCostUsd: null, priceKnown: true },
      costUsd: null, refused: null, loweredOutputCap: false, complete: true }]);
    // Never a header, the key, or a message.
    expect(JSON.stringify(summary)).not.toContain("synthetic-key");
  });

  test("a path that starts with two slashes is refused; the model listing passes unread (review 20)", async () => {
    const fake = upstream(() => Response.json({ object: "list", data: [] }));
    const { meter: made, base } = meter(fake.url);
    expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/cmx-[0-9a-f]{32}$/);
    // The `//host` form never leaves the meter: it is not a path of the endpoint.
    expect((await fetch(`${base}//other.invalid/models`)).status).toBe(403);
    expect(fake.seen).toHaveLength(0);
    await (await fetch(`${base}/models`)).text();
    expect(fake.seen).toHaveLength(1);
    expect(fake.seen[0]!.path).toBe("/models");
    const summary = await made.finish();
    expect(summary.servedModel).toBeNull();
    expect(summary.records[0]).toMatchObject({ wire: null, status: 403, refused: "not-forwarded", complete: true });
    expect(summary.records[1]).toMatchObject({ wire: null, status: 200, complete: true });
  });

  test("an upstream error passes through and is not a model reading", async () => {
    const fake = upstream(() => Response.json({ error: { message: "nope" } }, { status: 401 }));
    const { meter: made, base } = meter(fake.url, { budget: { limitUsd: 1, price: () => ({ input: 1, output: 1 }) } });
    expect((await chat(base)).status).toBe(401);
    const summary = await made.finish();
    expect(summary.stop).toBeNull();
    expect(summary.spentUsd).toBe(0);
  });

  test("two models across responses give no served model", async () => {
    let count = 0;
    const fake = upstream(() => Response.json({ model: `m${count++}`, usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    const { meter: made, base } = meter(fake.url);
    await (await chat(base)).text();
    await (await chat(base)).text();
    expect((await made.finish()).servedModel).toBeNull();
  });

  test("output cap: lowers the wire's own field, never raises one", async () => {
    const fake = upstream();
    const { meter: made, base } = meter(fake.url, { maxOutputTokens: 64 });
    await (await chat(base, { model: "asked", messages: [], max_tokens: 4096 })).text();
    await (await chat(base, { model: "asked", messages: [], max_completion_tokens: 16 })).text();
    await (await chat(base, { model: "asked", messages: [] })).text();
    expect(fake.seen.map((seen) => [seen.body!.max_tokens, seen.body!.max_completion_tokens])).toEqual([[64, undefined], [undefined, 16], [64, undefined]]);
    expect((await made.finish()).records.map((record) => record.loweredOutputCap)).toEqual([true, false, true]);
    const responses = { model: "m", input: "x" }, anthropic = { model: "m", messages: [], max_tokens: 9000 }, gemini = { contents: [] as unknown[] };
    expect(applyOutputCap(requestWire("/v1/responses", responses)!, responses, 64)).toBe(true);
    expect(applyOutputCap(requestWire("/v1/messages", anthropic)!, anthropic, 64)).toBe(true);
    expect(applyOutputCap(requestWire("/v1beta/models/g-1:streamGenerateContent", gemini)!, gemini, 64)).toBe(true);
    expect([responses, anthropic, gemini]).toEqual([{ model: "m", input: "x", max_output_tokens: 64 },
      { model: "m", messages: [], max_tokens: 64 }, { contents: [], generationConfig: { maxOutputTokens: 64 } }] as never);
    expect(requestedModel("/v1beta/models/g-1:streamGenerateContent", gemini)).toBe("g-1");
  });

  test("context cap: an oversized prompt is refused before sending, in the wire's error shape", async () => {
    const fake = upstream();
    const { meter: made, base } = meter(fake.url, { maxContextTokens: 50 });
    const refused = await chat(base, { model: "asked", messages: [{ role: "user", content: "x".repeat(600) }] });
    expect(refused.status).toBe(400);
    const error = (await refused.json() as { error: { code: string; message: string } }).error;
    expect(error.code).toBe("context_length_exceeded");
    expect(error.message).toContain("above the context cap of 50 tokens");
    expect(fake.seen).toEqual([]);
    const summary = await made.finish();
    expect(summary.contextRefusals).toBe(1);
    expect(summary.stop).toBeNull();
  });

  test("context cap: a prompt the provider counts above the cap stops the meter, and the ratio follows the provider", async () => {
    const fake = upstream();
    const { meter: made, base } = meter(fake.url, { maxContextTokens: 500 });
    // About 60 body bytes: estimated at 20 tokens, sent; the provider reports 1000 prompt tokens.
    expect((await chat(base)).status).toBe(200);
    await made.finish().then((summary) => {
      expect(summary.stop).toBe("context-cap-exceeded");
    });
    const again = meter(fake.url, { maxContextTokens: 5000 });
    await (await chat(again.base)).text();
    // After one response of 1000 prompt tokens for a small body, a body ten times larger is estimated above 5000.
    await Bun.sleep(20);
    const large = await chat(again.base, { model: "asked", messages: [{ role: "user", content: "y".repeat(600) }] });
    expect(large.status).toBe(400);
  });

  test("spend cap: charges each response, then refuses the next request", async () => {
    const fake = upstream();
    // 1000 input + 100 output tokens at 100 and 1000 USD per million tokens: 0.2 USD a response.
    const { meter: made, base } = meter(fake.url, { budget: { limitUsd: 0.3, price: () => ({ input: 100, output: 1000 }) } });
    expect((await chat(base, { model: "asked", messages: [], stream: true })).status).toBe(200);
    expect(fake.seen[0]!.body!.stream_options).toEqual({ include_usage: true });
    await Bun.sleep(20);
    expect((await chat(base)).status).toBe(200);
    await Bun.sleep(20);
    const refused = await chat(base);
    expect(refused.status).toBe(400);
    expect((await refused.json() as { error: { message: string } }).error.message).toContain("spend limit of 0.3 USD");
    expect(fake.seen).toHaveLength(2);
    const summary = await made.finish();
    expect(summary.stop).toBe("budget-limit");
    expect(summary.spentUsd).toBeCloseTo(0.4, 10);
    expect(summary.records.map((record) => record.refused)).toEqual([null, null, "budget-limit"]);
  });

  test("spend cap: a provider-reported charge wins; a response without usage or price fails closed", async () => {
    const reported = upstream(() => Response.json({ model: "m", usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.5 } }));
    const first = meter(reported.url, { budget: { limitUsd: 5, price: () => null } });
    await (await chat(first.base)).text();
    expect(await first.meter.finish()).toMatchObject({ spentUsd: 0.5, stop: null });
    for (const reply of [() => Response.json({ model: "m", choices: [] }), undefined]) {
      const fake = upstream(reply);
      const made = meter(fake.url, { budget: { limitUsd: 5, price: () => null } });
      await (await chat(made.base)).text();
      await Bun.sleep(20);
      expect((await chat(made.base)).status).toBe(400);
      expect((await made.meter.finish()).stop).toBe("budget-unpriced");
    }
  });

  test("an unreachable upstream answers 502 and, under a spend cap, ends its guarantee", async () => {
    const { meter: made, base } = meter("http://127.0.0.1:1/v1", { budget: { limitUsd: 1, price: () => ({ input: 1, output: 1 }) } });
    expect((await chat(base)).status).toBe(502);
    expect((await made.finish()).stop).toBe("budget-unpriced");
  });
});

// Review of 2026-12-09.
describe("review fixes", () => {
  test("a prompt past the long-context threshold is charged at that tier", async () => {
    const big = upstream(() => Response.json({ model: "served-model", choices: [{ message: { content: "OK" } }],
      usage: { prompt_tokens: 200_000, completion_tokens: 0, total_tokens: 200_000 } }));
    const price = { input: 1, output: 1, longContext: { aboveInputTokens: 100_000, price: { input: 5, output: 5 } } };
    const { meter: made, base } = meter(big.url, { budget: { limitUsd: 10, price: () => price } });
    expect((await chat(base)).status).toBe(200);
    // 200,000 tokens at 5 USD per million, not at 1.
    expect((await made.finish()).spentUsd).toBeCloseTo(1, 6);
  });

  test("a request without the run's secret path is not forwarded, recorded, or charged", async () => {
    const fake = upstream();
    const { meter: made, base } = meter(fake.url, { budget: { limitUsd: 1, price: () => ({ input: 100, output: 100 }) } });
    const origin = new URL(base).origin;
    const outsider = await fetch(`${origin}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "asked", messages: [{ role: "user", content: "hi" }] }) });
    expect(outsider.status).toBe(404);
    expect((await fetch(`${origin}/cmx-${"0".repeat(32)}/chat/completions`, { method: "POST", body: "{}" })).status).toBe(404);
    expect(fake.seen).toEqual([]);
    const summary = await made.finish();
    expect(summary.records).toEqual([]);
    expect(summary.spentUsd).toBe(0);
  });

  test("after a budget stop a request of an unknown shape is refused too", async () => {
    const fake = upstream();
    const { meter: made, base } = meter(fake.url, { budget: { limitUsd: 0.0001, price: () => ({ input: 100, output: 1000 }) } });
    expect((await chat(base)).status).toBe(200);
    await Bun.sleep(20);
    const before = fake.seen.length;
    const odd = await fetch(`${base}/some/other/endpoint`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ anything: 1 }) });
    expect(odd.status).toBe(400);
    expect(fake.seen.length).toBe(before);
    expect((await made.finish()).stop).toBe("budget-limit");
  });

  // Review of 2026-12-10.
  test("a Gemini token-count call is forwarded unpriced and does not stop a budgeted run", async () => {
    const fake = upstream((seen) => seen.path.endsWith(":countTokens") ? Response.json({ totalTokens: 12 })
      : Response.json({ candidates: [{ content: { parts: [{ text: "OK" }] }, finishReason: "STOP" }], modelVersion: "gemini-x",
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1, totalTokenCount: 11 } }));
    const { meter: made, base } = meter(fake.url, { budget: { limitUsd: 5, price: () => ({ input: 1, output: 1 }) } });
    const post = (method: string) => fetch(`${base}/v1beta/models/gemini-x:${method}`, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }) });
    expect((await post("countTokens")).status).toBe(200);
    expect((await post("generateContent")).status).toBe(200);
    const summary = await made.finish();
    expect(summary.stop).toBeNull();
    expect(summary.records.map((record) => record.wire)).toEqual([null, "gemini"]);
  });

  test("finish returns although an upstream stream never ends", async () => {
    const hanging = upstream(() => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('data: {"model":"served-model"}\n\n')); },
    }), { headers: { "content-type": "text/event-stream" } }));
    const { meter: made, base } = meter(hanging.url, { budget: { limitUsd: 10, price: () => ({ input: 1, output: 1 }) } });
    const response = await chat(base, { model: "asked", stream: true, messages: [{ role: "user", content: "hi" }] });
    expect(response.status).toBe(200);
    const started = Date.now();
    const summary = await made.finish(50);
    expect(Date.now() - started).toBeLessThan(3000);
    // The open copy was never settled, so the request is not counted as complete.
    expect(summary.records.at(-1)?.complete).toBe(false);
    // Review round 3, finding 2: its spend is unknown, so the spend limit was not kept.
    expect(summary.stop).toBe("budget-unpriced");
    expect(summary.records.at(-1)?.costUsd).toBeNull();
    await response.body?.cancel();
  });
});

describe("review round 3", () => {
  const events = (list: unknown[]): Response => new Response(
    list.map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } });
  const priced = { budget: { limitUsd: 10, price: () => ({ input: 100, output: 100 }) } };

  // Finding 1.
  test("a stream that ends without its terminal event, or after an error event, is not priced", async () => {
    const chunk = { model: "served-model", choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100 } };
    for (const list of [[chunk], [chunk, { error: { message: "overloaded" } }, "[DONE]"]]) {
      const cut = upstream(() => events(list));
      const { meter: made, base } = meter(cut.url, priced);
      await (await chat(base, { model: "asked", stream: true, messages: [] })).text();
      const summary = await made.finish();
      expect(summary).toMatchObject({ stop: "budget-unpriced", spentUsd: 0 });
      expect(summary.records[0]).toMatchObject({ complete: false, costUsd: null });
    }
    const whole = upstream(() => events([{ model: "served-model", choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100 } }, "[DONE]"]));
    const { meter: made, base } = meter(whole.url, priced);
    await (await chat(base, { model: "asked", stream: true, messages: [] })).text();
    const summary = await made.finish();
    expect(summary.stop).toBeNull();
    expect(summary.spentUsd).toBeCloseTo(0.11, 10);
  });

  // Finding 2.
  test("a copy still open at the drain deadline is unpriced, and what it reads later changes nothing", async () => {
    let release: (() => void) | undefined;
    const slow = upstream(() => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"model":"served-model","choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":100}}\n\n'));
        release = () => { controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n")); controller.close(); };
      },
    }), { headers: { "content-type": "text/event-stream" } }));
    const { meter: made, base } = meter(slow.url, priced);
    const response = await chat(base, { model: "asked", stream: true, messages: [] });
    const summary = await made.finish(50);
    expect(summary).toMatchObject({ stop: "budget-unpriced", spentUsd: 0 });
    release?.();
    await Bun.sleep(30);
    expect(made.summary()).toMatchObject({ stop: "budget-unpriced", spentUsd: 0 });
    await response.body?.cancel().catch(() => undefined);
    // Without a spend limit an open copy stops nothing.
    const plain = meter(slow.url);
    const second = await chat(plain.base, { model: "asked", stream: true, messages: [] });
    expect((await plain.meter.finish(50)).stop).toBeNull();
    await second.body?.cancel().catch(() => undefined);
  });

  // Finding 3.
  test("usage the token prices do not cover fails closed unless the endpoint reported its charge", async () => {
    const audio = { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { audio_tokens: 500 } };
    const unknown = upstream(() => Response.json({ model: "served-model", choices: [], usage: audio }));
    const first = meter(unknown.url, priced);
    await (await chat(first.base)).text();
    const stopped = await first.meter.finish();
    expect(stopped).toMatchObject({ stop: "budget-unpriced", spentUsd: 0 });
    expect(stopped.records[0]).toMatchObject({ costUsd: null, usage: { priceKnown: false } });
    const reported = upstream(() => Response.json({ model: "served-model", choices: [], usage: { ...audio, cost: 0.25 } }));
    const second = meter(reported.url, priced);
    await (await chat(second.base)).text();
    expect(await second.meter.finish()).toMatchObject({ stop: null, spentUsd: 0.25 });
  });

  // Finding 4.
  test("a dated snapshot of the requested alias is priced as the alias; another unpriced served model is not", async () => {
    const asked: Array<string | null> = [];
    const table = (model: string | null) => { asked.push(model); return model === "gpt-4o" ? { input: 100, output: 100 } : null; };
    const rows: Array<[string, string, number | null]> = [
      ["gpt-4o", "gpt-4o-2024-08-06", 0.11],
      ["gpt-4o", "gpt-4o", 0.11],
      ["gpt-4o", "some-other-model", null],
      ["gpt-4o", "gpt-4o-mini", null],
      ["unlisted", "gpt-4o", 0.11],
    ];
    for (const [requested, served, cost] of rows) {
      const fake = upstream(() => Response.json({ model: served, choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100 } }));
      const { meter: made, base } = meter(fake.url, { budget: { limitUsd: 10, price: table } });
      await (await chat(base, { model: requested, messages: [] })).text();
      const summary = await made.finish();
      expect(summary.stop, `${requested} served as ${served}`).toBe(cost === null ? "budget-unpriced" : null);
      if (cost !== null) expect(summary.spentUsd, `${requested} served as ${served}`).toBeCloseTo(cost, 10);
    }
    // The served model is asked first.
    expect(asked.slice(0, 2)).toEqual(["gpt-4o-2024-08-06", "gpt-4o"]);
    // With no served name the requested model prices the response.
    const unnamed = upstream(() => Response.json({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100 } }));
    const last = meter(unnamed.url, { budget: { limitUsd: 10, price: table } });
    await (await chat(last.base, { model: "gpt-4o", messages: [] })).text();
    expect((await last.meter.finish()).spentUsd).toBeCloseTo(0.11, 10);
  });

  // Finding 7.
  test("an upstream redirect is refused, absolute or relative, and never reaches the harness", async () => {
    for (const [location, host] of [["https://elsewhere.invalid/v1/chat/completions", "elsewhere.invalid"], ["/v2/chat/completions", null]] as const) {
      const moved = upstream(() => new Response(null, { status: 307, headers: { location } }));
      const { meter: made, base } = meter(`${moved.url}/v1`, priced);
      const response = await fetch(`${base}/chat/completions`, { method: "POST", redirect: "manual",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "asked", messages: [] }) });
      expect(response.status, location).toBe(502);
      expect(response.headers.get("location"), location).toBeNull();
      const message = (await response.json() as { error: { message: string } }).error.message;
      expect(message).toContain(`answered 307 with a redirect to ${host ?? new URL(moved.url).host}`);
      expect(message).toContain("set the provider override base URL to the final endpoint");
      expect(moved.seen).toHaveLength(1);
      const summary = await made.finish();
      // A redirect is not a billed response: it ends nothing by itself.
      expect(summary).toMatchObject({ stop: null, spentUsd: 0 });
      expect(summary.records[0]).toMatchObject({ status: 307, complete: true });
    }
  });
});

describe("review round 7", () => {
  const priced = { budget: { limitUsd: 10, price: (model: string | null) => model === "asked" || model === "served-model" ? { input: 100, output: 100 } : null } };

  // Finding 1.
  test("a stream with a malformed data event is not priced", async () => {
    const body = 'data: {"model":"served-model","choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":1}}\n\ndata: {"usage":{"completion_tokens":\n\ndata: [DONE]\n\n';
    const fake = upstream(() => new Response(body, { headers: { "content-type": "text/event-stream" } }));
    const { meter: made, base } = meter(fake.url, priced);
    await (await chat(base, { model: "asked", stream: true, messages: [] })).text();
    const summary = await made.finish();
    expect(summary).toMatchObject({ stop: "budget-unpriced", spentUsd: 0 });
    expect(summary.records[0]).toMatchObject({ complete: false, costUsd: null });
  });

  // Finding 2.
  test("a request still waiting for upstream headers when the run ends is unpriced", async () => {
    let answer: ((response: Response) => void) | undefined;
    const seen: string[] = [];
    const made = new ProviderMeter("https://provider.invalid/v1", priced, (request) => {
      seen.push(new URL(request.url).pathname);
      return new Promise<Response>((resolve) => { answer = resolve; });
    });
    meters.push(made);
    const base = made.start();
    const waiting = chat(base).catch(() => null);
    while (seen.length === 0) await Bun.sleep(5);
    // The upstream has the request and has sent no headers: the provider may bill it.
    const summary = await made.finish(50);
    expect(seen).toEqual(["/v1/chat/completions"]);
    expect(summary).toMatchObject({ stop: "budget-unpriced", spentUsd: 0 });
    expect(summary.records[0]).toMatchObject({ complete: false, costUsd: null });
    // A late answer changes nothing.
    answer?.(Response.json({ model: "served-model", choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100 } }));
    await waiting;
    expect(made.summary()).toMatchObject({ stop: "budget-unpriced", spentUsd: 0 });
  });

  test("finish waits for a request that answers within the drain time, and returns at once with none open", async () => {
    const slow = new ProviderMeter("https://provider.invalid/v1", priced, async () => {
      await Bun.sleep(60);
      return Response.json({ model: "served-model", choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100 } });
    });
    meters.push(slow);
    const pending = chat(slow.start()).then((response) => response.text());
    await Bun.sleep(20);
    const summary = await slow.finish(2000);
    expect(summary.stop).toBeNull();
    expect(summary.spentUsd).toBeCloseTo(0.11, 10);
    await pending;
    const idle = meter("https://provider.invalid/v1", priced);
    const started = Date.now();
    await idle.meter.finish(2000);
    expect(Date.now() - started).toBeLessThan(500);
  });

  // Finding 3.
  test("a response that names conflicting models is never priced as the requested model", async () => {
    const body = 'data: {"model":"served-model","choices":[]}\n\ndata: {"model":"some-larger-model","choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":100}}\n\ndata: [DONE]\n\n';
    const mixed = upstream(() => new Response(body, { headers: { "content-type": "text/event-stream" } }));
    const first = meter(mixed.url, priced);
    await (await chat(first.base, { model: "asked", stream: true, messages: [] })).text();
    const stopped = await first.meter.finish();
    expect(stopped).toMatchObject({ stop: "budget-unpriced", spentUsd: 0, servedModel: null });
    // Two responses, each naming one model: each is priced by its own, and an unpriced one stops the run.
    let count = 0;
    const two = upstream(() => Response.json({ model: count++ === 0 ? "served-model" : "unlisted-model", choices: [],
      usage: { prompt_tokens: 1000, completion_tokens: 100 } }));
    const second = meter(two.url, priced);
    await (await chat(second.base)).text();
    await Bun.sleep(20);
    await (await chat(second.base)).text();
    const summary = await second.meter.finish();
    expect(summary.records.map((record) => record.costUsd)).toEqual([expect.closeTo(0.11, 10), null]);
    expect(summary).toMatchObject({ stop: "budget-unpriced", servedModel: null });
  });

  // Finding 4.
  test("a compressed request body is decoded, capped and charged; an unreadable encoding is refused", async () => {
    const { gzipSync, deflateSync, brotliCompressSync, zstdCompressSync } = await import("node:zlib");
    const fake = upstream();
    const { meter: made, base } = meter(fake.url, { ...priced, maxOutputTokens: 64 });
    const plain = JSON.stringify({ model: "asked", messages: [{ role: "user", content: "hi" }], max_tokens: 4096 });
    const post = (body: Uint8Array | string, encoding: string): Promise<Response> => fetch(`${base}/chat/completions`, { method: "POST",
      headers: { "content-type": "application/json", "content-encoding": encoding }, body });
    for (const [encoding, bytes] of [["gzip", gzipSync(plain)], ["deflate", deflateSync(plain)], ["br", brotliCompressSync(plain)],
      ["zstd", zstdCompressSync(plain)], ["gzip, br", brotliCompressSync(gzipSync(plain))]] as const) {
      expect((await post(bytes, encoding)).status, encoding).toBe(200);
      await Bun.sleep(10);
    }
    // The endpoint received readable JSON with the cap applied and no stale encoding header.
    expect(fake.seen).toHaveLength(5);
    for (const seen of fake.seen) expect(seen.body).toMatchObject({ model: "asked", max_tokens: 64 });
    expect(decodeRequestBody(new TextEncoder().encode(plain), "identity")).toEqual(new TextEncoder().encode(plain));
    // Not forwarded: an encoding the meter cannot read, and bytes that do not decode.
    const unknown = await post(plain, "compress");
    expect(unknown.status).toBe(415);
    expect((await unknown.json() as { error: { message: string } }).error.message).toContain('cannot read a request body with Content-Encoding "compress"');
    expect((await post("not gzip at all", "gzip")).status).toBe(415);
    expect(fake.seen).toHaveLength(5);
    const summary = await made.finish();
    expect(summary.spentUsd).toBeCloseTo(0.55, 10);
    expect(summary.records.filter((record) => record.wire === "openai-chat" && record.loweredOutputCap)).toHaveLength(5);
    expect(summary.records.filter((record) => record.status === 415)).toHaveLength(2);
  });

  // Finding 5.
  test("a successful model response without a body is unpriced", async () => {
    const made = new ProviderMeter("https://provider.invalid/v1", priced, async () => new Response(null, { status: 200 }));
    meters.push(made);
    expect((await chat(made.start())).status).toBe(200);
    const summary = await made.finish();
    expect(summary).toMatchObject({ stop: "budget-unpriced", spentUsd: 0 });
    expect(summary.records[0]).toMatchObject({ status: 200, complete: false, costUsd: null });
    // Without a spend limit it stops nothing.
    const plain = new ProviderMeter("https://provider.invalid/v1", {}, async () => new Response(null, { status: 200 }));
    meters.push(plain);
    await chat(plain.start());
    expect((await plain.finish()).stop).toBeNull();
  });
});
