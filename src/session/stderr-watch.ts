/**
 * The session child's stderr, when a stop rule has to read it
 * (src/process-stderr-stop.ts). Every byte is still passed through to
 * codemux's stderr as it arrives, as the inherited descriptor delivered
 * it; the rule is shown the decoded text line by line (stderrStopScanner).
 */
import { stderrStopScanner, type StderrStopRule } from "../process-stderr-stop.js";

/** The process hook for a rule; an absent rule keeps stderr inherited.
 * `onStderr` takes each newly decoded piece of stderr, in order. */
export function sessionStderrStop(
  rule: StderrStopRule | undefined,
  onStop: (reason: string) => void
): { onStderr?: (added: string) => void } {
  if (rule === undefined) return {};
  const scan = stderrStopScanner(rule);
  let stopped = false;
  return {
    onStderr: (added) => {
      if (stopped) return;
      const reason = scan(added);
      if (reason === null) return;
      stopped = true;
      onStop(reason);
    },
  };
}

const writeToOwnStderr = (bytes: Uint8Array): void => { process.stderr.write(bytes); };

/**
 * Pass the stream through and hand each decoded piece to the watcher.
 *
 * The read runs to the stream's end, so what the harness wrote last,
 * right before it exited, is passed through too. The session's end path
 * waits for this promise (SessionProcess.settled), as it waits for stdout.
 * `giveUp` is that path's bound on both reads: it settles a moment after
 * the tree was killed, and only then is the reader canceled, so a
 * descendant out of reach that keeps the pipe open cannot hold codemux.
 *
 * The read never stops while the child can still write. A watcher that
 * throws is not called again. After a write to codemux's stderr throws,
 * that chunk is lost and the next chunk's write is still attempted. In both
 * cases the stream is still drained, because a child whose stderr pipe is
 * full blocks. Each kind of failure is reported once on codemux's stderr.
 * Never rejects.
 */
export async function passStderrThrough(
  stream: ReadableStream<Uint8Array>,
  watch: (added: string) => void,
  giveUp: Promise<unknown>,
  write: (bytes: Uint8Array) => void = writeToOwnStderr
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  const cancel = (): void => { reader.cancel().catch(() => {}); };
  giveUp.then(cancel, cancel);
  let watching = true;
  let writeFailureReported = false;
  const report = (what: string, error: unknown): void => {
    try {
      process.stderr.write(`codemux: ${what}: ${error instanceof Error ? error.message : String(error)}\n`);
    } catch { /* codemux's own stderr is gone; the drain continues */ }
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      try { write(value); }
      catch (error) {
        if (!writeFailureReported) report("could not pass the harness's stderr through", error);
        writeFailureReported = true;
      }
      if (!watching) continue;
      try { watch(decoder.decode(value, { stream: true })); }
      catch (error) {
        watching = false;
        report("internal error in the session's stderr stop rule, which is off from here on", error);
      }
    }
  } catch {
    // The stream itself failed: nothing more can be read from it.
  } finally {
    reader.releaseLock();
  }
}
