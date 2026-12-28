// The stdin carrier of one captured run (src/process-runner.ts).
//
// A run can ask for three carriers:
// - the file (`stdinFile`, src/process-stdin-file.ts): an unnamed regular
//   file that holds `stdinInput`. The child can read it from the moment it
//   starts, and nothing is written after the spawn. So it serves a single
//   write only, and only a run without a protocol sink that writes
//   (`stdoutSink.start`): such a sink decides after the spawn whether the
//   input is delivered (Cline's experiment run withholds the prompt when
//   its relay has already failed).
// - the FIFO (`stdinFifo`, src/process-stdin-fifo.ts): a real pipe codemux
//   writes to. It is used when the file does not serve the run and the run
//   has something to write (an input, or a protocol sink that writes).
// - Bun's own pipe (a socket pair), or no stdin, otherwise.
//
// An input that asks for the file, cannot use it, and has no FIFO is
// refused: the adapter asked for the file because its harness does not read
// a socket.
//
// An adapter may ask for both the file and the FIFO (Cline): the file
// carries the one-shot prompt and the FIFO carries every other launch.
import { assertFileCarrierServes, withSpawnStdin, type SpawnStdin, type StdinCarrierOptions } from "./process-stdin-file.js";
import { openFifoStdin, type FifoStdin } from "./process-stdin-fifo.js";
import type { RepeatingStdinSink } from "./process-stdin-repeat.js";

export interface RunStdinOptions extends StdinCarrierOptions {
  /** The adapter's `stdinNeedsPipe`: a FIFO stdin (process-stdin-fifo.ts). */
  stdinFifo?: boolean;
}

export type RunChild = Bun.Subprocess<SpawnStdin, "pipe", "pipe">;

export interface SpawnedRun {
  proc: RunChild;
  /** Where the runner writes the child's input: the FIFO's write end, Bun's
   * pipe, or undefined when the file carries the input or stdin is ignored. */
  sink: RepeatingStdinSink | undefined;
  /** Close what the carrier still holds without writing: a step after the
   * spawn failed and the run never starts. Safe after a normal spawn. */
  abandon(): void;
}

/** Which carrier the options select; see the rule at the top of this file.
 * Throws for a combination no carrier serves. */
export function runStdinCarrier(options: RunStdinOptions): "file" | "fifo" | "pipe" | "ignore" {
  const hasInput = options.stdinInput != null;
  const sinkWrites = Boolean(options.stdoutSink?.start);
  const wantsFile = options.stdinFile === true && hasInput;
  if (wantsFile && options.stdinRepeats !== true && !sinkWrites) return "file";
  if (!hasInput && !sinkWrites) return "ignore";
  if (options.stdinFifo === true) return "fifo";
  if (wantsFile) assertFileCarrierServes(options);
  return "pipe";
}

/** Spawn the child with the carrier its options select. A FIFO is abandoned
 * when the spawn throws; its read end is closed once the child holds its
 * own copy, and the child's exit ends any write still pending. */
export function spawnWithRunStdin(
  options: RunStdinOptions,
  spawn: (stdin: SpawnStdin) => RunChild,
  openFifo: () => FifoStdin = openFifoStdin
): SpawnedRun {
  if (runStdinCarrier(options) === "fifo") {
    const fifo = openFifo();
    let proc: RunChild;
    try {
      proc = spawn(fifo.readFd);
    } catch (error) {
      fifo.abandon();
      throw error;
    }
    fifo.closeReadEnd();
    void proc.exited.then(() => fifo.readerExited());
    return { proc, sink: fifo.sink, abandon: () => fifo.abandon() };
  }
  const proc = withSpawnStdin(options, spawn);
  const pipe = typeof proc.stdin === "object" && proc.stdin !== null ? proc.stdin : undefined;
  return { proc, sink: pipe, abandon: () => {} };
}
