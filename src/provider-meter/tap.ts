/**
 * A response body split into the caller's stream and a copy for the
 * meter's own reader (review 24).
 *
 * `ReadableStream.tee()` is not used: the meter reads its copy at once,
 * and tee then queues every chunk for the other branch, so a caller
 * that stops reading makes the meter hold the whole response in memory.
 *
 * Here the endpoint is read only when the caller asks for the next
 * chunk. Each chunk goes to the copy first, then to the caller. The
 * copy's reader is the meter's parser, which reads without waiting, so
 * the copy does not queue. A caller that reads slowly slows the read of
 * the endpoint; nothing is buffered beyond one chunk.
 *
 * When the caller cancels, the rest of the endpoint's body still goes
 * to the copy, so the usage at the end of a response the provider
 * billed is still counted. That read holds no caller queue.
 */
export function tapped(body: ReadableStream<Uint8Array>): [forwarded: ReadableStream<Uint8Array>, copy: ReadableStream<Uint8Array>] {
  const reader = body.getReader();
  let copyOut!: ReadableStreamDefaultController<Uint8Array>;
  let copyOpen = true;
  const copy = new ReadableStream<Uint8Array>({
    start(controller) { copyOut = controller; },
    // The meter stopped reading its copy: the caller's stream goes on.
    cancel() { copyOpen = false; },
  });
  const toCopy = (chunk: Uint8Array): void => { if (copyOpen) copyOut.enqueue(chunk); };
  const endCopy = (error?: unknown): void => {
    if (!copyOpen) return;
    copyOpen = false;
    if (error === undefined) copyOut.close(); else copyOut.error(error);
  };
  // The caller is gone: the rest of the endpoint's body goes to the copy
  // alone. Started once, by a cancel or by a failed write to the caller.
  let callerGone = false;
  const drainToCopy = (): void => {
    if (callerGone) return;
    callerGone = true;
    if (!copyOpen) { void reader.cancel().catch(() => undefined); return; }
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!copyOpen) { await reader.cancel().catch(() => undefined); return; }
          toCopy(value);
        }
        endCopy();
      } catch (error) { endCopy(error); }
    })();
  };
  const forwarded = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (error) {
        endCopy(error);
        if (!callerGone) { try { controller.error(error); } catch { /* the caller canceled meanwhile */ } }
        return;
      }
      // A cancel that arrived while this read was pending (review 25):
      // the chunk still belongs to the copy, and the caller's controller
      // is closed, so nothing is written to it. A write that fails for
      // any other reason is the caller's loss alone, never the copy's.
      if (chunk.done) {
        endCopy();
        if (!callerGone) { try { controller.close(); } catch { /* already closed */ } }
        return;
      }
      toCopy(chunk.value);
      if (callerGone) return;
      try { controller.enqueue(chunk.value); } catch { drainToCopy(); }
    },
    cancel() { drainToCopy(); },
  });
  return [forwarded, copy];
}
