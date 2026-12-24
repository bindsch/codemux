/** The provider meter's response reader: one fixture per wire, stream and
 * whole body, and the cases that must yield no reading. */
import { describe, expect, test } from "bun:test";
import { readResponse, ResponseReading } from "../src/provider-meter/wire.js";

function stream(text: string): ReadableStream<Uint8Array> {
  return new Response(text).body!;
}

const sse = (events: unknown[]): string => events.map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join("");

describe("provider meter wire reader", () => {
  test("OpenAI chat: whole body and stream give the model and the cache-net counts", async () => {
    const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 40 } };
    const whole = await readResponse("application/json", stream(JSON.stringify({ model: "served-a", choices: [], usage })));
    expect(whole.complete).toBe(true);
    expect(whole.reading.servedModel).toBe("served-a");
    expect(whole.reading.usage).toEqual({ input: 60, cacheRead: 40, cacheWrite: 0, output: 20, reportedCostUsd: null, priceKnown: true });
    const streamed = await readResponse("text/event-stream; charset=utf-8", stream(sse([
      { model: "served-a", choices: [{ delta: { content: "O" } }], usage: null },
      { model: "served-a", choices: [], usage: { ...usage, cost: 0.25 } },
      "[DONE]",
    ])));
    expect(streamed.reading.servedModel).toBe("served-a");
    expect(streamed.reading.usage).toEqual({ input: 60, cacheRead: 40, cacheWrite: 0, output: 20, reportedCostUsd: 0.25, priceKnown: true });
  });

  test("OpenAI Responses: stream events carry the model and usage under response", async () => {
    const { reading } = await readResponse("text/event-stream", stream(sse([
      { type: "response.created", response: { model: "served-r", usage: null } },
      { type: "response.completed", response: { model: "served-r",
        usage: { input_tokens: 50, input_tokens_details: { cached_tokens: 10 }, output_tokens: 7, total_tokens: 57 } } },
    ])));
    expect(reading.servedModel).toBe("served-r");
    expect(reading.usage).toEqual({ input: 40, cacheRead: 10, cacheWrite: 0, output: 7, reportedCostUsd: null, priceKnown: true });
  });

  test("Anthropic Messages: message_start gives the input side, message_delta the output", async () => {
    const { reading } = await readResponse("text/event-stream", stream(sse([
      { type: "message_start", message: { model: "served-c",
        usage: { input_tokens: 9, cache_read_input_tokens: 3, cache_creation_input_tokens: 2, output_tokens: 1 } } },
      { type: "content_block_delta", delta: { text: "OK" } },
      { type: "message_delta", usage: { output_tokens: 15 } },
    ])));
    expect(reading.servedModel).toBe("served-c");
    expect(reading.usage).toEqual({ input: 9, cacheRead: 3, cacheWrite: 2, output: 15, reportedCostUsd: null, priceKnown: true });
  });

  test("Gemini: modelVersion and usageMetadata, thinking tokens counted as output, array bodies read", async () => {
    const chunk = { modelVersion: "served-g", usageMetadata: { promptTokenCount: 30, cachedContentTokenCount: 5, candidatesTokenCount: 4, thoughtsTokenCount: 6 } };
    for (const body of [JSON.stringify(chunk), JSON.stringify([{ modelVersion: "served-g" }, chunk])]) {
      const { reading } = await readResponse("application/json", stream(body));
      expect(reading.servedModel).toBe("served-g");
      expect(reading.usage).toEqual({ input: 25, cacheRead: 5, cacheWrite: 0, output: 10, reportedCostUsd: null, priceKnown: true });
    }
  });

  test("two models in one response, or a malformed count, give no reading for that field", () => {
    const models = new ResponseReading();
    models.observe({ model: "a" });
    models.observe({ model: "b" });
    expect(models.servedModel).toBeNull();
    const counts = new ResponseReading();
    counts.observe({ model: "a", usage: { prompt_tokens: 5, completion_tokens: -1 } });
    expect(counts.servedModel).toBe("a");
    expect(counts.usage).toBeNull();
    const cached = new ResponseReading();
    cached.observe({ response: { usage: { input_tokens: 5, input_tokens_details: { cached_tokens: 9 }, output_tokens: 1 } } });
    expect(cached.usage).toBeNull();
    const gemini = new ResponseReading();
    gemini.observe({ usageMetadata: { promptTokenCount: "many" } });
    expect(gemini.usage).toBeNull();
  });

  test("a body that is not JSON is incomplete, and a response without model or usage reads as nothing", async () => {
    const html = await readResponse("text/html", stream("<html>"));
    expect(html.complete).toBe(false);
    expect(html.reading.servedModel).toBeNull();
    const list = await readResponse("application/json", stream(JSON.stringify({ object: "list", data: [{ id: "m" }] })));
    expect(list.complete).toBe(true);
    expect(list.reading.servedModel).toBeNull();
    expect(list.reading.usage).toBeNull();
    // Review round 7, finding 5: no body is no report.
    expect((await readResponse(null, null)).complete).toBe(false);
  });

  // Review round 3, finding 1.
  test("a stream is complete only with its wire's terminal event and without an error event", async () => {
    const chatChunk = { model: "m", choices: [], usage: { prompt_tokens: 5, completion_tokens: 1 } };
    const started = { type: "message_start", message: { model: "m", usage: { input_tokens: 9, output_tokens: 1 } } };
    const created = { type: "response.created", response: { model: "m", usage: null } };
    const finished = { type: "response.completed", response: { model: "m", usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } } };
    const gemini = { modelVersion: "g", usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 } };
    const rows: Array<[string, unknown[], boolean]> = [
      ["chat with [DONE]", [chatChunk, "[DONE]"], true],
      ["chat cut before [DONE]", [chatChunk], false],
      ["chat error event then [DONE]", [chatChunk, { error: { message: "overloaded" } }, "[DONE]"], false],
      ["responses completed", [created, finished], true],
      ["responses incomplete (a length stop) is terminal", [created, { ...finished, type: "response.incomplete" }], true],
      ["responses cut after created", [created], false],
      ["responses failed", [created, { type: "response.failed", response: { model: "m" } }], false],
      ["anthropic with message_stop", [started, { type: "message_delta", usage: { output_tokens: 7 } }, { type: "message_stop" }], true],
      ["anthropic cut after message_start", [started], false],
      ["anthropic error event", [started, { type: "error", error: { type: "overloaded_error" } }], false],
      ["gemini with a finish reason", [gemini, { ...gemini, candidates: [{ finishReason: "STOP" }] }], true],
      ["gemini cut before a finish reason", [gemini, { ...gemini, candidates: [{ content: {} }] }], false],
    ];
    for (const [name, events, complete] of rows) {
      expect((await readResponse("text/event-stream", stream(sse(events)))).complete, name).toBe(complete);
    }
    // An SSE block named `error` fails the stream whatever its data.
    expect((await readResponse("text/event-stream", stream(`${sse([chatChunk])}event: error\ndata: boom\n\ndata: [DONE]\n\n`))).complete).toBe(false);
    // A whole body that is an error object is not a full report either.
    expect((await readResponse("application/json", stream(JSON.stringify({ error: { message: "no" } })))).complete).toBe(false);
  });

  // Review round 3, finding 3.
  test("usage with a billing dimension outside the token prices is marked, not read as ordinary tokens", () => {
    for (const details of [{ audio_tokens: 4 }, { cache_write_tokens: 4 }]) {
      const reading = new ResponseReading();
      reading.observe({ model: "m", usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: details } });
      expect(reading.usage, JSON.stringify(details)).toMatchObject({ input: 10, output: 2, priceKnown: false });
    }
    const audioOut = new ResponseReading();
    audioOut.observe({ model: "m", usage: { prompt_tokens: 10, completion_tokens: 2, completion_tokens_details: { audio_tokens: 1 } } });
    expect(audioOut.usage?.priceKnown).toBe(false);
    const hourCache = new ResponseReading();
    hourCache.observe({ type: "message_start", message: { model: "c", usage: { input_tokens: 5, output_tokens: 1,
      cache_creation_input_tokens: 8, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 8 } } } });
    // A later usage-only event does not clear the mark.
    hourCache.observe({ type: "message_delta", usage: { output_tokens: 3 } });
    expect(hourCache.usage).toMatchObject({ cacheWrite: 8, output: 3, priceKnown: false });
    const plain = new ResponseReading();
    plain.observe({ model: "m", usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4 } } });
    expect(plain.usage?.priceKnown).toBe(true);
  });

  // Review round 7, finding 1.
  test("a data event that does not parse makes the stream incomplete, whatever came before or after", async () => {
    const started = { type: "message_start", message: { model: "c", usage: { input_tokens: 9, output_tokens: 1 } } };
    const text = `${sse([started])}data: {"type":"message_delta","usage":{"output_tokens":\n\n${sse([{ type: "message_stop" }])}`;
    const cut = await readResponse("text/event-stream", stream(text));
    expect(cut.complete).toBe(false);
    // The counters read so far are kept for the record, but they are not a full report.
    expect(cut.reading.usage).toMatchObject({ output: 1 });
    const chat = await readResponse("text/event-stream", stream(`data: {"model":"m","usage":{"prompt_tokens":5,"completion_tokens":1}}\n\ndata: {broken\n\ndata: [DONE]\n\n`));
    expect(chat.complete).toBe(false);
    // An empty data event is a keep-alive, not a malformed one.
    const kept = await readResponse("text/event-stream", stream(`data: {"model":"m","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":1}}\n\ndata:\n\ndata: [DONE]\n\n`));
    expect(kept.complete).toBe(true);
  });

  // Review round 7, finding 3.
  test("a response that names two models reports the conflict", () => {
    const mixed = new ResponseReading();
    mixed.observe({ model: "small" });
    expect(mixed.servedModelConflict).toBe(false);
    mixed.observe({ model: "large", usage: { prompt_tokens: 5, completion_tokens: 1 } });
    expect(mixed.servedModelConflict).toBe(true);
    expect(mixed.servedModel).toBeNull();
  });

  test("OpenAI chat: an empty model name is absent, not a conflict (Azure's first chunk)", async () => {
    const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };
    const { reading, complete } = await readResponse("text/event-stream", stream(sse([
      { model: "", choices: [], prompt_filter_results: [{ prompt_index: 0 }] },
      { model: "served-azure", choices: [{ delta: { content: "O" } }] },
      { model: "served-azure", choices: [], usage },
      "[DONE]",
    ])));
    expect(complete).toBe(true);
    expect(reading.servedModelConflict).toBe(false);
    expect(reading.servedModel).toBe("served-azure");
    expect(reading.usage?.priceKnown).toBe(true);
    // A name that is not a string is still a conflict, and so are two names.
    const bad = new ResponseReading();
    bad.observe({ model: 7 });
    expect(bad.servedModelConflict).toBe(true);
    const two = new ResponseReading();
    two.observe({ model: "a" }); two.observe({ model: "" }); two.observe({ model: "b" });
    expect(two.servedModel).toBeNull();
  });

  test("Gemini: the chunk with the finishReason and the usage settles a stream the upstream keeps open", async () => {
    const held = (events: unknown[]) => new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(sse(events))); } });
    const usageMetadata = { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 };
    const read = await Promise.race([readResponse("text/event-stream", held([
      { candidates: [{ content: { parts: [{ text: "O" }] }, index: 0 }], modelVersion: "served-g", usageMetadata: { promptTokenCount: 10, totalTokenCount: 10 } },
      { candidates: [{ content: { parts: [{ text: "K" }] }, finishReason: "STOP", index: 0 }], modelVersion: "served-g", usageMetadata },
    ])), Bun.sleep(2000).then(() => null)]);
    expect(read).not.toBeNull();
    expect(read!.complete).toBe(true);
    expect(read!.reading.servedModel).toBe("served-g");
    expect(read!.reading.usage).toEqual({ input: 10, cacheRead: 0, cacheWrite: 0, output: 3, reportedCostUsd: null, priceKnown: true });
    // Not settled: a second candidate is still open, or the finishing chunk states no usage.
    const reading = new ResponseReading();
    reading.observe({ candidates: [{ index: 0 }, { index: 1 }], usageMetadata });
    reading.observe({ candidates: [{ index: 0, finishReason: "STOP" }], usageMetadata });
    expect(reading.geminiSettled).toBe(false);
    reading.observe({ candidates: [{ index: 1, finishReason: "STOP" }] });
    expect(reading.geminiSettled).toBe(false);
    reading.observe({ candidates: [{ index: 1, finishReason: "STOP" }], usageMetadata });
    expect(reading.geminiSettled).toBe(true);
  });
});
