/** Review 24, findings 4 and 10: a streamed response is read from the
 * upstream only as fast as the client takes it, in the provider meter
 * (src/provider-meter/tap.ts) and in `codemux complete` (the sink in
 * src/complete/server.ts); and an upload is refused with 413 at the byte
 * that crosses the limit, not at its end. The handlers are called
 * directly with in-memory streams; no network and no provider. */
import { afterEach, expect, test } from "bun:test";
import { CompleteServer, MAX_REQUEST_BYTES, STREAM_QUEUE_BYTES } from "../src/complete/server.js";
import { ProviderMeter } from "../src/provider-meter/proxy.js";
import { tapped } from "../src/provider-meter/tap.js";
import { governorFor, ledgerScratch } from "./helpers/complete-fakes.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const CHUNKS = 64;
const CHUNK_BYTES = 64 * 1024;
const settle = (ms = 150): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** An SSE body of CHUNKS events of about CHUNK_BYTES each, then usage and [DONE]. Counts what was pulled. */
function longStream(): { body: ReadableStream<Uint8Array>; pulled: () => number } {
  let pulled = 0;
  const encoder = new TextEncoder();
  const filler = "x".repeat(CHUNK_BYTES);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1;
      if (pulled <= CHUNKS) controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, delta: { content: filler }, finish_reason: null }] })}\n\n`));
      else if (pulled === CHUNKS + 1) controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 } })}\n\ndata: [DONE]\n\n`));
      else controller.close();
    },
  }, { highWaterMark: 0 });
  return { body, pulled: () => pulled };
}

const chat = JSON.stringify({ model: "gpt-4o", max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] });

test("the tap reads the endpoint only when the caller reads, and the copy sees every byte", async () => {
  const source = longStream();
  const [forwarded, copy] = tapped(source.body);
  const copied = new Response(copy).arrayBuffer();
  await settle();
  // Nothing was read by the caller: at most the one chunk the stream prefetches.
  expect(source.pulled()).toBeLessThanOrEqual(2);
  const reader = forwarded.getReader();
  await reader.read();
  await settle();
  expect(source.pulled()).toBeLessThanOrEqual(3);
  let bytes = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; bytes += value.byteLength; }
  expect(bytes).toBeGreaterThan((CHUNKS - 1) * CHUNK_BYTES);
  expect((await copied).byteLength).toBeGreaterThan(CHUNKS * CHUNK_BYTES);
});

test("a caller that cancels leaves the copy complete, so the usage at the end is still read", async () => {
  const source = longStream();
  const [forwarded, copy] = tapped(source.body);
  const copied = new Response(copy).text();
  const reader = forwarded.getReader();
  await reader.read();
  await reader.cancel();
  expect(await copied).toContain('"total_tokens":12');
});

test("the provider meter does not read a streamed response ahead of a caller that is not reading", async () => {
  const source = longStream();
  const meter = new ProviderMeter("https://provider.invalid/v1", {}, async () => new Response(source.body, { headers: { "content-type": "text/event-stream" } }));
  cleanups.push(() => meter.finish(50));
  const base = meter.start();
  const handle = (meter as unknown as { handle(request: Request): Promise<Response> }).handle.bind(meter);
  const response = await handle(new Request(`${base}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: chat }));
  await settle();
  // Before the fix all 64 chunks (4 MiB) were pulled and queued here.
  expect(source.pulled()).toBeLessThanOrEqual(4);
  const text = await response.text();
  expect(text).toContain("data: [DONE]");
  expect(source.pulled()).toBeGreaterThan(CHUNKS);
});

function completeServer(fetchImpl: typeof fetch, timeoutMs = 5000): CompleteServer {
  const scratch = ledgerScratch();
  const upstream = { provider: "openai" as const, wire: "openai" as const, baseUrl: "https://provider.invalid/v1", host: "provider.invalid", keyEnv: "TEST_KEY", apiKey: "sk-test-not-a-real-key" };
  const server = new CompleteServer({ upstream, governor: governorFor(scratch.environment, { host: upstream.host, maxRequests: 100 }), timeoutMs, port: 0, fetchImpl });
  cleanups.push(() => { server.stop("signal"); scratch.cleanup(); });
  return server;
}
const handleOf = (server: CompleteServer) => (server as unknown as { handle(request: Request): Promise<Response> }).handle.bind(server);

test("codemux complete does not read a streamed answer ahead of a client that is not reading", async () => {
  const source = longStream();
  const server = completeServer((async () => new Response(source.body, { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch);
  const response = await handleOf(server)(new Request("http://127.0.0.1/v1/chat/completions", { method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" }, body: chat }));
  await settle();
  // The queue holds STREAM_QUEUE_BYTES; a few chunks pass before the writer waits. Before the fix: all 64.
  expect(source.pulled() * CHUNK_BYTES).toBeLessThanOrEqual(STREAM_QUEUE_BYTES + 4 * CHUNK_BYTES);
  const text = await response.text();
  expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
  expect(source.pulled()).toBeGreaterThan(CHUNKS);
});

test("a client that goes away releases a writer that was waiting for it", async () => {
  const source = longStream();
  const server = completeServer((async () => new Response(source.body, { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch);
  const response = await handleOf(server)(new Request("http://127.0.0.1/v1/chat/completions", { method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" }, body: chat }));
  await settle();
  await response.body!.cancel();
  // The request ends: stop("cap") resolves `done` only when nothing is in flight.
  server.stop("cap");
  const summary = await Promise.race([server.done, settle(3000).then(() => null)]);
  expect(summary).not.toBeNull();
});

test("an upload is refused with 413 at the byte that crosses the limit, also when the client then stalls", async () => {
  for (const ends of [false, true]) {
    const server = completeServer((async () => { throw new Error("must not be called"); }) as unknown as typeof fetch, 2000);
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(MAX_REQUEST_BYTES + 1)); if (ends) controller.close(); },
      cancel() { cancelled = true; },
    });
    const at = Date.now();
    const response = await handleOf(server)(new Request("http://127.0.0.1/v1/chat/completions", { method: "POST", headers: { authorization: `Bearer ${server.token}` }, body, duplex: "half" } as RequestInit));
    expect([ends, response.status]).toEqual([ends, 413]);
    // Well before the 2 s body timeout, which used to answer 400.
    expect(Date.now() - at).toBeLessThan(1500);
    expect(((await response.json()) as { error: { message: string } }).error.message).toContain(String(MAX_REQUEST_BYTES));
    if (!ends) { await settle(20); expect(cancelled).toBe(true); }
  }
});
