/**
 * What codemux reads from the macOS kernel and user database through the C
 * library instead of starting `/bin/ps`, `id`, or `dscl`. A `ps -A` took 40 ms
 * on an idle Mac and up to 35 s under background priority, and a launch ran
 * it after every short command; the same data through `sysctl` takes about
 * 2 ms and starts no process.
 *
 * Every reader returns null when it cannot vouch for its answer (another
 * platform, a denied call, an unexpected layout). The caller then runs the
 * system tool, as before.
 */

import { CString, dlopen, ptr, read, type Pointer } from "bun:ffi";

export interface DarwinProcess {
  pid: number;
  ppid: number;
  pgid: number;
  /** Exited and not reaped. */
  zombie: boolean;
  /** When the process started, in microseconds since the epoch. An `exec`
   * keeps it. */
  startUs: number;
}

// sysctl({CTL_KERN, KERN_PROC, KERN_PROC_ALL}) is the call /bin/ps makes. It
// returns an array of `struct kinfo_proc`, whose 64-bit layout is part of the
// kernel's stable interface: ps, top and lsof are compiled against it.
const KERN_PROC_ALL_MIB = [1, 14, 0] as const;
export const KINFO_PROC_SIZE = 648;
const START_SECONDS = 0;
const START_MICROSECONDS = 8;
const STATE = 36;
const PID = 40;
const PPID = 560;
const PGID = 564;
const ZOMBIE_STATE = 5;

// The offsets of `struct passwd` on 64-bit macOS.
const PASSWD_UID = 16;
const PASSWD_DIRECTORY = 48;

function load() {
  // By absolute path: a bare name is also searched in the working directory.
  return dlopen("/usr/lib/libSystem.B.dylib", {
    sysctl: { args: ["ptr", "u32", "ptr", "ptr", "ptr", "u64"], returns: "i32" },
    getpwuid: { args: ["u32"], returns: "ptr" },
  }).symbols;
}
/** The two C functions; a test passes its own. */
export type SystemLibrary = ReturnType<typeof load>;
let library: SystemLibrary | null | undefined;

function systemLibrary(platform: NodeJS.Platform): SystemLibrary | null {
  if (platform !== "darwin") return null;
  if (library === undefined) {
    try { library = load(); } catch { library = null; }
  }
  return library;
}

/** The processes in a `kinfo_proc` array, or null when the bytes are not
 * one: the size is no multiple of the record, or `self` is missing or has
 * another parent than the kernel reports for it, so the offsets are wrong. */
export function parseKinfoProcs(bytes: Uint8Array, self: { pid: number; ppid: number }): DarwinProcess[] | null {
  if (bytes.byteLength === 0 || bytes.byteLength % KINFO_PROC_SIZE !== 0) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const processes: DarwinProcess[] = [];
  let vouched = false;
  for (let at = 0; at < bytes.byteLength; at += KINFO_PROC_SIZE) {
    const entry: DarwinProcess = {
      pid: view.getInt32(at + PID, true),
      ppid: view.getInt32(at + PPID, true),
      pgid: view.getInt32(at + PGID, true),
      zombie: view.getUint8(at + STATE) === ZOMBIE_STATE,
      startUs: Number(view.getBigInt64(at + START_SECONDS, true)) * 1_000_000 + view.getInt32(at + START_MICROSECONDS, true),
    };
    if (entry.pid === self.pid) vouched = entry.ppid === self.ppid && entry.pgid > 0 && entry.startUs > 0;
    processes.push(entry);
  }
  return vouched ? processes : null;
}

/** Every process on this Mac, of every user, or null. */
export function readDarwinProcesses(
  platform: NodeJS.Platform = process.platform, api: SystemLibrary | null = systemLibrary(platform)
): DarwinProcess[] | null {
  if (api === null) return null;
  try {
    const mib = new Int32Array(KERN_PROC_ALL_MIB);
    const length = new BigUint64Array(1);
    // The table can grow between the size question and the read.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (api.sysctl(ptr(mib), mib.length, null, ptr(length), null, 0) !== 0) return null;
      const buffer = new Uint8Array(Number(length[0]) + 64 * KINFO_PROC_SIZE);
      length[0] = BigInt(buffer.byteLength);
      if (api.sysctl(ptr(mib), mib.length, ptr(buffer), ptr(length), null, 0) !== 0) continue;
      return parseKinfoProcs(buffer.subarray(0, Number(length[0])), process);
    }
    return null;
  } catch {
    return null;
  }
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A start time as the token `parsePsOutput` makes of the `lstart` column
 * (UTC, C locale, single spaces). Older codemux versions wrote that token
 * into run directory names and session records, so it must not change. */
export function psStartToken(startUs: number): string {
  const at = new Date(Math.floor(startUs / 1_000_000) * 1_000);
  const clock = [at.getUTCHours(), at.getUTCMinutes(), at.getUTCSeconds()].map((part) => String(part).padStart(2, "0")).join(":");
  return `${DAYS[at.getUTCDay()]} ${MONTHS[at.getUTCMonth()]} ${at.getUTCDate()} ${clock} ${at.getUTCFullYear()}`;
}

/** The home directory the user database holds for `uid`, whatever HOME
 * says, or null. The same record `dscl` prints. */
export function readDarwinAccountHome(
  uid: number, platform: NodeJS.Platform = process.platform, api: SystemLibrary | null = systemLibrary(platform)
): string | null {
  if (api === null) return null;
  try {
    const record = api.getpwuid(uid);
    if (record === null || read.u32(record, PASSWD_UID) !== uid) return null;
    const directory = read.ptr(record, PASSWD_DIRECTORY);
    return directory === 0 ? null : new CString(directory as Pointer).toString() || null;
  } catch {
    return null;
  }
}
