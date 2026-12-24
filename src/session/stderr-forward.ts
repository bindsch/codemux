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

/** Copies a piped child stderr to codemux's stderr until it ends, or until
 * shortly after the child exits. An inherited stderr is no stream and
 * needs no copy. Never throws and never rejects. */
export function forwardSessionStderr(
  stream: unknown,
  exited: Promise<unknown>,
  write: (chunk: Uint8Array) => void = (chunk) => { process.stderr.write(chunk); },
  drainMs = STDERR_DRAIN_MS
): Promise<void> {
  if (!(stream instanceof ReadableStream)) return Promise.resolve();
  const reader = (stream as ReadableStream<Uint8Array>).getReader();
  let finished = false;
  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value !== undefined) write(value);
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
    if (!finished) await reader.cancel().catch(() => {});
  };
  void exited.then(stop, stop);
  return pump;
}
