/** A bounded read of one response copy as text, for the experiment's
 * reader (proxy.ts hands it a copy of each model response). */
import { MAX_REQUEST_BYTES } from "./admission.js";

/** The chat-completions stream sentinel, as its own `data:` line. */
const STREAM_DONE = /(^|\n)data:[ \t]*\[DONE\][ \t]*(\r?\n|$)/;

/** The whole response as text, or null past the bound or on a read error.
 * An event stream is whole at its `[DONE]` line: an endpoint may keep the
 * connection open after it, and a read to the end would then never return. */
export async function boundedText(stream: ReadableStream<Uint8Array>): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  const decoder = new TextDecoder();
  let size = 0, tail = "";
  const reader = stream.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      // Not awaited: the cancel of one branch of a tee settles only when the other branch ends too.
      if (size > MAX_REQUEST_BYTES) { void reader.cancel().catch(() => undefined); return null; }
      chunks.push(next.value);
      // The sentinel may be split over two chunks: the end of the earlier text is kept.
      tail = (tail + decoder.decode(next.value, { stream: true })).slice(-(next.value.length + 64));
      if (STREAM_DONE.test(tail)) { void reader.cancel().catch(() => undefined); break; }
    }
  } catch { return null; }
  return Buffer.concat(chunks).toString("utf8");
}
