/**
 * How the provider meter reads the body of an error response (a status
 * outside 2xx) to a model request. A provider may bill a request it
 * answers with an error: a stream that failed after tokens were
 * generated, a gateway that charges for the attempt. It says so in the
 * error body's `usage`.
 *
 * The body is read like a model response, bounded the same way. One with
 * a Content-Encoding (the meter asked for none) is decoded first: gzip,
 * deflate, br and zstd, as for a request body (admission.ts).
 *
 * `unreadable` is true when the meter could not take the body's content:
 * the read failed, the body passed the bound, its coding is unknown or
 * did not decode, or a body that starts as JSON did not parse. Such a
 * body may have stated a charge, so the response's spend is unknown, as
 * for a successful response the meter cannot read (review 22). A readable
 * body without a usage statement cost nothing: most errors are refused
 * before any token is billed, and a gateway's HTML or plain-text error
 * page states nothing.
 *
 * `cut` is true for an event stream that ended without its terminal
 * event or an error event: the usage it stated so far is not the final
 * count, so the spend is unknown (review 25).
 */
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate, createZstdDecompress } from "node:zlib";
import { decodeRequestBody } from "./admission.js";
import { MAX_METERED_BODY_BYTES, readResponse, type ResponseReading } from "./wire.js";

const STREAM_DECODERS: Readonly<Record<string, () => NodeJS.ReadWriteStream>> = {
  gzip: createGunzip, "x-gzip": createGunzip, deflate: createInflate, br: createBrotliDecompress, zstd: createZstdDecompress,
};

/** A response body decoded as it arrives, by its Content-Encoding
 * (outermost coding last in the header, so first to undo), or null when a
 * coding is not one the meter decodes. Output follows input chunk by
 * chunk, so an event stream is not held back. Bytes that do not decode
 * end the stream with an error. Used where the meter must see the plain
 * bytes of a response it returns (a held key, proxy.ts). */
export function decodedStream(body: ReadableStream<Uint8Array>, coding: string): ReadableStream<Uint8Array> | null {
  const codings = coding.split(",").map((entry) => entry.trim().toLowerCase()).filter((entry) => entry !== "" && entry !== "identity").reverse();
  if (codings.some((entry) => STREAM_DECODERS[entry] === undefined)) return null;
  let stream: NodeJS.ReadableStream = Readable.fromWeb(body as never);
  for (const entry of codings) {
    const next = STREAM_DECODERS[entry]!();
    const from = stream;
    from.on("error", (error: Error) => { (next as unknown as { destroy(error: Error): void }).destroy(error); });
    stream = from.pipe(next);
  }
  return Readable.toWeb(stream as Readable) as unknown as ReadableStream<Uint8Array>;
}

/** The copy's bytes, or null past the bound. A failed read throws. */
async function boundedBytes(copy: ReadableStream<Uint8Array>): Promise<Uint8Array | null> {
  const parts: Uint8Array[] = [];
  let bytes = 0;
  const reader = copy.getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    bytes += next.value.length;
    // Not awaited: the cancel of one branch of a tee settles only when the other branch ends too.
    if (bytes > MAX_METERED_BODY_BYTES) { void reader.cancel().catch(() => undefined); return null; }
    parts.push(next.value);
  }
  return Buffer.concat(parts);
}

export async function readErrorBody(
  contentType: string | null,
  copy: ReadableStream<Uint8Array>,
  coding: string | null
): Promise<{ reading: ResponseReading; unreadable: boolean; cut?: boolean }> {
  if (coding === null) return readResponse(contentType, copy);
  let decoded: Uint8Array | null = null;
  try {
    const encoded = await boundedBytes(copy);
    decoded = encoded === null ? null : decodeRequestBody(encoded, coding);
  } catch { /* a failed read: unreadable, below */ }
  if (decoded === null) return { reading: (await readResponse(contentType, null)).reading, unreadable: true };
  const plain = decoded;
  return readResponse(contentType, new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(plain); controller.close(); } }));
}
