/** What the own-configuration route needed from the provider meter so
 * that no provider is refused for the meter's sake: Ollama's own API and
 * Cohere's chat API as readable formats, cache-management calls forwarded
 * under a spend limit, and one meter in front of several endpoints with
 * one spend counter. The response shapes are the providers' documented
 * ones. No harness and no model is started. */
import { afterEach, describe, expect, test } from "bun:test";
import { postRefusal } from "../src/provider-meter/admission.js";
import { applyOutputCap, refusalBody, requestWire } from "../src/provider-meter/policy.js";
import { ProviderMeter } from "../src/provider-meter/proxy.js";
import { CACHE_CONTROL_PATHS, ROUTED_BASE, routeRequests } from "../src/provider-meter/routes.js";
import { statedOutputLimit } from "../src/provider-meter/spend-admission.js";
import { readLines, readOtherWire } from "../src/provider-meter/wire-other.js";

const servers: Array<ReturnType<typeof Bun.serve>> = [];
const meters: ProviderMeter[] = [];
afterEach(async () => {
  for (const meter of meters.splice(0)) await meter.finish();
  for (const server of servers.splice(0)) await server.stop(true);
});
function endpoint(reply: (path: string, body: Record<string, unknown> | null) => Response): { url: string; seen: string[] } {
  const seen: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
    const url = new URL(request.url);
    const text = await request.text();
    seen.push(`${request.method} ${url.pathname}`);
    return reply(url.pathname, text === "" ? null : JSON.parse(text) as Record<string, unknown>);
  } });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}`, seen };
}
const price = () => ({ input: 1, output: 2 });
const budget = (limitUsd: number) => ({ budget: { limitUsd, price }, note: () => {} });
function meter(upstream: string, policy: ConstructorParameters<typeof ProviderMeter>[1]): { made: ProviderMeter; base: string } {
  const made = new ProviderMeter(upstream, policy);
  meters.push(made);
  return { made, base: made.start() };
}
const post = (url: string, body: unknown): Promise<Response> =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const ndjson = (...values: unknown[]): Response =>
  new Response(values.map((value) => `${JSON.stringify(value)}\n`).join(""), { headers: { "content-type": "application/x-ndjson" } });
const sse = (...values: Array<Record<string, unknown>>): Response =>
  new Response(values.map((value) => `event: ${String(value.type)}\ndata: ${JSON.stringify(value)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });

const OLLAMA_DONE = { model: "llama3.2", created_at: "2026-12-24T00:00:00Z", message: { role: "assistant", content: "" }, done_reason: "stop", done: true,
  total_duration: 1, load_duration: 1, prompt_eval_count: 1000, prompt_eval_duration: 1, eval_count: 100, eval_duration: 1 };
const OLLAMA_PART = { model: "llama3.2", created_at: "2026-12-24T00:00:00Z", message: { role: "assistant", content: "OK" }, done: false };
const COHERE_USAGE = { billed_units: { input_tokens: 1000, output_tokens: 100 }, tokens: { input_tokens: 1200, output_tokens: 100 } };
const COHERE_V2 = { id: "c1", finish_reason: "COMPLETE", message: { role: "assistant", content: [{ type: "text", text: "OK" }] }, usage: COHERE_USAGE };
const chat = { model: "m", messages: [{ role: "user", content: "hi" }] };

describe("Ollama's own API and Cohere's chat API", () => {
  test("requests are recognized by path and body, with their own output field and error shape", () => {
    expect(requestWire("/api/chat", chat)).toBe("ollama");
    expect(requestWire("/api/generate", { model: "m", prompt: "hi" })).toBe("ollama");
    expect(requestWire("/v2/chat", chat)).toBe("cohere");
    expect(requestWire("/v1/chat", { model: "m", message: "hi" })).toBe("cohere");
    // The OpenAI-compatible paths of the same servers stay chat completions.
    expect(requestWire("/v1/chat/completions", chat)).toBe("openai-chat");
    expect(requestWire("/api/tags", {})).toBeNull();
    expect(postRefusal("/api/chat", "ollama")).toBeNull();
    expect(postRefusal("/v2/chat", "cohere")).toBeNull();
    expect(postRefusal("/api/embed", "ollama")?.code).toBe("codemux_unrecognized_request");
    const ollama: Record<string, unknown> = { ...chat, options: { num_predict: 4096 } };
    expect(applyOutputCap("ollama", ollama, 512)).toBe(true);
    expect(ollama.options).toEqual({ num_predict: 512 });
    expect(statedOutputLimit("ollama", ollama)).toBe(512);
    const cohere: Record<string, unknown> = { ...chat };
    expect(applyOutputCap("cohere", cohere, 512)).toBe(true);
    expect(statedOutputLimit("cohere", cohere)).toBe(512);
    expect(JSON.parse(refusalBody("ollama", "c", "stop"))).toEqual({ error: "stop" });
    expect(JSON.parse(refusalBody("cohere", "c", "stop"))).toEqual({ message: "stop" });
  });

  test("the usage statements of both are read, and no other wire's value is taken for one", () => {
    expect(readOtherWire(OLLAMA_DONE)).toEqual({ ended: true, usage: { input: 1000, output: 100 } });
    expect(readOtherWire(OLLAMA_PART)).toEqual({ ended: false, usage: null });
    // A prompt served from Ollama's cache has no prompt_eval_count.
    expect(readOtherWire({ model: "m", response: "", done: true, eval_count: 7 })).toEqual({ ended: true, usage: { input: 0, output: 7 } });
    expect(readOtherWire({ ...OLLAMA_DONE, eval_count: "many" })).toEqual({ ended: true, usage: "invalid" });
    expect(readOtherWire(COHERE_V2)).toEqual({ ended: true, usage: { input: 1000, output: 100 } });
    expect(readOtherWire({ type: "message-end", delta: { finish_reason: "COMPLETE", usage: COHERE_USAGE } })).toEqual({ ended: true, usage: { input: 1000, output: 100 } });
    expect(readOtherWire({ text: "OK", meta: { api_version: { version: "1" }, billed_units: { input_tokens: 5, output_tokens: 2 } } })).toEqual({ ended: true, usage: { input: 5, output: 2 } });
    expect(readOtherWire({ event_type: "stream-end", finish_reason: "COMPLETE", response: { text: "OK", meta: { billed_units: { input_tokens: 5, output_tokens: 2 } } } })!.usage).toEqual({ input: 5, output: 2 });
    expect(readOtherWire({ type: "content-delta", index: 0, delta: { message: { content: { text: "O" } } } })).toBeNull();
    // Billed units of another kind are not token usage.
    expect(readOtherWire({ meta: { billed_units: { search_units: 1 } } })).toBeNull();
    for (const other of [{ id: "x", model: "gpt", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }, { type: "message_delta", usage: { output_tokens: 3 } },
      { candidates: [], usageMetadata: { promptTokenCount: 1 } }, { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } }]) {
      expect(readOtherWire(other)).toBeNull();
    }
    expect(readLines(`${JSON.stringify(OLLAMA_PART)}\n${JSON.stringify(OLLAMA_DONE)}\n`)).toHaveLength(2);
    expect(readLines("{\"a\":1}\nnot json\n")).toBeNull();
  });

  test("an Ollama response, whole and streamed, is priced and counted under a limit", async () => {
    const fake = endpoint((_path, body) => body?.stream === false ? Response.json(OLLAMA_DONE) : ndjson(OLLAMA_PART, OLLAMA_DONE));
    const { made, base } = meter(fake.url, budget(5));
    expect((await post(`${base}/api/chat`, { ...chat, stream: false })).status).toBe(200);
    await (await post(`${base}/api/chat`, chat)).text();
    await (await post(`${base}/api/generate`, { model: "m", prompt: "hi" })).text();
    const summary = await made.finish();
    expect(summary.servedModel).toBe("llama3.2");
    expect(summary.pricedRequests).toBe(3);
    expect(summary.spentUsd).toBeCloseTo(3 * (1000 * 1 + 100 * 2) / 1e6, 9);
    expect(summary.stop).toBeNull();
  });

  test("a streamed Ollama response cut before its last line leaves the spend unknown", async () => {
    const fake = endpoint(() => ndjson(OLLAMA_PART, OLLAMA_PART));
    const { made, base } = meter(fake.url, budget(5));
    await (await post(`${base}/api/chat`, chat)).text();
    expect((await made.finish()).stop).toBe("budget-unpriced");
  });

  test("a Cohere response, whole and streamed, is priced as the requested model, and the limit stops the run", async () => {
    const fake = endpoint((_path, body) => body?.stream === true
      ? sse({ type: "message-start", id: "c1" }, { type: "content-delta", index: 0, delta: { message: { content: { text: "OK" } } } },
        { type: "message-end", id: "c1", delta: { finish_reason: "COMPLETE", usage: COHERE_USAGE } })
      : Response.json(COHERE_V2));
    // litellm posts to the base URL itself: the endpoint's base URL is the request URL.
    const { made, base } = meter(`${fake.url}/v2/chat`, budget(0.002));
    expect(base).toEndWith("/v2/chat");
    expect((await post(base, chat)).status).toBe(200);
    await (await post(base, { ...chat, stream: true })).text();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const stopped = await post(base, chat);
    expect(stopped.status).toBe(400);
    expect(((await stopped.json()) as { message: string }).message).toContain("spend limit");
    const summary = await made.finish();
    expect(summary.records.filter((record) => record.costUsd !== null).map((record) => record.requestedModel)).toEqual(["m", "m"]);
    expect(summary.spentUsd).toBeCloseTo(2 * 0.0012, 9);
    expect(summary.stop).toBe("budget-limit");
    expect(fake.seen).toEqual(["POST /v2/chat", "POST /v2/chat"]);
  });
});

describe("cache-management calls under a spend limit", () => {
  const GENERATED = { candidates: [{ content: { parts: [{ text: "OK" }], role: "model" }, finishReason: "STOP", index: 0 }],
    usageMetadata: { promptTokenCount: 1200, cachedContentTokenCount: 1000, candidatesTokenCount: 2, totalTokenCount: 1202 }, modelVersion: "gemini-2.5-pro" };
  const CACHE = { model: "models/gemini-2.5-pro", contents: [{ role: "user", parts: [{ text: "long" }] }] };
  const gemini = () => endpoint((path) => path.endsWith(":generateContent") ? Response.json(GENERATED) : Response.json({ name: "cachedContents/abc", model: "models/gemini-2.5-pro" }));

  test("the paths are the cache collection and one member of it", () => {
    for (const path of ["/v1beta/cachedContents", "/v1beta/cachedContents/abc", "/cachedContents/"]) expect(CACHE_CONTROL_PATHS.test(path)).toBe(true);
    for (const path of ["/v1beta/cachedContents/abc/x", "/v1beta/files", "/v1beta/models/gemini-2.5-pro:generateContent", "/v1beta/cachedContentsX"]) expect(CACHE_CONTROL_PATHS.test(path)).toBe(false);
  });

  test("they are forwarded unread and cost nothing; the generation call is charged with its cached tokens", async () => {
    const fake = gemini();
    const { made, base } = meter(`${fake.url}/v1beta`, { ...budget(5), controlPaths: CACHE_CONTROL_PATHS });
    expect((await fetch(`${base}/cachedContents`)).status).toBe(200);
    expect((await post(`${base}/cachedContents`, CACHE)).status).toBe(200);
    expect((await fetch(`${base}/cachedContents/abc`, { method: "DELETE" })).status).toBe(200);
    expect((await post(`${base}/models/gemini-2.5-pro:generateContent`, { cachedContent: "cachedContents/abc", contents: [{ role: "user", parts: [{ text: "hi" }] }] })).status).toBe(200);
    // Another unread path is still refused under the limit.
    expect((await post(`${base}/files`, { file: {} })).status).toBe(400);
    const summary = await made.finish();
    expect(fake.seen).toEqual(["GET /v1beta/cachedContents", "POST /v1beta/cachedContents", "DELETE /v1beta/cachedContents/abc", "POST /v1beta/models/gemini-2.5-pro:generateContent"]);
    expect(summary.modelRequests).toBe(1);
    expect(summary.servedModel).toBe("gemini-2.5-pro");
    expect(summary.records.find((record) => record.wire === "gemini")!.usage).toMatchObject({ input: 200, cacheRead: 1000, output: 2 });
    expect(summary.stop).toBeNull();
  });

  test("without the setting, as on a provider override, the same calls are refused", async () => {
    const fake = gemini();
    const { base } = meter(`${fake.url}/v1beta`, budget(5));
    expect((await fetch(`${base}/cachedContents`)).status).toBe(403);
    expect((await post(`${base}/cachedContents`, CACHE)).status).toBe(400);
    expect(fake.seen).toEqual([]);
  });

  test("after the limit stops the run, a cache call is refused too", async () => {
    const fake = gemini();
    const { base } = meter(`${fake.url}/v1beta`, { ...budget(0.0000001), controlPaths: CACHE_CONTROL_PATHS });
    await (await post(`${base}/models/gemini-2.5-pro:generateContent`, { contents: [{ role: "user", parts: [{ text: "hi" }] }] })).text();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await post(`${base}/cachedContents`, CACHE)).status).toBe(400);
  });
});

describe("one meter in front of several endpoints", () => {
  const ANTHROPIC = { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "OK" }], stop_reason: "end_turn",
    usage: { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } };
  const OPENAI = (model: string) => ({ id: "c", model, choices: [{ message: { content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 } });

  test("a request goes to the endpoint its path names, then the one its model names", () => {
    const route = routeRequests([{ upstream: "https://a.test", path: "/v1/messages", model: "claude" }, { upstream: "https://b.test/v1", path: "/chat/completions", model: "gpt" },
      { upstream: "https://c.test/v1", path: "/chat/completions", model: "local" }, { upstream: "https://g.test/v1beta", path: "/models/gem:generateContent", model: null }]);
    expect(route("/v1/messages", { model: "anything" })).toBe("https://a.test");
    expect(route("/chat/completions", { model: "gpt" })).toBe("https://b.test/v1");
    expect(route("/chat/completions", { model: "local" })).toBe("https://c.test/v1");
    expect(route("/chat/completions", { model: "other" })).toBeNull();
    expect(route("/chat/completions", null)).toBeNull();
    // A streamed Gemini request differs in the method alone; a cache call is the Gemini endpoint's.
    expect(route("/models/gem:streamGenerateContent", { contents: [] })).toBe("https://g.test/v1beta");
    expect(route("/cachedContents", null)).toBe("https://g.test/v1beta");
    expect(route("/models/other:generateContent", { contents: [] })).toBeNull();
    expect(route("/v1/embeddings", { model: "gpt" })).toBeNull();
  });

  test("both endpoints are metered by one spend counter, and the limit stops requests to either", async () => {
    const anthropic = endpoint(() => Response.json(ANTHROPIC));
    const openai = endpoint((_path, body) => Response.json(OPENAI(String(body?.model))));
    const routes = [{ upstream: anthropic.url, path: "/v1/messages", model: "claude-sonnet-4-5" }, { upstream: `${openai.url}/v1`, path: "/chat/completions", model: "small" }];
    const { made, base } = meter(ROUTED_BASE, { ...budget(0.002), route: routeRequests(routes) });
    expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/cmx-[0-9a-f]{32}$/);
    expect((await post(`${base}/v1/messages`, { model: "claude-sonnet-4-5", max_tokens: 10, messages: chat.messages })).status).toBe(200);
    expect((await post(`${base}/chat/completions`, { ...chat, model: "small" })).status).toBe(200);
    // A request no endpoint of the run takes is not sent anywhere.
    expect((await post(`${base}/responses`, { model: "small", input: "hi" })).status).toBe(403);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await post(`${base}/v1/messages`, { model: "claude-sonnet-4-5", max_tokens: 10, messages: chat.messages })).status).toBe(400);
    expect((await post(`${base}/chat/completions`, { ...chat, model: "small" })).status).toBe(400);
    const summary = await made.finish();
    expect(anthropic.seen).toEqual(["POST /v1/messages"]);
    expect(openai.seen).toEqual(["POST /v1/chat/completions"]);
    expect(summary.spentUsd).toBeCloseTo(2 * 0.0012, 9);
    expect(summary.stop).toBe("budget-limit");
    expect([...(summary.servedModels ?? [])].sort()).toEqual(["claude-sonnet-4-5", "small"]);
  });
});
