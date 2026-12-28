// The file carrier for a captured run's stdin (src/process-runner.ts).
//
// Bun gives a child a socket pair for `stdin: "pipe"`. Cline 3.0.77 reads
// its prompt from stdin only when fstat(0) is a FIFO or a regular file
// (installed cli-darwin-arm64 3.0.77 binary, read 2026-12-25:
// `if(process.stdin.isTTY)return!1;try{let o=fstatSync(0);return
// o.isFIFO()||o.isFile()}catch{return!1}`), so on a socket it ran
// codemux's blank placeholder argument and answered "prompt cannot be
// empty". Cline 3.0.74 read any stdin that is not a terminal, so a regular
// file serves both.
//
// The carrier writes the input to a file (mode 0600) in a directory of its
// own (mode 0700), both modes stated whatever the caller's umask is. It
// opens the file for reading and removes the directory before
// the child is spawned. The child's stdin is that open descriptor: a
// regular file with no name left on disk. Nothing is left to remove on a
// later exit path (a timeout, a signal, a kill of codemux), and a sandboxed
// child needs no path grant, because it inherits the descriptor and opens
// nothing. The input never appears in argv.

import { chmodSync, closeSync, fchmodSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type SpawnStdin = "pipe" | "ignore" | number;

export interface StdinCarrierOptions {
  stdinInput?: string | null;
  stdinRepeats?: boolean;
  /** The adapter's `stdinFromFile`: the child's stdin is a regular file
   * that holds `stdinInput`, not a pipe codemux writes to. */
  stdinFile?: boolean;
  /** `beforeFileInput` is a protocol sink's own check that the input may be
   * delivered; it throws when it may not. */
  stdoutSink?: { start?: unknown; beforeFileInput?(): void };
}

/** An open read-only descriptor on an unnamed regular file that holds
 * `input`. The caller closes it once the child has its own copy. */
export function openUnnamedInputFile(input: string, parent: string = tmpdir()): number {
  const directory = mkdtempSync(join(parent, "codemux-stdin-"));
  try {
    chmodSync(directory, 0o700); // a umask can strip the owner's own bits
    const path = join(directory, "input");
    const writer = openSync(path, "wx", 0o600);
    try {
      fchmodSync(writer, 0o600);
      const bytes = Buffer.from(input, "utf8");
      for (let written = 0; written < bytes.length;) written += writeSync(writer, bytes, written);
    } finally {
      closeSync(writer);
    }
    return openSync(path, "r");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * Run `spawn` with the stdin its options ask for. The file carrier's
 * descriptor is closed when `spawn` returns or throws: the child holds its
 * own copy by then, so codemux keeps nothing open for the run's lifetime.
 *
 * With the file carrier nothing is written to the child after the spawn,
 * so the runner's protocol writer has no pipe (a protocol sink whose only
 * write is this same input, Cline's experiment run, is served by the file).
 * The child can read the file from its first moment, so such a sink cannot
 * withhold the input in its `start`. It decides here, before the file exists,
 * and a refusal ends the run without a child. No other code of this process
 * runs between that check and `start`: the spawn is synchronous.
 */
export function withSpawnStdin<T>(options: StdinCarrierOptions, spawn: (stdin: SpawnStdin) => T): T {
  if (options.stdinFile !== true || options.stdinInput == null) {
    return spawn(options.stdinInput != null || Boolean(options.stdoutSink?.start) ? "pipe" : "ignore");
  }
  if (options.stdinRepeats === true) throw new Error("a repeating stdin block cannot ride the file carrier");
  if (options.stdoutSink?.start) {
    if (!options.stdoutSink.beforeFileInput) throw new Error("the file carrier needs the protocol sink's check of its input");
    options.stdoutSink.beforeFileInput();
  }
  const descriptor = openUnnamedInputFile(options.stdinInput);
  try {
    return spawn(descriptor);
  } finally {
    closeSync(descriptor);
  }
}
