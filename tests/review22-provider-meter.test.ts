/** Review 22, the provider meter: where a held key may go and what comes
 * back (held-key.ts), the default route of a Codex base URL with a query,
 * error bodies the meter cannot read (error-body.ts), token totals the
 * parts do not explain (wire.ts), and the estimate over charged error
 * responses (estimate.ts). In-process senders and synthetic values only;
 * no harness and no endpoint is called. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { codexDefaultRoute } from "../src/codex-default-route.js";
import { meterEstimate } from "../src/provider-meter/estimate.js";
import type { MeterPolicy } from "../src/provider-meter/policy.js";
import { ProviderMeter, type MeterSummary } from "../src/provider-meter/proxy.js";
import { MAX_METERED_BODY_BYTES, readResponse, ResponseReading } from "../src/provider-meter/wire.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review22-meter-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const KEY = "operator-key-0123456789";
const STAND_IN = "codemux-held-key-00112233445566778899aabbccddeeff";
const HELD = { standIn: STAND_IN, key: KEY };
const CHAT = { model: "asked", messages: [{ role: "user", content: "hi" }] };

const meters: ProviderMeter[] = [];
afterEach(async () => { for (const made of meters.splice(0)) await made.finish(0); });

/** A meter over an in-process sender; `sent` holds every request the sender received. */
function metered(reply: (request: Request) => Response | Promise<Response>, policy: MeterPolicy = {}, held?: typeof HELD): { meter: ProviderMeter; base: string; sent: Headers[] } {
  const sent: Headers[] = [];
  const meter = new ProviderMeter("http://endpoint.invalid/v1", { note: () => undefined, ...policy },
    async (request) => { sent.push(new Headers(request.headers)); return reply(request); }, undefined, held);
  meters.push(meter);
  return { meter, base: meter.start(), sent };
}

const post = (url: string, headers: Record<string, string> = {}, body: unknown = CHAT): Promise<Response> =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

/** An endpoint that quotes every request header in its answer, as a provider's error for an unknown header value does. */
const echo = (status: number) => (request: Request): Response =>
  Response.json({ error: { message: `unexpected headers: ${JSON.stringify([...request.headers])}` } }, { status });

describe("a held key (S1)", () => {
  test("the stand-in in a header that is not a credential header is refused and never forwarded", async () => {
    const { meter, base, sent } = metered(echo(400), {}, HELD);
    const response = await post(`${base}/chat/completions`, { authorization: `Bearer ${STAND_IN}`, "anthropic-beta": STAND_IN });
    const text = await response.text();
    expect(text).not.toContain(KEY);
    expect(response.status).toBe(400);
    expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe("codemux_stand_in_key_misplaced");
    expect(sent).toEqual([]);
    const summary = await meter.finish();
    expect(summary.records).toMatchObject([{ status: 400, refused: "not-forwarded", wire: null }]);
    expect(summary.modelRequests).toBe(0);
  });

  test("the stand-in beside other text, in the query, or in the body is refused", async () => {
    const { base, sent } = metered(echo(400), {}, HELD);
    const attempts = [
      await post(`${base}/chat/completions`, { authorization: `Bearer ${STAND_IN} trailing` }),
      await post(`${base}/chat/completions`, { "x-api-key": `prefix-${STAND_IN}` }),
      await post(`${base}/chat/completions?key=${STAND_IN}`),
      await post(`${base}/chat/completions?key=${encodeURIComponent(STAND_IN).replace("c", "%63")}`),
      await post(`${base}/chat/completions`, { authorization: `Bearer ${STAND_IN}` }, { ...CHAT, user: STAND_IN }),
      await fetch(`${base}/models`, { headers: { "x-title": STAND_IN } }),
    ];
    for (const response of attempts) {
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("codemux_stand_in_key_misplaced");
    }
    expect(sent).toEqual([]);
  });

  test("the key replaces the stand-in as the whole value of each credential header, with or without Bearer", async () => {
    const { base, sent } = metered(() => Response.json({ model: "served", usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), {}, HELD);
    const response = await post(`${base}/chat/completions`,
      { authorization: `Bearer ${STAND_IN}`, "x-api-key": STAND_IN, "api-key": STAND_IN, "x-goog-api-key": STAND_IN, "x-title": "plain" });
    expect(response.status).toBe(200);
    await response.text();
    const headers = sent[0]!;
    expect([headers.get("authorization"), headers.get("x-api-key"), headers.get("api-key"), headers.get("x-goog-api-key"), headers.get("x-title")])
      .toEqual([`Bearer ${KEY}`, KEY, KEY, KEY, "plain"]);
  });

  test("an endpoint that repeats the key has it removed from the headers and the body it returns", async () => {
    // The key is split over two chunks of the body.
    const parts = [`{"error":{"message":"bad key ${KEY.slice(0, 9)}`, `${KEY.slice(9)} given, again ${KEY}"}}`];
    for (const status of [200, 401]) {
      const { base } = metered(() => new Response(new ReadableStream<Uint8Array>({
        start(controller) { for (const part of parts) controller.enqueue(new TextEncoder().encode(part)); controller.close(); },
      }), { status, headers: { "content-type": "application/json", "x-echo": `key=${KEY}` } }), {}, HELD);
      const response = await post(`${base}/chat/completions`, { authorization: `Bearer ${STAND_IN}` });
      const text = await response.text();
      expect(response.status).toBe(status);
      expect(`${JSON.stringify([...response.headers])}${text}`).not.toContain(KEY);
      expect(text).toContain("bad key [codemux: provider key removed] given, again [codemux: provider key removed]");
    }
  });

  test("the forwarded request asks for an unencoded body, whatever the caller accepts", async () => {
    const { base, sent } = metered(() => Response.json({ model: "served" }), {}, HELD);
    await (await post(`${base}/chat/completions`, { authorization: `Bearer ${STAND_IN}`, "accept-encoding": "gzip, br" })).text();
    expect(sent[0]!.get("accept-encoding")).toBe("identity");
  });

  test("a response the endpoint encodes anyway is decoded, read, checked, and returned unencoded", async () => {
    const answer = { model: "served", choices: [{ message: { content: "OK" } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.25 } };
    for (const [coding, pack] of [["gzip", gzipSync], ["br", brotliCompressSync]] as const) {
      const { meter, base } = metered(() => new Response(pack(JSON.stringify(answer)), { headers: { "content-type": "application/json", "content-encoding": coding } }),
        { budget: { limitUsd: 10, price: () => null } }, HELD);
      const response = await post(`${base}/chat/completions`, { authorization: `Bearer ${STAND_IN}` });
      expect([coding, response.status, response.headers.get("content-encoding"), response.headers.get("content-length")]).toEqual([coding, 200, null, null]);
      expect(await response.json()).toEqual(answer);
      const summary = await meter.finish();
      expect([summary.spentUsd, summary.stop]).toEqual([0.25, null]);
    }
    // The key inside encoded bytes is found and removed, on an error response too.
    const { base } = metered(() => new Response(gzipSync(JSON.stringify({ error: { message: `bad key ${KEY}` } })),
      { status: 400, headers: { "content-type": "application/json", "content-encoding": "gzip" } }), {}, HELD);
    const quoted = await post(`${base}/chat/completions`, { authorization: `Bearer ${STAND_IN}` });
    expect([quoted.status, await quoted.json()]).toEqual([400, { error: { message: "bad key [codemux: provider key removed]" } }]);
  });

  test("an event stream is passed on chunk by chunk, with a key split over two chunks removed", async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const encoder = new TextEncoder();
    const { base } = metered(() => new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode(`data: {"choices":[{"delta":{"content":"first"}}]}\n\n`));
        await gate;
        controller.enqueue(encoder.encode(`data: {"choices":[{"delta":{"content":"${KEY.slice(0, 7)}`));
        controller.enqueue(encoder.encode(`${KEY.slice(7)}"}}]}\n\ndata: [DONE]\n\n`));
        controller.close();
      },
    }), { headers: { "content-type": "text/event-stream" } }), {}, HELD);
    const response = await post(`${base}/chat/completions`, { authorization: `Bearer ${STAND_IN}` }, { ...CHAT, stream: true });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    // The first event arrives while the endpoint has sent nothing more.
    let text = decoder.decode((await reader.read()).value, { stream: true });
    expect(text).toBe(`data: {"choices":[{"delta":{"content":"first"}}]}\n\n`);
    release();
    for (let next = await reader.read(); !next.done; next = await reader.read()) text += decoder.decode(next.value, { stream: true });
    expect(text).not.toContain(KEY);
    expect(text).toEndWith(`data: {"choices":[{"delta":{"content":"[codemux: provider key removed]"}}]}\n\ndata: [DONE]\n\n`);
  });

  test("a coding the meter cannot decode cannot be checked for the key and is not returned", async () => {
    const { meter, base } = metered(() => new Response(JSON.stringify({ error: { message: KEY } }),
      { status: 400, headers: { "content-type": "application/json", "content-encoding": "compress" } }), {}, HELD);
    const response = await post(`${base}/chat/completions`, { authorization: `Bearer ${STAND_IN}` });
    expect(response.status).toBe(502);
    expect(response.headers.get("content-encoding")).toBeNull();
    const text = await response.text();
    expect(text).toContain("returns no response it cannot check for that key");
    expect(text).not.toContain(KEY);
    expect((await meter.finish()).records[0]).toMatchObject({ status: 400, complete: false });
  });
});

test("codex: a base_url with a query string gets no default-route meter (S4)", () => {
  const route = (config: string) => {
    const home = mkdtempSync(join(root, "codex-"));
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.toml"), config);
    return codexDefaultRoute(home, {});
  };
  const entry = route('model_provider = "company"\n[model_providers.company]\nbase_url = "https://llm.company.invalid/v1?api-key=query-secret"\n');
  expect(entry).toEqual({ unknown: expect.stringContaining('selects the model provider "company", whose base_url carries a query string') });
  const moved = route('openai_base_url = "https://proxy.company.invalid/v1?token=query-secret"\n');
  expect(moved).toEqual({ unknown: expect.stringContaining("sets an openai_base_url that carries a query string") });
  // The refusal names the cause, never the query's value.
  expect(JSON.stringify([entry, moved])).not.toContain("query-secret");
  expect(route('openai_base_url = "https://proxy.company.invalid/v1?"\n')).toHaveProperty("unknown");
  expect(route('model_provider = "company"\n[model_providers.company]\nbase_url = "https://llm.company.invalid/v1"\n'))
    .toEqual({ route: { upstream: "https://llm.company.invalid/v1", provider: "company" } });
});

describe("an error response under a spend limit (E8)", () => {
  const budget: MeterPolicy = { budget: { limitUsd: 10, price: () => null } };
  const error = (usage: Record<string, unknown>): string => JSON.stringify({ error: { message: "failed after generation" }, usage });
  const run = async (reply: () => Response): Promise<MeterSummary> => {
    const { meter, base } = metered(reply, budget);
    // A body whose read fails may reset the caller's connection before the status arrives.
    const response = await post(`${base}/chat/completions`).catch(() => null);
    if (response !== null) expect(response.status).toBe(500);
    await response?.arrayBuffer().catch(() => undefined);
    return meter.finish();
  };
  const json = { "content-type": "application/json" };

  test("an encoded error body is decoded and its stated charge is counted", async () => {
    const body = error({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.25 });
    for (const [coding, packed] of [["gzip", gzipSync(body)], ["br", brotliCompressSync(body)]] as const) {
      const summary = await run(() => new Response(packed, { status: 500, headers: { ...json, "content-encoding": coding } }));
      expect([coding, summary.spentUsd, summary.stop]).toEqual([coding, 0.25, null]);
      expect(summary.records[0]).toMatchObject({ status: 500, costUsd: 0.25, complete: true });
    }
  });

  test("a cut, undecodable, or failed error body leaves the spend unknown: budget-unpriced", async () => {
    const whole = error({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.25 });
    const failing = (): Response => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(whole.slice(0, 20))); },
      pull(controller) { controller.error(new Error("connection reset")); },
    }), { status: 500, headers: json });
    const cases: Array<[string, () => Response]> = [
      ["cut JSON", () => new Response(whole.slice(0, -12), { status: 500, headers: json })],
      ["gzip that does not decode", () => new Response("not gzip", { status: 500, headers: { ...json, "content-encoding": "gzip" } })],
      ["an unknown coding", () => new Response(whole, { status: 500, headers: { ...json, "content-encoding": "compress" } })],
      ["a failed read", failing],
    ];
    for (const [name, reply] of cases) {
      const summary = await run(reply);
      expect([name, summary.stop, summary.spentUsd]).toEqual([name, "budget-unpriced", 0]);
      expect(summary.records[0]).toMatchObject({ status: 500, costUsd: null, complete: false });
    }
  });

  test("an error body above the size bound leaves the spend unknown: budget-unpriced", async () => {
    // Valid JSON with a stated charge, one byte past what the meter reads.
    const head = '{"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15,"cost":0.25},"pad":"';
    const body = `${head}${"a".repeat(MAX_METERED_BODY_BYTES + 1 - head.length - 2)}"}`;
    expect(Buffer.byteLength(body)).toBe(MAX_METERED_BODY_BYTES + 1);
    const summary = await run(() => new Response(body, { status: 500, headers: json }));
    expect([summary.stop, summary.spentUsd]).toEqual(["budget-unpriced", 0]);
    expect(summary.records[0]).toMatchObject({ status: 500, costUsd: null, complete: false });
  });

  test("a readable error body without usage still costs nothing", async () => {
    for (const reply of [
      () => Response.json({ error: { message: "overloaded" } }, { status: 500 }),
      () => new Response("<html><body>502 Bad Gateway</body></html>", { status: 500, headers: { "content-type": "text/html" } }),
      () => new Response("upstream connect error", { status: 500 }),
      () => new Response(gzipSync(JSON.stringify({ error: { message: "overloaded" } })), { status: 500, headers: { ...json, "content-encoding": "gzip" } }),
    ]) {
      const summary = await run(reply);
      expect([summary.stop, summary.spentUsd]).toEqual([null, 0]);
      expect(summary.records[0]).toMatchObject({ status: 500, costUsd: null, complete: true });
    }
  });

  test("readResponse says when it could not take a body's content", async () => {
    const stream = (text: string, fail = false): ReadableStream<Uint8Array> => new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(text)); if (!fail) controller.close(); },
      pull(controller) { controller.error(new Error("connection reset")); },
    });
    expect((await readResponse("application/json", stream('{"usage":{"prompt_tokens":'))).unreadable).toBe(true);
    expect((await readResponse("application/json", stream('{"usage":', true))).unreadable).toBe(true);
    expect((await readResponse("text/plain", stream("Bad Gateway"))).unreadable).toBe(false);
    expect((await readResponse("application/json", stream('{"error":{"message":"x"}}')))).toMatchObject({ unreadable: false, complete: false });
  });
});

describe("token totals the parts do not explain (E9, E10)", () => {
  const read = (...events: unknown[]): ResponseReading => {
    const reading = new ResponseReading();
    for (const event of events) reading.observe(event);
    return reading;
  };

  test("an OpenAI Responses total above input plus output has no table price", () => {
    const reading = read({ model: "served", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 100 } });
    expect(reading.usage).toMatchObject({ input: 10, output: 5, priceKnown: false });
    expect(read({ usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }).usage).toMatchObject({ input: 10, output: 5, priceKnown: true });
    // A total that is not a count is no usable statement.
    const invalid = read({ usage: { input_tokens: 10, output_tokens: 5, total_tokens: -1 } });
    expect([invalid.usage, invalid.usageStated]).toEqual([null, true]);
  });

  test("a total without parts is stated usage without a price, on a 2xx and on an error", async () => {
    const reading = read({ usage: { total_tokens: 123 } });
    expect([reading.usageStated, reading.usage]).toEqual([true, null]);
    expect(read({ usage: { total_tokens: 0 } }).usageStated).toBe(false);
    const { meter, base } = metered(() => Response.json({ error: { message: "failed" }, usage: { total_tokens: 123 } }, { status: 500 }),
      { budget: { limitUsd: 10, price: () => ({ input: 1, output: 1 }) } });
    await (await post(`${base}/responses`, {}, { model: "asked", input: "hi" })).text();
    const summary = await meter.finish();
    expect([summary.stop, summary.spentUsd]).toEqual(["budget-unpriced", 0]);
  });

  test("a mismatched Responses total is not priced as the parts alone", async () => {
    const { meter, base } = metered(() => Response.json({ model: "asked", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 100 } }),
      { budget: { limitUsd: 10, price: () => ({ input: 1, output: 1 }) } });
    await (await post(`${base}/responses`, {}, { model: "asked", input: "hi" })).text();
    const summary = await meter.finish();
    expect([summary.stop, summary.records[0]!.costUsd]).toEqual(["budget-unpriced", null]);
  });

  test("Gemini usage that once did not add up stays without a table price", () => {
    const first = { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 100 } };
    const later = { usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
    expect(read(first).usage).toMatchObject({ input: 10, output: 5, priceKnown: false });
    expect(read(first, later).usage).toMatchObject({ input: 10, output: 5, priceKnown: false });
    expect(read(later).usage).toMatchObject({ input: 1, output: 1, priceKnown: true });
  });
});

describe("the estimate over error responses (E11)", () => {
  const policy: MeterPolicy = { price: () => null, priceStated: true };

  test("a charged error response is part of the estimate, which then equals the spend", async () => {
    let calls = 0;
    const usage = (cost: number) => ({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost });
    const { meter, base } = metered(() => {
      calls += 1;
      return calls === 1 ? Response.json({ error: { message: "failed after generation" }, usage: usage(0.25) }, { status: 500 })
        : Response.json({ model: "served", choices: [], usage: usage(0.5) });
    }, policy);
    await (await post(`${base}/chat/completions`)).text();
    await (await post(`${base}/chat/completions`)).text();
    const summary = await meter.finish();
    expect(summary.spentUsd).toBe(0.75);
    expect(meterEstimate(summary, policy)).toEqual({ usd: 0.75, price: "endpoint", reason: null });
  });

  test("an error that cost nothing is left out, and one of unknown spend leaves no estimate", async () => {
    const replies = [
      () => Response.json({ error: { message: "rate limited" } }, { status: 429 }),
      () => Response.json({ model: "served", choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.5 } }),
    ];
    const free = metered(() => replies.shift()!(), policy);
    await (await post(`${free.base}/chat/completions`)).text();
    await (await post(`${free.base}/chat/completions`)).text();
    expect(meterEstimate(await free.meter.finish(), policy)).toEqual({ usd: 0.5, price: "endpoint", reason: null });
    const cut = metered(() => new Response('{"error":{"message":"x"},"usage":{"cost":', { status: 500, headers: { "content-type": "application/json" } }), policy);
    await (await post(`${cut.base}/chat/completions`)).text();
    expect(meterEstimate(await cut.meter.finish(), policy)).toEqual({ usd: null, price: null, reason: "incomplete-usage" });
  });
});
