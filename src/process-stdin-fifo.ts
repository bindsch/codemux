// A child's stdin as a real pipe. `Bun.spawn({ stdin: "pipe" })` hands the
// child one end of a socket pair. A harness that reads piped input only
// when descriptor 0 is a FIFO or a regular file ignores a socket: Cline
// 3.0.74 tests `fstat(0).isFIFO() || isFile()` before it reads stdin, and
// with a socket it runs on the argv prompt alone and ends with "prompt
// cannot be empty". A shell pipeline gives a FIFO, so this module gives
// the same thing: a named FIFO, opened at both ends and unlinked before
// the child starts.
import { closeSync, constants, existsSync, fstatSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveTrustedExecutable } from "./executable-security.js";
import { spawnSyncGuarded } from "./guarded-spawn.js";
import type { RepeatingStdinSink } from "./process-stdin-repeat.js";

/** Where mkfifo is on macOS and on Linux systems with the usual layout. */
export const SYSTEM_MKFIFO: readonly string[] = ["/usr/bin/mkfifo", "/bin/mkfifo"];

/** The mkfifo to run: a system path when one exists, else the one PATH
 * names, which must pass the same trust check as a harness binary. NixOS
 * and Guix have no /usr/bin/mkfifo; theirs is found through PATH. */
export function resolveMkfifo(system: readonly string[] = SYSTEM_MKFIFO, pathEnv: string = process.env.PATH ?? "",
  cwd: string = process.cwd()): string {
  const fixed = system.find((path) => existsSync(path));
  if (fixed !== undefined) return fixed;
  const found = Bun.which("mkfifo", { PATH: pathEnv });
  if (found === null) throw new Error(`could not create the stdin pipe: no mkfifo in ${system.join(", ")} or on PATH`);
  return resolveTrustedExecutable(found, "mkfifo", cwd);
}

export interface FifoStdin {
  /** The read end, for the child's descriptor 0. */
  readonly readFd: number;
  /** The write end, with the write/end surface of a Bun subprocess stdin. */
  readonly sink: RepeatingStdinSink;
  /** Close this process's copy of the read end, after the spawn or when
   * the spawn failed. Safe to call twice. */
  closeReadEnd(): void;
  /** Close both ends without writing: the spawn never happened. */
  abandon(): void;
  /** The child has exited. A write still pending shortly afterwards can
   * never be delivered: it is rejected with EPIPE and the write end is
   * closed. Linux reports that case itself; on macOS a pending FIFO write
   * stays pending after the last reader has gone, and the run would
   * report success with the prompt undelivered. */
  readerExited(graceMs?: number): void;
}

/** How long a write may still settle after the child's exit. */
export const READER_EXIT_GRACE_MS = 250;

/** Create a FIFO in a private directory and open both ends. The name is
 * removed before this returns, so nothing else can open the pipe and
 * nothing is left on disk. Throws when the platform has no mkfifo. */
export function openFifoStdin(directory: string = tmpdir(), mkfifo: string = resolveMkfifo()): FifoStdin {
  const holder = mkdtempSync(join(directory, "codemux-stdin-"));
  const path = join(holder, "in");
  let writeFd: number | null = null;
  let readFd: number | null = null;
  let bootstrapFd: number | null = null;
  try {
    const made = spawnSyncGuarded([mkfifo, "-m", "600", path], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    if (made.exitCode !== 0) {
      throw new Error(`could not create the stdin pipe: mkfifo exited ${made.exitCode}: ${made.stderr.toString().trim()}`);
    }
    // Opening a FIFO for writing alone blocks until a reader exists, so a
    // non-blocking reader is opened first and closed again below. The
    // write end is write-only: a descriptor that could also read would
    // count as a reader, and a child that exits before it drains a large
    // prompt would never surface as EPIPE (review of 2026-12-09).
    // Non-blocking, so a child that never reads cannot stall this
    // process's event loop behind a full pipe.
    bootstrapFd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    writeFd = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK);
    // A separate open file description for the child: blocking reads.
    readFd = openSync(path, constants.O_RDONLY);
    closeSync(bootstrapFd);
    bootstrapFd = null;
    if (!fstatSync(readFd).isFIFO()) throw new Error("the stdin pipe is not a FIFO");
  } catch (error) {
    if (bootstrapFd !== null) closeSync(bootstrapFd);
    if (writeFd !== null) closeSync(writeFd);
    if (readFd !== null) closeSync(readFd);
    rmSync(holder, { recursive: true, force: true });
    throw error;
  }
  rmSync(holder, { recursive: true, force: true });
  const writer = Bun.file(writeFd).writer();
  let readOpen = true;
  const closeReadEnd = (): void => {
    if (!readOpen) return;
    readOpen = false;
    closeSync(readFd!);
  };
  // The write end is closed once. Two paths reach the close (the end of
  // the sink, and a reader that exited with a write pending), and both can
  // run for one pipe. A second close would name a descriptor number that
  // another open in this process may have taken since (review 15).
  let writeOpen = true;
  const closeWriteEnd = (): void => {
    if (!writeOpen) return;
    writeOpen = false;
    try { closeSync(writeFd!); } catch { /* the descriptor is gone either way */ }
  };
  // Writes that have not settled, each with the function that rejects it.
  const pending = new Set<(error: Error) => void>();
  const tracked = <T>(value: T): T => {
    if (!(value instanceof Promise)) return value;
    return new Promise((resolve, reject) => {
      pending.add(reject);
      value.then((result) => { pending.delete(reject); resolve(result); },
        // A failed write ends the sink: nothing after it can be delivered.
        (error) => { pending.delete(reject); dead = true; reject(error); });
    }) as T;
  };
  let ended = false;
  let dead = false;
  const readerExited = (graceMs = READER_EXIT_GRACE_MS): void => {
    setTimeout(() => {
      // Nothing pending: the write end is closed all the same, or an early
      // exit would leak one descriptor per run.
      if (pending.size === 0) {
        // The sink's own end flushes and closes the descriptor.
        try { void Promise.resolve(end()).catch(() => {}); } catch { /* already ended */ }
        dead = true;
        return;
      }
      const error = Object.assign(new Error("EPIPE: broken pipe, write"), { code: "EPIPE", syscall: "write" });
      for (const reject of [...pending]) reject(error);
      pending.clear();
      dead = true;
      closeWriteEnd();
    }, graceMs);
  };
  const end = (): unknown => {
    if (ended) return false;
    ended = true;
    // The sink flushes but does not own a numeric descriptor: the write
    // end is closed here, after the flush, and that is the child's EOF.
    const close = closeWriteEnd;
    let flushed: unknown;
    try { flushed = writer.end(); }
    catch (error) { close(); throw error; }
    if (flushed instanceof Promise) {
      return tracked(flushed).then((value) => { close(); return value; }, (error) => { close(); throw error; });
    }
    close();
    return flushed;
  };
  return {
    readFd,
    sink: {
      write: (text: string) => ended || dead ? false : tracked(writer.write(text)),
      end,
    },
    closeReadEnd,
    // Nobody reads the outcome of an abandoned pipe's last flush: a flush
    // that fails (the reader is gone) must not be an unhandled rejection.
    abandon: () => { closeReadEnd(); try { void Promise.resolve(end()).catch(() => {}); } catch { /* the flush failed at once */ } },
    readerExited,
  };
}
