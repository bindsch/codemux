import { dlopen, read, type Pointer } from "bun:ffi";

const LOCK_EX = 2;
const LOCK_NB = 4;
const WOULD_BLOCK = process.platform === "darwin" ? 35 : 11;
const INTERRUPTED = 4;

/** glibc names its C library libc.so.6; musl (Alpine) answers "libc.so". */
export const LINUX_LIBC_NAMES = ["libc.so.6", "libc.so"] as const;

/** The first library `open` loads, in order; the last error when none does. */
export function firstLoadable<A, T>(names: readonly string[], open: (name: string, argument: A) => T, argument: A): T {
  let failure: unknown = new Error("no library names given");
  for (const name of names) {
    try {
      return open(name, argument);
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

let native: ReturnType<typeof loadNative> | undefined;
function loadNative() {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw new Error("advisory file locks require macOS or Linux flock");
  }
  const symbols = {
    flock: { args: ["int", "int"], returns: "int" },
    [process.platform === "darwin" ? "__error" : "__errno_location"]: { args: [], returns: "ptr" },
  } as const;
  if (process.platform === "darwin") return dlopen("/usr/lib/libSystem.B.dylib", symbols);
  return firstLoadable(LINUX_LIBC_NAMES, dlopen, symbols);
}

/** One non-blocking attempt at an exclusive flock on `fd`: true when this
 * descriptor now owns the lock, false when another open file description
 * holds it. Any other failure throws with its errno. The kernel drops the
 * lock when the last copy of the descriptor closes, so a crashed owner
 * never leaves a stale lock. */
export function tryExclusiveFlock(fd: number): boolean {
  const api = native ??= loadNative();
  if (api.symbols.flock(fd, LOCK_EX | LOCK_NB) === 0) return true;
  // EWOULDBLOCK differs across the supported kernels. errno is read in a
  // second FFI call, and the runtime may reset it in between, so an
  // unexpected value gets one more attempt before it counts as a failure.
  const errnoAt = api.symbols[process.platform === "darwin" ? "__error" : "__errno_location"]!;
  let errno = read.i32(errnoAt() as Pointer);
  if (errno !== WOULD_BLOCK && errno !== INTERRUPTED) {
    if (api.symbols.flock(fd, LOCK_EX | LOCK_NB) === 0) return true;
    errno = read.i32(errnoAt() as Pointer);
    if (errno !== WOULD_BLOCK && errno !== INTERRUPTED) throw new Error(`flock failed (errno ${errno})`);
  }
  return false;
}
