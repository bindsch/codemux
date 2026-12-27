// An anonymous pipe from pipe(2), for a child's stdin on macOS.
//
// A named FIFO does not work there for a harness that reads stdin through
// an event loop: after the last writer closes, macOS reports the end of a
// named FIFO to a blocking read only. kqueue and poll never signal it, so
// Node and Bun (Cline is a Node program) wait for input forever. Seen on
// macOS 27.3 and on the GitHub macOS runner on 2026-12-26: `cat` on the
// FIFO ended, `node` and `bun` did not. An anonymous pipe reports its end
// to kqueue, and fstat still calls it a FIFO, which is what Cline checks.
// Bun has no call that returns the two descriptors of a pipe, so this
// calls the C library.
import { dlopen, FFIType } from "bun:ffi";

export interface PipeEnds {
  readonly readFd: number;
  readonly writeFd: number;
}

type PipeCall = (descriptors: Int32Array) => number;
let pipeCall: PipeCall | null | undefined;

function loadPipeCall(): PipeCall | null {
  if (pipeCall !== undefined) return pipeCall;
  try {
    const library = dlopen("/usr/lib/libSystem.B.dylib", { pipe: { args: [FFIType.ptr], returns: FFIType.i32 } });
    pipeCall = (descriptors) => library.symbols.pipe(descriptors);
  } catch {
    pipeCall = null;
  }
  return pipeCall;
}

/** Both ends of a new anonymous pipe on macOS. Null on another platform,
 * where the caller uses a named FIFO, and null on macOS when the C
 * library call is not available, where the caller refuses the run
 * (openFifoStdin). Neither descriptor is marked close-on-exec: Bun
 * starts every child on macOS with only the descriptors the spawn names,
 * so no other child holds the write end open (tests/process-stdin-fifo.test.ts
 * checks that). */
export function openAnonymousPipe(platform: NodeJS.Platform = process.platform): PipeEnds | null {
  if (platform !== "darwin") return null;
  const call = loadPipeCall();
  if (call === null) return null;
  const descriptors = new Int32Array(2);
  if (call(descriptors) !== 0) return null;
  return { readFd: descriptors[0]!, writeFd: descriptors[1]! };
}
