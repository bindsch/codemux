/**
 * Reads a provider's 2xx body for the tool loop, with a byte bound and two
 * time bounds. `response.text()` has neither: a body that never ends, or
 * one that stops sending without closing, would hold the loop and its
 * memory for as long as the harness waits.
 *
 * The byte bound is the loop's request bound (64 MiB): the answer to a
 * request is never expected to be larger than the largest request. The
 * loop asks for no stream, so a body arrives in one piece once the model
 * is done. The idle bound is the longest wait for the next bytes of a
 * body that has started; the total bound is the longest read of one body.
 */

export const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
export const RESPONSE_IDLE_MS = 120_000;
export const RESPONSE_TOTAL_MS = 600_000;

export interface ResponseBodyLimits {
  maxBytes?: number;
  idleMs?: number;
  totalMs?: number;
}

/** The body is larger than the bound. Sending the request again would
 * get the same body, so the loop does not retry it. */
export class ResponseTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`the endpoint's answer is larger than ${maxBytes} bytes`);
  }
}

/** The body stopped arriving, or did not end in time. The loop treats it
 * like a connection that failed while the body arrived. */
export class ResponseTimeoutError extends Error {
  constructor(kind: "idle" | "total", ms: number) {
    super(kind === "idle" ? `the endpoint sent no bytes of its answer for ${ms} ms` : `the endpoint's answer did not end within ${ms} ms`);
  }
}

/** The whole body as text. Throws ResponseTooLargeError past the byte
 * bound and ResponseTimeoutError past a time bound; both cancel the body,
 * which closes the upstream connection. A read error is thrown as it is. */
export async function readResponseText(response: Response, limits: ResponseBodyLimits = {}): Promise<string> {
  if (response.body === null) return "";
  const maxBytes = limits.maxBytes ?? MAX_RESPONSE_BYTES;
  const idleMs = limits.idleMs ?? RESPONSE_IDLE_MS;
  const totalMs = limits.totalMs ?? RESPONSE_TOTAL_MS;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  const deadline = Date.now() + totalMs;
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = (error: Error): never => {
    // Not awaited: an upstream that has stalled may never settle the cancel.
    void reader.cancel().catch(() => undefined);
    throw error;
  };
  try {
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) stop(new ResponseTimeoutError("total", totalMs));
      const idle = idleMs <= left;
      const expired = new Promise<"expired">((resolve) => { timer = setTimeout(() => resolve("expired"), idle ? idleMs : left); });
      const next = await Promise.race([reader.read(), expired]);
      clearTimeout(timer);
      if (next === "expired") throw stop(idle ? new ResponseTimeoutError("idle", idleMs) : new ResponseTimeoutError("total", totalMs));
      if (next.done) break;
      size += next.value.length;
      if (size > maxBytes) stop(new ResponseTooLargeError(maxBytes));
      chunks.push(next.value);
    }
  } finally {
    clearTimeout(timer);
  }
  return Buffer.concat(chunks, size).toString("utf8");
}
