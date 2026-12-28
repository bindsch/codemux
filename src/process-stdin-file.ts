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
  stdoutSink?: { start?: unknown };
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

/** Refuse an input the file cannot carry: a block that repeats, or one a
 * protocol sink delivers itself after the spawn (it may withhold it). */
export function assertFileCarrierServes(options: StdinCarrierOptions): void {
  if (options.stdinRepeats === true) throw new Error("a repeating stdin block cannot ride the file carrier");
  if (options.stdoutSink?.start) throw new Error("the file carrier cannot hold back an input a protocol sink delivers");
}

/**
 * Run `spawn` with the stdin its options ask for. The file carrier's
 * descriptor is closed when `spawn` returns or throws: the child holds its
 * own copy by then, so codemux keeps nothing open for the run's lifetime.
 *
 * With the file carrier nothing is written to the child after the spawn.
 */
export function withSpawnStdin<T>(options: StdinCarrierOptions, spawn: (stdin: SpawnStdin) => T): T {
  if (options.stdinFile !== true || options.stdinInput == null) {
    return spawn(options.stdinInput != null || Boolean(options.stdoutSink?.start) ? "pipe" : "ignore");
  }
  assertFileCarrierServes(options);
  const descriptor = openUnnamedInputFile(options.stdinInput);
  try {
    return spawn(descriptor);
  } finally {
    closeSync(descriptor);
  }
}
