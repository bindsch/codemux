/**
 * Codemux's own internal time bounds, scaled when codemux itself runs
 * throttled.
 *
 * A host policy can move a process to the macOS background band (scheduling
 * priority 4: efficiency cores only, throttled disk I/O). Under it a
 * `/bin/ps -A` that takes 31 ms took 3 to 8 s, and a `--version` that takes
 * 0.3 s did not finish in 30 s (measured 2026-12-24). A bound sized for a
 * normal process then reports a slow machine as a broken harness.
 *
 * Every internal bound goes through `internalBoundMs`: it returns the value
 * unchanged for a normal process and multiplied by the factor for a
 * throttled one. The caller's own `--timeout` never goes through it.
 *
 * The priority is read with `proc_pidinfo(PROC_PIDTASKINFO)`, which costs
 * about 0.02 ms and starts no process. `getpriority` and `os.getPriority`
 * do not show the background band (both read 0 before and after the move);
 * `pti_priority` matches the PRI column of `ps` (31, then 4).
 *
 * The size of `proc_taskinfo` and the offset of `pti_priority` were checked
 * on macOS 27.3 only. A reading is therefore used only when the call
 * returned exactly that size and the value is a priority a darwin process
 * can have (1 to 127). Anything else is "unknown": no scaling, no notice.
 * A layout with another field at that offset that happens to hold 1 to 4
 * would still read as throttled; `CODEMUX_THROTTLE_FACTOR=off` covers it.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { dlopen, FFIType, ptr } from "bun:ffi";

/** Sets the factor (a number from 1 to 100), or turns scaling off (`off`,
 * `0` or `1`). Unset or unreadable: the default factor. */
export const THROTTLE_FACTOR_ENV = "CODEMUX_THROTTLE_FACTOR";

/** The default multiplier of every internal bound for a throttled process. */
export const DEFAULT_THROTTLE_FACTOR = 4;

export const MAX_THROTTLE_FACTOR = 100;

/** The highest scheduling priority of the darwin background band. */
export const DARWIN_BACKGROUND_PRIORITY = 4;

/** The range a darwin scheduling priority lies in. A reading outside it
 * did not come from the priority field. */
export const MIN_PLAUSIBLE_PRIORITY = 1;
export const MAX_PLAUSIBLE_PRIORITY = 127;

const PROC_PIDTASKINFO = 4;
export const PROC_TASKINFO_SIZE = 96;
const PTI_PRIORITY_OFFSET = 92;

/** Whether a value can be a darwin scheduling priority. */
export const plausiblePriority = (value: number): boolean =>
  Number.isInteger(value) && value >= MIN_PLAUSIBLE_PRIORITY && value <= MAX_PLAUSIBLE_PRIORITY;

/** The priority in a `proc_taskinfo` buffer, or null when the reading
 * cannot be trusted: the call did not return the size this code expects
 * (an error, or another struct layout), or the value is not a priority. */
export function priorityFromTaskInfo(written: number, buffer: Uint8Array): number | null {
  if (written !== PROC_TASKINFO_SIZE || buffer.byteLength < PROC_TASKINFO_SIZE) return null;
  const value = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).getInt32(PTI_PRIORITY_OFFSET, true);
  return plausiblePriority(value) ? value : null;
}

type ProcPidInfo = (pid: number, flavor: number, arg: bigint, buffer: unknown, size: number) => number;
let procPidInfo: ProcPidInfo | null | undefined;

/** This process's scheduling priority on darwin, or null where it cannot be
 * read (another platform, a library that does not load, a reading that
 * `priorityFromTaskInfo` rejects). Never throws. */
export function readOwnPriority(platform: NodeJS.Platform = process.platform): number | null {
  if (platform !== "darwin") return null;
  try {
    if (procPidInfo === undefined) {
      // By absolute path: a bare name is also searched in the working
      // directory, so a project could supply the library codemux runs.
      procPidInfo = dlopen("/usr/lib/libSystem.B.dylib", {
        proc_pidinfo: {
          args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
          returns: FFIType.i32,
        },
      }).symbols.proc_pidinfo as unknown as ProcPidInfo;
    }
    if (procPidInfo === null) return null;
    const buffer = new Uint8Array(PROC_TASKINFO_SIZE);
    const written = procPidInfo(process.pid, PROC_PIDTASKINFO, 0n, ptr(buffer), PROC_TASKINFO_SIZE);
    return priorityFromTaskInfo(written, buffer);
  } catch {
    procPidInfo = null;
    return null;
  }
}

/** The factor the environment asks for: 1 when scaling is off, the default
 * when the variable is unset or not a number from 1 to 100. */
export function throttleFactorFrom(environment: NodeJS.ProcessEnv): number {
  const raw = environment[THROTTLE_FACTOR_ENV]?.trim().toLowerCase();
  if (raw === undefined || raw === "") return DEFAULT_THROTTLE_FACTOR;
  if (raw === "off" || raw === "0") return 1;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 1 || value > MAX_THROTTLE_FACTOR) return DEFAULT_THROTTLE_FACTOR;
  return value;
}

export interface ThrottleHost {
  readPriority(): number | null;
  environment: NodeJS.ProcessEnv;
  report(line: string): void;
}

export interface Throttle {
  /** The multiplier in force now: 1 for a normal process. */
  factor(): number;
  /** An internal bound in milliseconds, scaled when throttled. */
  boundMs(ms: number): number;
  /** The bounds of one wait, all scaled by one reading of the factor. */
  boundsMs<T extends readonly number[]>(...ms: T): { [K in keyof T]: number };
  /** Forgets that background priority was seen. For tests. */
  forget(): void;
}

/** One throttle state. Once the background band is seen it stays in force
 * for the life of the process: a bound must not shrink between a wait's
 * start and its end. Until then every call reads the priority again,
 * because the move can come after the process started. So two calls can
 * differ: a wait that uses a bound twice, or two bounds together, reads
 * them once (one `boundMs` kept in a constant, or one `boundsMs`). */
export function createThrottle(host: ThrottleHost): Throttle {
  let throttledAt: number | null = null;
  const factor = (): number => {
    const configured = throttleFactorFrom(host.environment);
    if (configured === 1) return 1;
    if (throttledAt === null) {
      const priority = host.readPriority();
      // An implausible reading is unknown, not throttled: no scaling, no notice.
      if (priority === null || !plausiblePriority(priority) || priority > DARWIN_BACKGROUND_PRIORITY) return 1;
      throttledAt = priority;
      host.report(
        `codemux: this process runs at background priority (PRI ${priority}), so codemux's ` +
          `internal time bounds are multiplied by ${configured}. --timeout is unchanged. ` +
          `${THROTTLE_FACTOR_ENV}=<n> sets the factor; ${THROTTLE_FACTOR_ENV}=off turns this off.`
      );
    }
    return configured;
  };
  return {
    factor,
    forget: () => { throttledAt = null; },
    boundMs: (ms) => scaleBound(ms, factor()),
    boundsMs: (...ms) => {
      const scale = factor();
      return ms.map((value) => scaleBound(value, scale)) as never;
    },
  };
}

/** The process-wide state; tests replace its members. */
export const throttleHost: ThrottleHost = {
  readPriority: () => readOwnPriority(),
  get environment() {
    return process.env;
  },
  report: (line) => console.error(line),
};

const processThrottle = createThrottle(throttleHost);

/** A test that moves this process to a stand-in background priority calls
 * this at its end; otherwise every later bound in the process is scaled. */
export const forgetThrottleForTests = (): void => processThrottle.forget();

/** The reading an operation holds (`withOneThrottleReading`). It follows the
 * operation through its awaits and into the timers it starts. */
const heldReading = new AsyncLocalStorage<number>();
const factorNow = (): number => heldReading.getStore() ?? processThrottle.factor();
const scaleBound = (ms: number, factor: number): number => (factor === 1 ? ms : Math.ceil(ms * factor));

/** Runs `operation` on one reading of the factor: every bound read inside it,
 * at any depth and after any await, is scaled the same. For an operation
 * whose own bound must cover waits that other modules read for themselves
 * (the quota recheck's reserve and the query it sets the reserve aside for).
 * An operation inside another keeps the outer one's reading. Not for a run:
 * a run outlives the reading's use, and its waits read afresh. */
export const withOneThrottleReading = <T>(operation: () => T): T => heldReading.run(factorNow(), operation);

/** The reading in force now, kept: runs a function on it later. */
export const captureThrottleReading = (): (<T>(operation: () => T) => T) => {
  const factor = factorNow();
  return (operation) => heldReading.run(factor, operation);
};

/** An internal bound in milliseconds: unchanged for a normal process,
 * multiplied by the factor for a throttled one. The one way a call site
 * reads an internal time bound. */
export const internalBoundMs = (ms: number): number => scaleBound(ms, factorNow());

/** The bounds one wait uses together, scaled by one reading of the factor.
 * Two separate `internalBoundMs` calls can straddle the move to background
 * priority and return one bound scaled and the other not. */
export const internalBoundsMs = <T extends readonly number[]>(...ms: T): { [K in keyof T]: number } => {
  const factor = factorNow();
  return ms.map((value) => scaleBound(value, factor)) as never;
};

/** What a function that scales several bounds takes in place of
 * `internalBoundsMs`; tests pass the `boundsMs` of their own throttle. */
export type BoundsReader = Throttle["boundsMs"];

/** The same for a bound kept in seconds. */
export const internalBoundSeconds = (seconds: number): number => {
  const scale = factorNow();
  return scale === 1 ? seconds : Math.ceil(seconds * scale);
};

/** The multiplier in force now, for a message that names a scaled bound. */
export const throttleFactor = (): number => factorNow();
