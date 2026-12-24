/** Review round 9, the provider meter: one regression test per finding.
 * In-process fake endpoints and fixture homes only; no harness is run. */
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { getAdapter } from "../src/adapters/index.js";
import { CODEX_CHATGPT_ENDPOINT, CODEX_METER_PROVIDER_ID, codexDefaultRoute } from "../src/codex-default-route.js";
import { ExperimentProviderCapture } from "../src/experiment-meter-capture.js";
import { meterEstimate } from "../src/provider-meter/estimate.js";
import { openRunMeter, type RunMeter } from "../src/provider-meter/launch.js";
import { ProviderMeter } from "../src/provider-meter/proxy.js";
import { readResponse } from "../src/provider-meter/wire.js";
import type { RunRequest } from "../src/types.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-meter-r9-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const meters: ProviderMeter[] = [];
const runMeters: RunMeter[] = [];
afterEach(async () => {
  for (const made of runMeters.splice(0)) await made.close();
  for (const made of meters.splice(0)) await made.finish(0);
  for (const server of servers.splice(0)) await server.stop(true);
});

function upstream(reply: () => Response): string {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: async (request) => { await request.text(); return reply(); } });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}
function meter(...args: ConstructorParameters<typeof ProviderMeter>): { meter: ProviderMeter; base: string } {
  const made = new ProviderMeter(...args);
  meters.push(made);
  return { meter: made, base: made.start() };
}
const chat = (base: string): Promise<Response> => fetch(`${base}/chat/completions`, { method: "POST",
  headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "asked", stream: true, messages: [{ role: "user", content: "hi" }] }) });
const body = (value: unknown): ReadableStream<Uint8Array> => new Response(JSON.stringify(value)).body!;
const ANSWER = { model: "served", choices: [{ message: { content: "OK" } }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } };
const within = <T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> =>
  Promise.race([promise, new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), ms))]);

// M1
test("codex: a selected profile that names the built-in provider is overridden in the profile, so the run stays on the meter", () => {
  let count = 0;
  const codex = (config: string) => {
    const home = join(root, `codex-${count++}`), cwd = join(root, `project-${count}`);
    mkdirSync(join(home, ".codex"), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"), config);
    const env = { PATH: "", HOME: home, CODEX_HOME: join(home, ".codex") };
    const request: RunRequest = { agent: "codex", prompt: "p", autonomy: "high", cwd };
    return { adapter: () => getAdapter("codex", env), env, request, home: join(home, ".codex") };
  };
  const profiled = codex('profile = "work"\n[profiles.work]\nmodel_provider = "openai"\n');
  expect(codexDefaultRoute(profiled.home, profiled.env)).toEqual({ route: { upstream: CODEX_CHATGPT_ENDPOINT, provider: null, profile: "work" } });
  const metered = profiled.adapter();
  const made = openRunMeter(metered, { ...profiled.request, maxBudgetUsd: 1 }, { networkRestricted: false, printOnly: true });
  expect(made).not.toBeNull();
  runMeters.push(made!);
  const argv = metered.buildRunCommand({ ...profiled.request, maxBudgetUsd: 1 });
  // The profile's key wins over the top level in Codex: both are set.
  expect(argv[argv.indexOf(`profiles.work.model_provider="${CODEX_METER_PROVIDER_ID}"`) - 1]).toBe("-c");
  expect(argv).toContain(`model_provider="${CODEX_METER_PROVIDER_ID}"`);
  // A profile without a provider key gets the same override: harmless, and it holds if the key appears.
  const bare = codex('profile = "plain"\n[profiles.plain]\nmodel = "gpt-5"\n');
  expect(codexDefaultRoute(bare.home, bare.env)).toMatchObject({ route: { provider: null, profile: "plain" } });
  // A profile name that is not a bare key cannot be addressed: no meter, and the limit is refused.
  const odd = codex('profile = "my.work"\n[profiles."my.work"]\nmodel_provider = "openai"\n');
  expect(odd.adapter().defaultRouteUpstream(odd.request)).toBeNull();
  expect(odd.adapter().defaultRouteRefusal(odd.request)).toContain("selects a profile whose name codemux cannot address");
  expect(() => odd.adapter().forMeteredCommand().validateRunRequest({ ...odd.request, maxBudgetUsd: 1 }))
    .toThrow("codex keeps --max-budget-usd through codemux's provider meter, and this run has none: ");
});

// M2
test("Gemini: the tool-use prompt is charged as input, and usage that does not add up to its total has no table price", async () => {
  const usage = async (usageMetadata: Record<string, unknown>) =>
    (await readResponse("application/json", body({ candidates: [{ finishReason: "STOP" }], modelVersion: "g", usageMetadata }))).reading.usage;
  expect(await usage({ promptTokenCount: 10, toolUsePromptTokenCount: 90, candidatesTokenCount: 1, totalTokenCount: 101 }))
    .toEqual({ input: 100, cacheRead: 0, cacheWrite: 0, output: 1, reportedCostUsd: null, priceKnown: true });
  // Tokens the total names and no read field holds.
  expect(await usage({ promptTokenCount: 10, candidatesTokenCount: 1, totalTokenCount: 101 })).toMatchObject({ input: 10, output: 1, priceKnown: false });
  expect(await usage({ promptTokenCount: 10, cachedContentTokenCount: 4, candidatesTokenCount: 1, thoughtsTokenCount: 2, totalTokenCount: 13 }))
    .toMatchObject({ input: 6, cacheRead: 4, output: 3, priceKnown: true });
  expect(await usage({ promptTokenCount: 10, toolUsePromptTokenCount: "many", candidatesTokenCount: 1 })).toBeNull();
  // Under a spend limit the 90 tool-use tokens count.
  const { meter: made, base } = meter(upstream(() => Response.json({ candidates: [{ finishReason: "STOP" }], modelVersion: "g",
    usageMetadata: { promptTokenCount: 10, toolUsePromptTokenCount: 90, candidatesTokenCount: 1, totalTokenCount: 101 } })),
    { budget: { limitUsd: 5, price: () => ({ input: 1_000_000, output: 1_000_000 }) } });
  const response = await fetch(`${base}/v1beta/models/g:generateContent`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }) });
  await response.text();
  expect((await made.finish()).spentUsd).toBeCloseTo(101, 6);
});

// M3
test("a response served on a service tier other than default or flex has no table price", async () => {
  const known = async (value: unknown) => (await readResponse("application/json", body(value))).reading.usage?.priceKnown;
  expect(await known({ ...ANSWER, service_tier: "priority" })).toBe(false);
  expect(await known({ ...ANSWER, service_tier: "default" })).toBe(true);
  expect(await known({ ...ANSWER, service_tier: "flex" })).toBe(true);
  expect(await known(ANSWER)).toBe(true);
  const responses = (first: string, last: string) => readResponse("text/event-stream", new Response(
    `data: ${JSON.stringify({ type: "response.created", response: { model: "m", service_tier: first } })}\n\n` +
    `data: ${JSON.stringify({ type: "response.completed", response: { model: "m", service_tier: last, usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } } })}\n\n`).body);
  // The first events repeat the requested `auto`; the last names the tier that served.
  expect((await responses("auto", "default")).reading.usage?.priceKnown).toBe(true);
  expect((await responses("auto", "priority")).reading.usage?.priceKnown).toBe(false);
  expect((await responses("auto", "scale")).reading.usage?.priceKnown).toBe(false);
  // An `auto` no later event resolved names no premium tier: the table price applies.
  expect((await responses("auto", "auto")).reading.usage?.priceKnown).toBe(true);
  expect(await known({ ...ANSWER, service_tier: "auto" })).toBe(true);
  // The final statement decides.
  expect((await responses("priority", "default")).reading.usage?.priceKnown).toBe(true);
  // Under a spend limit such a response ends the limit's guarantee.
  const { meter: made, base } = meter(upstream(() => Response.json({ ...ANSWER, service_tier: "priority" })),
    { budget: { limitUsd: 5, price: () => ({ input: 1, output: 1 }) } });
  await (await chat(base)).text();
  const summary = await made.finish();
  expect(summary.stop).toBe("budget-unpriced");
  expect(summary.records[0]!.costUsd).toBeNull();
});

// The stream Codex 0.172.0 received from the ChatGPT backend on its own
// login (seen live on 2026-12-11; ids and text replaced): no content type,
// `auto` on the first two events, `default` on the last.
test("the ChatGPT backend's Responses stream, auto then default, is priced and charged under a spend limit", async () => {
  const response = (status: string, tier: string, usage: unknown) => ({ id: "resp_fixture", object: "response", status, model: "gpt-6-luna",
    service_tier: tier, tool_usage: {}, usage });
  const events: Array<Record<string, unknown>> = [
    { type: "response.created", response: response("in_progress", "auto", null) },
    { type: "response.in_progress", response: response("in_progress", "auto", null) },
    { type: "response.output_item.added", output_index: 0, item: { type: "message", role: "assistant", content: [] } },
    { type: "response.content_part.added", output_index: 0, part: { type: "output_text", text: "" } },
    { type: "response.output_text.delta", output_index: 0, delta: "OK" },
    { type: "response.output_text.done", output_index: 0, text: "OK" },
    { type: "response.content_part.done", output_index: 0, part: { type: "output_text", text: "OK" } },
    { type: "response.output_item.done", output_index: 0, item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] } },
    { type: "response.metadata", metadata: {} },
    { type: "response.completed", response: response("completed", "default",
      { input_tokens: 14864, input_tokens_details: { cached_tokens: 11392 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 14869 }) },
  ];
  const stream = events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  const read = await readResponse(null, new Response(stream).body);
  expect(read.complete).toBe(true);
  expect(read.reading.servedModel).toBe("gpt-6-luna");
  expect(read.reading.usage).toEqual({ input: 3472, cacheRead: 11392, cacheWrite: 0, output: 5, reportedCostUsd: null, priceKnown: true });
  const { meter: made, base } = meter("https://provider.invalid/backend-api/codex",
    { budget: { limitUsd: 1, price: () => ({ input: 0.1, output: 0.5, cachedInput: 0.01 }) } }, async () => new Response(stream));
  const answer = await fetch(`${base}/responses`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6-luna", stream: true, input: [{ role: "user", content: [{ type: "input_text", text: "Reply with OK" }] }] }) });
  await answer.text();
  const summary = await made.finish();
  expect(summary.stop).toBeNull();
  expect(summary.pricedRequests).toBe(1);
  expect(summary.spentUsd).toBeCloseTo((3472 * 0.1 + 11392 * 0.01 + 5 * 0.5) / 1e6, 12);
});

// M4
test("past the record bound the totals still cover the whole run, and the summary says records are missing", async () => {
  let n = 0;
  const price = () => ({ input: 1_000_000, output: 1_000_000 });
  const { meter: made, base } = meter("https://provider.invalid/v1", { price, maxContextTokens: 1000 },
    async () => Response.json({ ...ANSWER, model: n++ === 0 ? "first" : "second" }), 1);
  for (let index = 0; index < 3; index++) await (await chat(base)).text();
  const big = await fetch(`${base}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "asked", messages: [{ role: "user", content: "x".repeat(40_000) }] }) });
  expect(big.status).toBe(400);
  const summary = await made.finish();
  expect(summary.records.length).toBe(1);
  expect(summary.droppedRecords).toBe(3);
  expect(summary.modelRequests).toBe(4);
  expect(summary.pricedRequests).toBe(3);
  expect(summary.spentUsd).toBeCloseTo(33, 6);
  // The dropped responses named another model: the run has no single served model.
  expect(summary.servedModel).toBeNull();
  expect(summary.contextRefusals).toBe(1);
  // One kept record is not the run: no estimate is made from it.
  expect(meterEstimate(summary, { price })).toEqual({ usd: null, price: null, reason: "incomplete-usage" });
  // A run inside the bound reports no missing records.
  const whole = meter("https://provider.invalid/v1", { price }, async () => Response.json(ANSWER));
  await (await chat(whole.base)).text();
  const kept = await whole.meter.finish();
  expect(kept.droppedRecords).toBeUndefined();
  expect(meterEstimate(kept, { price })).toMatchObject({ usd: 11 });
});

// M5
test("a response the endpoint encoded although asked not to keeps its label, is not priced, and fails closed under a limit", async () => {
  const packed = gzipSync(Buffer.from(JSON.stringify(ANSWER)));
  const encoded = () => new Response(packed, { headers: { "content-type": "application/json", "content-encoding": "gzip" } });
  const price = () => ({ input: 1, output: 1 });
  // Without a limit: the bytes and their label pass through, and the estimate says usage is incomplete.
  const open = meter(upstream(encoded), { price });
  const passed = await fetch(`${open.base}/chat/completions`, { method: "POST", decompress: false, headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "asked", messages: [] }) } as RequestInit);
  expect(passed.status).toBe(200);
  expect(passed.headers.get("content-encoding")).toBe("gzip");
  expect(Buffer.from(await passed.arrayBuffer()).equals(packed)).toBe(true);
  const summary = await open.meter.finish();
  expect(summary.records[0]).toMatchObject({ complete: false, usage: null, costUsd: null });
  expect(meterEstimate(summary, { price })).toEqual({ usd: null, price: null, reason: "incomplete-usage" });
  // The harness's own client decodes it by the label.
  const again = meter(upstream(encoded), { price });
  expect(await (await chat(again.base)).json()).toEqual(ANSWER);
  // Under a spend limit: a clear error, and the limit's guarantee ends.
  const limited = meter(upstream(encoded), { budget: { limitUsd: 5, price } });
  const refused = await chat(limited.base);
  expect(refused.status).toBe(502);
  expect(((await refused.json()) as { error: { message: string } }).error.message).toContain('answered with Content-Encoding "gzip"');
  expect((await limited.meter.finish()).stop).toBe("budget-unpriced");
  // The same through an injected sender, whose body the runtime did not decode either.
  const injected = meter("https://provider.invalid/v1", { budget: { limitUsd: 5, price } }, async () => encoded());
  expect((await chat(injected.base)).status).toBe(502);
  // A request that is no model request passes through with its label.
  const other = meter(upstream(encoded), { price });
  expect(await (await fetch(`${other.base}/models`)).json()).toEqual(ANSWER);
});

// M6
test("experiment capture: a stream that sends [DONE] and stays open settles, and one that never ends is given up after the bound", async () => {
  const chunk = `data: ${JSON.stringify({ id: "r", model: "m", choices: [{ delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }] })}\n\n`;
  const held = (text: string) => () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(text)); /* never closed */ },
  }), { headers: { "content-type": "text/event-stream" } });
  const ask = async (local: string) => {
    const response = await fetch(`${local}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }) });
    // The client has its answer at the first chunk and does not wait for the end.
    const reader = response.body!.getReader();
    await reader.read();
    return reader;
  };
  // The sentinel ends the reading although the connection stays open.
  const done = new ExperimentProviderCapture("droid", {}, upstream(held(`${chunk}data: [DONE]\n\n`)), undefined, 60_000);
  try {
    const reader = await ask(done.start());
    const exchanges = await within(done.exchanges(), 3_000);
    expect(exchanges).not.toBe("timeout");
    expect((exchanges as Awaited<ReturnType<typeof done.exchanges>>)[0]!.response?.choices[0].message).toEqual({ role: "assistant", content: "OK" });
    await reader.cancel().catch(() => undefined);
  } finally { await within(done.close(), 8_000); }
  // No sentinel and no end: the wait is bounded, and the response is kept as unsettled.
  const open = new ExperimentProviderCapture("droid", {}, upstream(held(chunk)), undefined, 200);
  try {
    const reader = await ask(open.start());
    const exchanges = await within(open.exchanges(), 3_000);
    expect(exchanges).not.toBe("timeout");
    expect((exchanges as Awaited<ReturnType<typeof open.exchanges>>)[0]).toMatchObject({ status: 200, response: null,
      unsettled: { contentType: "text/event-stream", bytes: null, head: null } });
    await reader.cancel().catch(() => undefined);
  } finally { await within(open.close(), 8_000); }
}, 30_000);
