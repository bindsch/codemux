/** How the provider meter tells an event stream from a JSON body when
 * the response names no content type (wire.ts, readResponse). */

/** The longest field name an event stream starts with, plus its colon. */
const SNIFF_BYTES = "event:".length;
/** How much of the body's start is looked at; leading whitespace counts. */
const SNIFF_WINDOW = 64;

/** Reads the start of an untyped body and hands the whole body back: an
 * event stream starts with a field name or a comment, a JSON body with a
 * brace or a bracket. The transport may split the body anywhere, so
 * chunks are read until the first bytes decide: a byte no field name
 * starts with, a full field name, or the end of the body. */
export async function sniffEventStream(body: ReadableStream<Uint8Array>): Promise<{ stream: boolean; body: ReadableStream<Uint8Array> }> {
  const reader = body.getReader();
  const held: Uint8Array[] = [];
  let head = "", bytes = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    held.push(next.value);
    bytes += next.value.length;
    head = new TextDecoder().decode(Buffer.concat(held).subarray(0, SNIFF_WINDOW)).trimStart();
    if (head.length >= SNIFF_BYTES || bytes >= SNIFF_WINDOW || (head !== "" && !"edir:".includes(head[0]!))) break;
  }
  const replay = new ReadableStream<Uint8Array>({
    start(controller) { for (const chunk of held) controller.enqueue(chunk); },
    async pull(controller) {
      const next = await reader.read();
      if (next.done) controller.close(); else controller.enqueue(next.value);
    },
    cancel(reason) { return reader.cancel(reason); },
  });
  return { stream: /^(event|data|id|retry)?:/.test(head), body: replay };
}
