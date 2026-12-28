/**
 * The wait that keeps a copy of a session child's stderr
 * (src/session/stderr-watch.ts) from queuing it in codemux's memory when
 * codemux's own stderr is a pipe whose reader is behind. It works because
 * Bun 1.4 stops reading a child's pipe while nobody reads the stream. Bun
 * 1.3, which codemux does not support (docs/installation.md), reads the
 * pipe to its end regardless, and tests/session-stderr-backpressure.test.ts
 * fails there.
 */

/** Writes one chunk to codemux's stderr. False means the stream queued
 * the chunk in memory because its reader is behind (a slow pipe). */
export type StderrChunkWriter = (chunk: Uint8Array) => boolean | void;

export const writeToOwnStderr: StderrChunkWriter = (chunk) => process.stderr.write(chunk);

/** The part of a writable stream the wait below uses. */
export interface DrainSource {
  /** False once a write failed, for example because the reader is gone. */
  readonly writable?: boolean;
  once(event: "drain" | "close" | "error", listener: () => void): unknown;
  off(event: "drain" | "close" | "error", listener: () => void): unknown;
}

const DRAIN_ENDS = ["drain", "close", "error"] as const;

/** What a copy still passes on without waiting after the child exited:
 * more than the child's pipe can hold (64 KiB), so its last lines are not
 * lost behind a slow reader. A bound, because a descendant can go on
 * writing to the same pipe. */
export const STDERR_TAIL_BYTES = 1024 * 1024;

/** The wait a copy makes after a write of `bytes` returned false. Never rejects. */
export type StderrDrainWait = (bytes: number) => Promise<void>;

/** The wait for codemux's stderr to write out what it queued. A copy reads
 * the child's next chunk only afterwards, so at most one chunk is queued in
 * codemux, and a child that writes faster than codemux's stderr is read
 * blocks on its own pipe, as it would on an inherited stderr.
 *
 * The wait also ends when the stream closes or fails: a stderr whose reader
 * is gone (EPIPE) returns false from every write and never drains, and a
 * copy that waited for it would block the child for good. It ends when the
 * child exits (STDERR_TAIL_BYTES are then passed on without a wait) and
 * when `giveUp` settles. Each promise gets one listener here, not one per
 * wait: both can live as long as the session. */
export function stderrDrainWait(
  childExited: Promise<unknown>,
  giveUp: Promise<unknown>,
  stream: DrainSource = process.stderr
): StderrDrainWait {
  let tailBytes = 0;
  let givenUp = false;
  let release = (): void => {};
  const exited = (): void => { tailBytes = STDERR_TAIL_BYTES; release(); };
  const stop = (): void => { givenUp = true; release(); };
  childExited.then(exited, exited);
  giveUp.then(stop, stop);
  return (bytes) => {
    if (tailBytes > 0) {
      tailBytes -= bytes;
      return Promise.resolve();
    }
    if (givenUp || stream.writable === false) return Promise.resolve();
    return new Promise((resolve) => {
      release = () => {
        for (const event of DRAIN_ENDS) stream.off(event, release);
        release = () => {};
        resolve();
      };
      for (const event of DRAIN_ENDS) stream.once(event, release);
    });
  };
}
