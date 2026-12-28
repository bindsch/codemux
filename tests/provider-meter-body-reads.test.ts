/**
 * The meter's bounded reads of a response copy: boundedText
 * (src/provider-meter/bounded-text.ts), and decodedStream and readErrorBody
 * (src/provider-meter/error-body.ts). The cases here are the ends of a
 * read that the proxy tests do not reach: a copy past the bound, a copy
 * whose cancel fails, a copy that fails while it is read, and a coded body.
 */
import { expect, test } from "bun:test";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { MAX_REQUEST_BYTES } from "../src/provider-meter/admission.js";
import { boundedText } from "../src/provider-meter/bounded-text.js";
import { decodedStream, readErrorBody } from "../src/provider-meter/error-body.js";
import { MAX_METERED_BODY_BYTES } from "../src/provider-meter/wire.js";

const bytes = (text: string) => new TextEncoder().encode(text);

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({ start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); } });
}

/** A stream that never ends by itself: `chunk` again on every pull. Its
 * cancel fails, as the cancel of a stream whose source is gone does. */
function endless(chunk: Uint8Array, state: { canceled: number; pulls: number }): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull(controller) { state.pulls += 1; controller.enqueue(chunk); },
    cancel() { state.canceled += 1; throw new Error("the source is gone"); },
  }, { highWaterMark: 0 });
}

async function text(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text();
}

test("boundedText returns a whole response as text, and the empty string for an empty one", async () => {
  expect(await boundedText(streamOf(bytes('{"id":'), bytes('"r1"}')))).toBe('{"id":"r1"}');
  expect(await boundedText(streamOf())).toBe("");
});

test("boundedText stops at [DONE] on a connection that stays open, also when the line is split over two chunks and the cancel fails", async () => {
  const state = { canceled: 0, pulls: 0 };
  let sent = 0;
  const parts = ['data: {"n":1}\n\ndata: [DO', "NE]\n\n"];
  const open = new ReadableStream<Uint8Array>({
    // After the two parts nothing more arrives and the stream does not close.
    pull(controller) { state.pulls += 1; if (sent < parts.length) controller.enqueue(bytes(parts[sent++]!)); else return new Promise<void>(() => {}); },
    cancel() { state.canceled += 1; throw new Error("the source is gone"); },
  }, { highWaterMark: 0 });
  expect(await boundedText(open)).toBe('data: {"n":1}\n\ndata: [DONE]\n\n');
  expect(state.canceled).toBe(1);
});

test("boundedText does not take [DONE] inside a data line for the end", async () => {
  const body = 'data: {"text":"say [DONE] now"}\n\ndata: {"n":2}\n\n';
  expect(await boundedText(streamOf(bytes(body)))).toBe(body);
});

test("boundedText gives null past the bound and stops reading, also when the cancel fails", async () => {
  const state = { canceled: 0, pulls: 0 };
  const chunk = new Uint8Array(8 * 1024 * 1024);
  expect(await boundedText(endless(chunk, state))).toBeNull();
  expect(state.canceled).toBe(1);
  // The read stopped at the first chunk past the bound.
  expect(state.pulls).toBe(Math.floor(MAX_REQUEST_BYTES / chunk.length) + 1);
});

test("boundedText gives null for a copy that fails while it is read", async () => {
  let pulls = 0;
  const failing = new ReadableStream<Uint8Array>({
    pull(controller) { if (pulls++ === 0) controller.enqueue(bytes("partial")); else controller.error(new Error("ECONNRESET")); },
  });
  expect(await boundedText(failing)).toBeNull();
});

test("decodedStream undoes the codings of a Content-Encoding header, last coding first", async () => {
  const plain = '{"error":{"message":"rate limited"}}';
  expect(await text(decodedStream(streamOf(gzipSync(plain)), "gzip")!)).toBe(plain);
  expect(await text(decodedStream(streamOf(brotliCompressSync(gzipSync(plain))), "gzip, BR")!)).toBe(plain);
  // No coding to undo: the bytes pass as they are.
  expect(await text(decodedStream(streamOf(bytes(plain)), " identity ")!)).toBe(plain);
});

test("decodedStream gives null for a coding the meter does not decode", () => {
  expect(decodedStream(streamOf(bytes("x")), "compress")).toBeNull();
  expect(decodedStream(streamOf(bytes("x")), "gzip, sdch")).toBeNull();
});

test("decodedStream ends with an error for bytes that do not decode, and for a body that fails while it arrives", async () => {
  await expect(text(decodedStream(streamOf(bytes("not gzip at all")), "gzip")!)).rejects.toThrow();
  let pulls = 0;
  const failing = new ReadableStream<Uint8Array>({
    pull(controller) { if (pulls++ === 0) controller.enqueue(gzipSync("partial").subarray(0, 10)); else controller.error(new Error("ECONNRESET")); },
  });
  await expect(text(decodedStream(failing, "gzip")!)).rejects.toThrow();
});

const USAGE = { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 };
const errorJson = JSON.stringify({ error: { message: "the stream failed" }, usage: USAGE });

test("readErrorBody reads the usage of a plain error body and of a coded one alike", async () => {
  const plain = await readErrorBody("application/json", streamOf(bytes(errorJson)), null);
  const coded = await readErrorBody("application/json", streamOf(gzipSync(errorJson)), "gzip");
  expect(plain.unreadable).toBe(false);
  expect(coded.unreadable).toBe(false);
  expect(plain.reading.usage).not.toBeNull();
  expect(coded.reading.usage).toEqual(plain.reading.usage);
});

test("readErrorBody marks a coded body unreadable when its coding is unknown or its bytes do not decode", async () => {
  for (const [body, coding] of [[bytes(errorJson), "compress"], [bytes(errorJson), "gzip"]] as const) {
    const result = await readErrorBody("application/json", streamOf(body), coding);
    expect(result.unreadable).toBe(true);
    expect(result.reading.usage).toBeNull();
  }
});

test("readErrorBody marks a coded body unreadable when its read fails", async () => {
  let pulls = 0;
  const failing = new ReadableStream<Uint8Array>({
    pull(controller) { if (pulls++ === 0) controller.enqueue(gzipSync(errorJson).subarray(0, 10)); else controller.error(new Error("ECONNRESET")); },
  });
  const result = await readErrorBody("application/json", failing, "gzip");
  expect(result.unreadable).toBe(true);
  expect(result.reading.usage).toBeNull();
});

test("readErrorBody marks a coded body past the bound unreadable and stops reading, also when the cancel fails", async () => {
  const state = { canceled: 0, pulls: 0 };
  const chunk = new Uint8Array(4 * 1024 * 1024);
  const result = await readErrorBody("application/json", endless(chunk, state), "gzip");
  expect(result.unreadable).toBe(true);
  expect(state.canceled).toBe(1);
  expect(state.pulls).toBe(Math.floor(MAX_METERED_BODY_BYTES / chunk.length) + 1);
});
