/**
 * Waits for a child's exit that end although the child does not. A timeout
 * that only sends SIGKILL is not a bound: a process in an uninterruptible
 * system call does not exit on it, and a pipe another process still holds
 * does not close. Each wait here therefore ends by its own timer.
 */
import { internalBoundMs } from "./throttle.js";

/** How long a killed child is given to be reaped, before `internalBoundMs`
 * scales it for a codemux at background priority. */
export const EXIT_GIVE_UP_MS = 5_000;

export interface BoundedExit<T> {
  /** The child's exit, or `unsettled` when it did not come in time after `killed`. */
  exited: Promise<T>;
  /** Called right after a SIGKILL was sent: starts the clock, once. */
  killed(giveUpMs?: number): void;
}

/** `exited`, bounded from the moment `killed` is called. Before that the
 * wait has no bound of its own: the child may run. When the bound ends the
 * wait, `child` is unreferenced: a child that is still there must not keep
 * codemux from exiting. */
export function boundedExit<T>(exited: Promise<T>, unsettled: () => T, child: { unref?(): void }): BoundedExit<T> {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let giveUp: (value: T) => void = () => {};
  const abandoned = new Promise<T>((resolve) => { giveUp = resolve; });
  const end = (): void => { settled = true; clearTimeout(timer); };
  exited.then(end, end);
  return {
    exited: Promise.race([exited, abandoned]),
    killed(giveUpMs = internalBoundMs(EXIT_GIVE_UP_MS)) {
      if (settled || timer !== undefined) return;
      timer = setTimeout(() => { child.unref?.(); giveUp(unsettled()); }, giveUpMs);
    },
  };
}

/** What `readBoundedOutput` needs of a spawned child. */
export interface OutputChild {
  stdout: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(signal: "SIGKILL"): void;
  unref?(): void;
}

/** A short-lived child's whole output and exit code, or null when they did
 * not both come within `boundMs`, or the read failed. In both cases the child
 * is killed and the answer is null at once: neither its exit nor the end of
 * its output is waited for, and neither keeps codemux from exiting. */
export async function readBoundedOutput(child: OutputChild, boundMs: number): Promise<{ stdout: string; exitCode: number } | null> {
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  const readText = async (): Promise<string> => {
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      text += decoder.decode(value, { stream: true });
    }
  };
  const stop = (): void => {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
    // A child that ignores the kill must not keep codemux from exiting.
    child.unref?.();
    // The pending read keeps codemux running for as long as any process
    // holds the pipe, the child's own children included.
    reader.cancel().catch(() => {});
  };
  const read = Promise.all([readText(), child.exited])
    // A failed read says nothing about the child, which can still run.
    .then(([stdout, exitCode]) => ({ stdout, exitCode }), () => { stop(); return null; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => { stop(); resolve(null); }, boundMs);
  });
  try { return await Promise.race([read, late]); } finally { clearTimeout(timer); }
}
