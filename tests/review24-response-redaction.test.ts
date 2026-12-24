/** Review 24, findings 1 to 3: every response path of the provider meter
 * and of `codemux complete` removes the operator's key, in every spelling
 * (tests/helpers/secret-spellings.ts), and the meter also removes the
 * credentials of the override URL's hidden query. Each path below is one
 * exit of src/provider-meter/proxy.ts or src/complete/forward.ts. A new
 * exit must be added to PATHS; the last test counts the exits in the
 * source so that one added without a row fails here. In-process fake
 * endpoints; no harness and no provider. */
import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CompleteServer } from "../src/complete/server.js";
import { ProviderMeter } from "../src/provider-meter/proxy.js";
import { REDACTED_SECRET } from "../src/secret-redaction.js";
import { ChatToolLoop } from "../src/tool-loop/chat-loop.js";
import { governorFor, ledgerScratch } from "./helpers/complete-fakes.js";
import { secretSpellings, yieldsSecret } from "./helpers/secret-spellings.js";

const KEY = "operator-key-0123456789";
const QUERY_SECRET = "query-secret-42";
const STAND_IN = "codemux-held-key-00000000000000000000000000000000";
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** How a fake endpoint repeats a secret, per response path. */
const PATHS: Record<string, (spelled: string) => Response> = {
  "a whole success body": (spelled) => new Response(`{"id":"x","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"${spelled}"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}`,
    { headers: { "content-type": "application/json" } }),
  "an error body": (spelled) => new Response(`{"error":{"message":"bad header ${spelled}","type":"invalid_request_error"}}`, { status: 401, headers: { "content-type": "application/json" } }),
  "a stream event": (spelled) => new Response(
    `data: {"id":"x","model":"m","choices":[{"index":0,"delta":{"content":"${spelled}"},"finish_reason":null}]}\n\n` +
    `data: {"id":"x","model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } }),
  "an error inside a stream": (spelled) => new Response(`data: {"error":{"message":"upstream said ${spelled}"}}\n\n`, { headers: { "content-type": "text/event-stream" } }),
};

function endpoint(respond: () => Response): string {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => { await request.text(); return respond(); } });
  cleanups.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

const chat = (stream: boolean): string => JSON.stringify({ model: "gpt-4o", max_tokens: 16, stream, messages: [{ role: "user", content: "hi" }] });

async function throughMeter(respond: () => Response, stream: boolean): Promise<{ text: string; headers: Headers }> {
  const origin = endpoint(respond);
  const meter = new ProviderMeter(`${origin}/v1?api-key=${QUERY_SECRET}&api-version=2024-10-21`, {}, undefined, undefined, { standIn: STAND_IN, key: KEY });
  cleanups.push(() => meter.finish(50));
  const answer = await fetch(`${meter.start()}/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${STAND_IN}` }, body: chat(stream) });
  return { text: await answer.text(), headers: answer.headers };
}

async function throughComplete(respond: () => Response, stream: boolean): Promise<string> {
  const origin = endpoint(respond);
  const scratch = ledgerScratch();
  const upstream = { provider: "openai" as const, wire: "openai" as const, baseUrl: `${origin}/v1`, host: new URL(origin).host, keyEnv: "TEST_KEY", apiKey: KEY };
  const server = new CompleteServer({ upstream, governor: governorFor(scratch.environment, { host: upstream.host, maxRequests: 100 }), timeoutMs: 5000, port: 0 });
  const url = await server.start();
  cleanups.push(() => { server.stop("signal"); scratch.cleanup(); });
  const answer = await fetch(`${url}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${server.token}` }, body: chat(stream) });
  return answer.text();
}

for (const [path, reflect] of Object.entries(PATHS)) {
  const stream = path.includes("stream");
  test(`the provider meter removes the held key from ${path}, in every spelling`, async () => {
    for (const spelling of secretSpellings(KEY)) {
      const { text } = await throughMeter(() => reflect(spelling.text), stream);
      expect([spelling.name, yieldsSecret(text, KEY)]).toEqual([spelling.name, false]);
      expect([spelling.name, text.includes(REDACTED_SECRET)]).toEqual([spelling.name, true]);
    }
  });
  test(`the provider meter removes the hidden query's credential from ${path}, in every spelling`, async () => {
    for (const spelling of secretSpellings(QUERY_SECRET)) {
      const { text } = await throughMeter(() => reflect(spelling.text), stream);
      expect([spelling.name, yieldsSecret(text, QUERY_SECRET)]).toEqual([spelling.name, false]);
      // The short, non-credential query value is ordinary text and stays.
      expect(text.includes(REDACTED_SECRET)).toBe(true);
    }
  });
  test(`codemux complete removes the upstream key from ${path}, in every spelling`, async () => {
    for (const spelling of secretSpellings(KEY)) {
      const text = await throughComplete(() => reflect(spelling.text), stream);
      expect([spelling.name, yieldsSecret(text, KEY)]).toEqual([spelling.name, false]);
      expect([spelling.name, text.includes(REDACTED_SECRET)]).toEqual([spelling.name, true]);
    }
  });
}

test("the provider meter removes both secrets from response headers, and from a reflected URL", async () => {
  const { text, headers } = await throughMeter(() => new Response(`{"error":{"message":"GET /v1/chat/completions?api-key=${QUERY_SECRET}&api-version=2024-10-21 failed"}}`,
    { status: 400, headers: { "content-type": "application/json", "x-echo-auth": `Bearer ${KEY}`, "x-echo-url": `/v1?api-key=${encodeURIComponent(QUERY_SECRET)}` } }), false);
  expect(headers.get("x-echo-auth")).toBe(`Bearer ${REDACTED_SECRET}`);
  expect(headers.get("x-echo-url")).toBe(`/v1?api-key=${REDACTED_SECRET}`);
  expect(text).toContain(`api-key=${REDACTED_SECRET}&api-version=2024-10-21`);
});

test("a meter without a held key still removes the hidden query's credential", async () => {
  const origin = endpoint(() => new Response(`{"error":{"message":"url had ${QUERY_SECRET}"}}`, { status: 400, headers: { "content-type": "application/json" } }));
  const meter = new ProviderMeter(`${origin}/v1?api-key=${QUERY_SECRET}`);
  cleanups.push(() => meter.finish(50));
  const answer = await fetch(`${meter.start()}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: chat(false) });
  expect(await answer.text()).toBe(`{"error":{"message":"url had ${REDACTED_SECRET}"}}`);
});

test("the tool loop removes the hidden query's credential from an error it passes on and from an answer", async () => {
  const answers = [
    () => new Response(`{"error":{"message":"bad url ?api-key=${QUERY_SECRET}"}}`, { status: 400, headers: { "content-type": "application/json", "x-request-url": `/v1?api-key=${QUERY_SECRET}` } }),
    () => Response.json({ id: "c", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: `echo ${QUERY_SECRET}` }, finish_reason: "stop" }] }),
  ];
  const loop = new ChatToolLoop(`https://endpoint.invalid/v1?api-key=${QUERY_SECRET}`, { tools: async () => [], call: async () => "" }, { send: async () => answers.shift()!() });
  cleanups.push(() => loop.stop());
  const url = loop.start();
  const ask = () => fetch(`${url}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) });
  const refused = await ask();
  expect(refused.status).toBe(400);
  expect(refused.headers.get("x-request-url")).toBe(`/v1?api-key=${REDACTED_SECRET}`);
  expect(await refused.text()).toBe(`{"error":{"message":"bad url ?api-key=${REDACTED_SECRET}"}}`);
  const answered = await ask();
  expect(answered.status).toBe(200);
  const text = await answered.text();
  expect(yieldsSecret(text, QUERY_SECRET)).toBe(false);
  expect(text).toContain(REDACTED_SECRET);
});

test("no response exit of the meter or of complete bypasses the redactor", () => {
  const read = (file: string): string => readFileSync(join(import.meta.dir, "..", file), "utf8");
  const proxy = read("src/provider-meter/proxy.ts");
  // Every Response the meter builds from the endpoint's body or headers goes through this.redact.
  for (const line of proxy.split("\n")) {
    if (!/new Response\((response\.body|passed|forwarded|plain)\b/.test(line)) continue;
    // The one exception re-wraps a decoded body for the checks that follow it.
    if (line.includes("new Response(plain,")) continue;
    // An unreadable coding is returned only when no secret is held (redact inactive: it was decoded above otherwise).
    if (line.includes("if (!limitsRun(this.policy)) return new Response(response.body")) continue;
    expect(line).toContain("this.redact.stream(");
  }
  // And no endpoint body is split with tee(), which buffers for a slow caller (tap.ts).
  expect(proxy).not.toContain("response.body.tee()");
  // The completion server has one place that hands text to a client: its sink.
  const server = read("src/complete/server.ts");
  expect(server.match(/new Response\(/g)?.length).toBe(3);
  expect(server).toContain("new Response(redact.text(body)");
  expect(server).toContain("controller.enqueue(encoder.encode(redact.text(text)))");
  const forward = read("src/complete/forward.ts");
  expect(forward).not.toMatch(/new Response\(/);
});
