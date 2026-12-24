/** The provider meter and requests on endpoints it does not read (review
 * round 8): under a spend limit or a token cap they are refused, never
 * forwarded uncapped and uncounted; the legacy completions endpoint is
 * read like a chat completion. An in-process fake endpoint; no harness. */
import { afterEach, expect, test } from "bun:test";
import { meterEstimate } from "../src/provider-meter/estimate.js";
import { countsOnly, limitsRun, requestWire, type MeterPolicy } from "../src/provider-meter/policy.js";
import { ProviderMeter } from "../src/provider-meter/proxy.js";

const servers: Array<ReturnType<typeof Bun.serve>> = [];
const meters: ProviderMeter[] = [];
afterEach(async () => {
  for (const made of meters.splice(0)) await made.finish();
  for (const server of servers.splice(0)) await server.stop(true);
});

function upstream(): { url: string; paths: string[] } {
  const paths: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
    paths.push(new URL(request.url).pathname);
    await request.text();
    return Response.json({ object: "text_completion", model: "served-model", choices: [{ text: "OK" }],
      usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 } });
  } });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}/v1`, paths };
}

function meter(url: string, policy: MeterPolicy): { made: ProviderMeter; base: string } {
  const made = new ProviderMeter(url, policy);
  meters.push(made);
  return { made, base: made.start() };
}

const post = (base: string, path: string, body: unknown): Promise<Response> =>
  fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
const price = () => ({ input: 100, output: 100 });

test("the legacy completions endpoint is a model request on the chat wire; count-only calls are not model requests", () => {
  expect(requestWire("/v1/completions", { model: "m", prompt: "hi" })).toBe("openai-chat");
  expect(requestWire("/v1/completions", { model: "m" })).toBeNull();
  expect(requestWire("/v1/embeddings", { model: "m", input: "hi" })).toBeNull();
  expect(requestWire("/v1/messages/count_tokens", { model: "m", messages: [] })).toBeNull();
  expect(countsOnly("/v1/messages/count_tokens")).toBe(true);
  expect(countsOnly("/v1beta/models/g:countTokens")).toBe(true);
  expect(countsOnly("/v1/embeddings")).toBe(false);
  expect(limitsRun({})).toBe(false);
  expect(limitsRun({ price })).toBe(false);
  for (const policy of [{ budget: { limitUsd: 1, price } }, { maxOutputTokens: 5 }, { maxContextTokens: 5 }]) expect(limitsRun(policy)).toBe(true);
});

test("under a spend limit a completions request is capped and charged, and an unrecognized POST is refused before it is sent", async () => {
  const fake = upstream();
  const { made, base } = meter(fake.url, { budget: { limitUsd: 5, price } });
  const completion = await post(base, "/completions", { model: "asked", prompt: "hi" });
  expect(completion.status).toBe(200);
  await completion.text();
  // Embeddings, a vendor path, and a body that is not JSON: none reaches the endpoint.
  for (const [path, body] of [["/embeddings", { model: "e", input: "hi" }], ["/vendor/generate", { text: "hi" }], ["/audio/speech", "not json"]] as const) {
    const refused = await post(base, path, body);
    expect(refused.status).toBe(400);
    const error = (await refused.json() as { error: { code: string; message: string } }).error;
    expect(error.code).toBe("codemux_unrecognized_request");
    expect(error.message).toContain(`POST /v1${path} is not a model request the meter can read`);
  }
  // A count-only call and a GET are still forwarded.
  expect((await post(base, "/messages/count_tokens", { model: "m", messages: [] })).status).toBe(200);
  expect((await fetch(`${base}/models`)).status).toBe(200);
  expect(fake.paths).toEqual(["/v1/completions", "/v1/messages/count_tokens", "/v1/models"]);
  const summary = await made.finish();
  expect(summary.spentUsd).toBeCloseTo(0.11, 10);
  expect(summary.stop).toBeNull();
  expect(summary.records.filter((record) => record.refused === "unrecognized").map((record) => record.path))
    .toEqual(["/v1/embeddings", "/v1/vendor/generate", "/v1/audio/speech"]);
});

test("a token cap alone refuses an unrecognized POST too: it would pass the cap unread", async () => {
  const fake = upstream();
  for (const policy of [{ maxOutputTokens: 50 }, { maxContextTokens: 5000 }]) {
    const { base } = meter(fake.url, policy);
    expect((await post(base, "/embeddings", { model: "e", input: "hi" })).status).toBe(400);
  }
  expect(fake.paths).toEqual([]);
});

test("without a limit or cap an unrecognized POST is refused too, so the run's cost estimate misses nothing (review 20)", async () => {
  const fake = upstream();
  const policy: MeterPolicy = { price, priceStated: true };
  const { made, base } = meter(fake.url, policy);
  await (await post(base, "/completions", { model: "asked", prompt: "hi" })).text();
  const priced = meterEstimate(made.summary(), policy);
  expect(priced).toEqual({ usd: expect.closeTo(0.11, 10), price: "stated", reason: null });
  const refused = await post(base, "/embeddings", { model: "e", input: "hi" });
  expect(refused.status).toBe(400);
  expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("codemux_unrecognized_request");
  expect(fake.paths).toEqual(["/v1/completions"]);
  const summary = await made.finish();
  expect(summary.records.at(-1)).toMatchObject({ path: "/v1/embeddings", wire: null, status: 400, refused: "unrecognized" });
  // The embeddings call was never sent, so the total is whole.
  expect(meterEstimate(summary, policy)).toEqual(priced);
});
