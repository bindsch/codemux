import { fstatSync } from "node:fs";

/** How a session child gets its stderr. It inherits codemux's own, so the
 * harness's diagnostics reach the operator as they happen, except when
 * that stderr is a regular file (`codemux session ... 2> log`): a file
 * outside the sandbox's grants cannot be inspected from inside a strict
 * macOS sandbox, and Node aborts at startup when fstat on a standard
 * descriptor fails (Cursor exited 134 inside InitializeOncePerProcess,
 * seen live on 2026-12-08 and 2026-12-09). Such a child gets a pipe, and
 * codemux copies it to the file. */
export function sessionStderrMode(stat: (descriptor: number) => { isFile(): boolean } = fstatSync): "inherit" | "pipe" {
  try { return stat(2).isFile() ? "pipe" : "inherit"; }
  catch { return "inherit"; }
}

/** How long a finished child's stderr is still read: a descendant that
 * keeps the pipe open must not keep codemux alive. */
export const STDERR_DRAIN_MS = 500;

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
 * That works because Bun 1.4 stops reading a child's pipe while nobody
 * reads the stream. Bun 1.3, which codemux does not support
 * (docs/installation.md), reads it to its end regardless, and
 * tests/session-stderr-backpressure.test.ts fails there.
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

/** Copies a piped child stderr to codemux's stderr until it ends, or until
 * shortly after the child exits. After a write that returned false it waits
 * before it reads on (stderrDrainWait). An inherited stderr is no stream
 * and needs no copy. Never throws and never rejects. */
export function forwardSessionStderr(
  stream: unknown,
  exited: Promise<unknown>,
  write: StderrChunkWriter = writeToOwnStderr,
  drainMs = STDERR_DRAIN_MS,
  target: DrainSource = process.stderr
): Promise<void> {
  if (!(stream instanceof ReadableStream)) return Promise.resolve();
  const reader = (stream as ReadableStream<Uint8Array>).getReader();
  let finished = false;
  let giveUp = (): void => {};
  const drained = stderrDrainWait(exited, new Promise<void>((resolve) => { giveUp = resolve; }), target);
  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value !== undefined && write(value) === false) await drained(value.byteLength);
      }
    } catch {
      // A read error ends the copy; the event stream reports the session's fate.
    } finally {
      finished = true;
    }
  })();
  const stop = async (): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([pump, new Promise((resolve) => { timer = setTimeout(resolve, drainMs); })]);
    clearTimeout(timer);
    giveUp();
    if (!finished) await reader.cancel().catch(() => {});
  };
  void exited.then(stop, stop);
  return pump;
}
