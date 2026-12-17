import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { accountHome } from "./account-home.js";
import { isAbsolute, join } from "node:path";
import type { BaseAdapter } from "./adapters/base.js";
import { binaryChanged, readBinaryIdentity } from "./harness-compatibility.js";
import { MAX_RUN_SLOTS } from "./config.js";
import { tryExclusiveFlock } from "./flock.js";
import { launchRunRequest, type LaunchOptions } from "./launch.js";
import { TIMEOUT_EXIT_CODE } from "./process-runner.js";
import { emptyUsage } from "./result-envelope/common.js";
import { assertQuotaHeadroomForLaunch } from "./quota-gate.js";
import type { CodemuxResultBlock, QuotaPolicy, RunRequest, RunResult } from "./types.js";
import { UsageRefusalError } from "./validation.js";

/** A per-user cap on concurrent `codemux run` launches on this machine.
 *
 * Every caller that fans out (cmx workflows, scripts, review tools) used to
 * size its concurrency alone, so several at once put 40 agent processes on
 * a laptop (load average 367 on 2026-11-30). A run now takes one of N slot
 * files under an exclusive flock before it launches and keeps it until the
 * launch ends. The kernel releases a flock when its holder dies, so a
 * crashed run never leaves a slot taken. */

export const RUN_SLOTS_ENV = "CODEMUX_RUN_SLOTS";
/** An absolute directory for the slot files instead of the default: a
 * separate pool (tests, a second set of runs with its own cap). */
export const RUN_SLOT_DIR_ENV = "CODEMUX_RUN_SLOT_DIR";
export { MAX_RUN_SLOTS };
const POLL_MS = 500;

/** The effective slot count: `CODEMUX_RUN_SLOTS` when set and not empty
 * (0 or `off` turns the limit off for this caller), else the config's
 * `runSlots`. Null means no limit. Any other value is the caller's mistake
 * and is refused rather than silently ignored. */
export function resolveRunSlots(
  configured: number | false | undefined,
  environment: NodeJS.ProcessEnv = process.env
): number | null {
  const raw = environment[RUN_SLOTS_ENV]?.trim();
  if (raw !== undefined && raw !== "") {
    if (raw === "0" || raw.toLowerCase() === "off") return null;
    // Decimal digits only: Number() would also take 0x10, 1e1 and +3.
    const value = /^[0-9]+$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isInteger(value) || value < 1 || value > MAX_RUN_SLOTS) {
      throw new UsageRefusalError(
        `${RUN_SLOTS_ENV} must be 0, off, or an integer from 1 to ${MAX_RUN_SLOTS}`
      );
    }
    return value;
  }
  return typeof configured === "number" ? configured : null;
}

/** The slot directory: one per user and machine, never under `$HOME`, so
 * a run with a private HOME (hermetic homes, wrappers) shares the user's
 * one pool. On macOS it sits under the account's home from the user
 * database. Elsewhere it sits on local disk in /tmp, not in the home
 * directory: a home shared over NFS would turn the cap into one pool for
 * every host, and a host that lost its mount would keep its slots locked
 * on the server. */
export function runSlotDirectory(
  // From the user database, never from HOME: Bun's os.userInfo().homedir
  // returns HOME, so private homes would each get their own pool.
  home: string | null = process.platform === "darwin" ? accountHome() : null,
  platform: NodeJS.Platform = process.platform,
  uid: number = process.getuid?.() ?? -1,
  runtimeDirectory = `/run/user/${uid}`
): string {
  if (platform === "darwin") {
    if (home === null) throw new Error("the account home could not be read from the user database");
    return join(home, "Library", "Application Support", "codemux", "run-slots");
  }
  // The per-user runtime directory (systemd's, on local tmpfs) when it is
  // ours: no other user can create a name inside it first, as one can in
  // /tmp to deny the cap.
  try {
    const info = lstatSync(runtimeDirectory);
    if (info.isDirectory() && info.uid === uid) return join(runtimeDirectory, "codemux-run-slots");
  } catch {
    // None: /tmp below.
  }
  return `/tmp/codemux-run-slots-${uid}`;
}

/** `CODEMUX_RUN_SLOT_DIR` when it is set to an absolute path, else
 * undefined (the default directory). A relative path is refused: it would
 * give runs in different working directories different pools. Reads only
 * the variable, so an uncapped run looks up nothing else. */
export function slotDirectoryOverride(environment: NodeJS.ProcessEnv): string | undefined {
  const raw = environment[RUN_SLOT_DIR_ENV]?.trim();
  if (raw === undefined || raw === "") return undefined;
  if (!isAbsolute(raw)) throw new UsageRefusalError(`${RUN_SLOT_DIR_ENV} must be an absolute path`);
  return raw;
}

/** Runs `create` with a umask that keeps the owner's bits: under a umask
 * such as 0700, a 0700 directory or 0600 slot file would be created
 * unusable (mode 0000) and every run would fall back to no cap. Node's
 * file calls here are synchronous, so nothing else runs under it. */
function withPrivateUmask<T>(create: () => T): T {
  const previous = process.umask(0o077);
  try {
    return create();
  } finally {
    process.umask(previous);
  }
}

/** `0` or `off`: the caller, usually an agent whose parent holds a slot,
 * is exempt from the cap. */
function isExemptValue(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase();
  return value === "0" || value === "off";
}

export interface RunSlot {
  index: number;
  waitedMs: number;
  /** True when every slot was busy at least once, so the run slept. */
  waited: boolean;
  release(): void;
}

export interface AcquireOptions {
  slots: number;
  directory: string;
  /** False for a directory the caller named (CODEMUX_RUN_SLOT_DIR): one
   * whose mode is not 0700 is refused instead of changed, since it may be
   * a directory the user keeps for something else. */
  repairMode?: boolean;
  /** How long to wait for a free slot; undefined waits without a bound. */
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Called once, when every slot is taken and the run starts waiting. */
  onWait?: (slots: number) => void;
  tryLock?: (fd: number) => boolean;
}

/** Takes a free slot, waiting while all are taken. Returns null when the
 * timeout passes first; the deadline is checked before every attempt but
 * the first, so a late timer never takes a slot after it. The slot stays
 * held until `release()` or process exit. Throws when the slot files
 * cannot be used. */
export async function acquireRunSlot(options: AcquireOptions): Promise<RunSlot | null> {
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const tryLock = options.tryLock ?? tryExclusiveFlock;
  prepareDirectory(options.directory, options.repairMode ?? true);
  const startedAt = now();
  let announced = false;
  for (let attempt = 0; ; attempt += 1) {
    for (let index = 0; index < options.slots; index += 1) {
      // Before every attempt but the very first, the first scan included:
      // a slow scan must not take a later slot after the timeout passed.
      if ((attempt > 0 || index > 0) && options.timeoutMs !== undefined && now() - startedAt >= options.timeoutMs) {
        return null;
      }
      const fd = withPrivateUmask(() => openSlotFile(join(options.directory, `slot-${index}.lock`)));
      let held = false;
      try {
        held = tryLock(fd);
      } finally {
        if (!held) closeSync(fd);
      }
      if (held) {
        const waitedMs = now() - startedAt;
        // A lock that succeeded after the deadline (a slow open or flock)
        // is given back: the run's time is gone, and the very first attempt
        // is the only one allowed past the deadline.
        if ((attempt > 0 || index > 0) && options.timeoutMs !== undefined && waitedMs >= options.timeoutMs) {
          closeSync(fd);
          return null;
        }
        let open = true;
        return {
          index,
          waitedMs,
          waited: attempt > 0,
          release: () => {
            if (open) closeSync(fd);
            open = false;
          },
        };
      }
    }
    if (!announced) {
      options.onWait?.(options.slots);
      announced = true;
    }
    const left = options.timeoutMs === undefined ? POLL_MS : options.timeoutMs - (now() - startedAt);
    await sleep(Math.max(1, Math.min(POLL_MS, left)));
  }
}

/** Opens a slot file without following a link and without blocking on a
 * FIFO, and refuses anything but a regular file. */
function openSlotFile(path: string): number {
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600
  );
  if (!fstatSync(fd).isFile()) {
    closeSync(fd);
    throw new Error(`run slot ${path} is not a regular file`);
  }
  return fd;
}

/** Creates the directory private (0700). One owned by another user is
 * refused: whoever can swap the slot files could hold every slot. One of
 * ours that others may enter or write is made private again when it is
 * the default directory, and refused when the caller named it. */
function prepareDirectory(directory: string, repairMode: boolean): void {
  withPrivateUmask(() => mkdirSync(directory, { recursive: true, mode: 0o700 }));
  const info = lstatSync(directory);
  const ownUid = typeof process.getuid === "function" ? process.getuid() : info.uid;
  if (!info.isDirectory() || info.uid !== ownUid) {
    throw new Error(`run slot directory ${directory} is not a directory this user owns`);
  }
  // Exactly 0700: open to others is unsafe, and missing owner bits (an
  // earlier run under a stripping umask) would make it unusable. chmod by
  // path, since a mode-0000 directory cannot be opened to fchmod it; the
  // directory was just checked to be ours, not a link.
  if ((info.mode & 0o777) === 0o700) return;
  if (!repairMode) {
    throw new Error(`run slot directory ${directory} has mode ${(info.mode & 0o777).toString(8).padStart(4, "0")}, not 0700`);
  }
  chmodSync(directory, 0o700);
}

export interface LaunchSeams {
  acquire?: typeof acquireRunSlot;
  launch?: typeof launchRunRequest;
  environment?: NodeJS.ProcessEnv;
  directory?: string;
  warn?: (line: string) => void;
  now?: () => number;
  /** Runs right before the launch, once the run holds its slot (or knows
   * it needs none), and returns launch options to add (the harness version
   * it checked). `waited` says the run waited for a slot, so the quota
   * checked before the wait may be out of date; `timeoutMs` is the run's
   * time left, which the checks must end within: nothing here cancels
   * them. A throw refuses the launch. */
  preflight?: (info: { waited: boolean; timeoutMs?: number }) => Promise<Partial<LaunchOptions> | void>;
}

/** Records the identity (inode, size, mtime, following links) of each
 * executable now; the function returned says whether any changed or
 * vanished since, or whether `resolveEntry` (the PATH lookup) now finds a
 * different first path than `paths[0]`, as when a new executable appears
 * earlier on PATH. Cheap enough to call after a wait instead of probing
 * the harness's version again, which would need a bound and could fail
 * open. */
export function watchBinaries(paths: readonly string[], resolveEntry?: () => string | null): () => boolean {
  const before = paths.map((path) => [path, readBinaryIdentity(path)] as const);
  // With no path recorded (the harness was missing at the check), a binary
  // found on PATH afterwards is one nobody checked.
  return () => (resolveEntry !== undefined && resolveEntry() !== (paths[0] ?? null)) || before.some(([path, identity]) => {
    // A path that was missing when recorded (removed mid-update) counts
    // as changed once something is there: that binary was never checked.
    const after = readBinaryIdentity(path);
    if (identity === null) return after !== null;
    return after === null || binaryChanged(identity, after);
  });
}

/** The PATH lookup `watchBinaries` repeats after a wait: the first `name`
 * on `path`, or null. */
export function onPath(name: string, path: string): () => string | null {
  return () => Bun.which(name, { PATH: path });
}

/** The quota recheck after a wait for `adapter` (null without a gate): the
 * launch gate again, bounded by the time left. */
export function quotaRecheckFor(
  adapter: Parameters<typeof assertQuotaHeadroomForLaunch>[0],
  policy: QuotaPolicy | null
): ((timeoutMs?: number) => Promise<void>) | null {
  if (policy === null) return null;
  return (timeoutMs) => assertQuotaHeadroomForLaunch(adapter, policy, undefined, { timeoutMs });
}

/** The checks `run` makes after a slot wait, as a launch preflight: the
 * quota recheck (null when the run has no gate) within the time left, then
 * the harness binary, compared last so an update during the quota query is
 * caught too. A run that did not wait skips both. */
export function postWaitChecks(
  agentId: string,
  binaryChanged: () => boolean,
  quotaRecheck: ((timeoutMs?: number) => Promise<void>) | null
): NonNullable<LaunchSeams["preflight"]> {
  return async ({ waited, timeoutMs }) => {
    if (!waited) return;
    if (quotaRecheck !== null) await quotaRecheck(timeoutMs);
    if (binaryChanged()) {
      throw new UsageRefusalError(`the ${agentId} binary changed while this run waited for a run slot; run it again to check the new version`);
    }
  };
}

/** Seconds as given, up to milliseconds: 1.5, 0.1, 30. */
function formatSeconds(ms: number): string {
  return String(Math.round(ms) / 1_000);
}

/** The `--result-json` output of a run that found no slot. No harness ran,
 * so no harness envelope exists; codemux emits its own, with every field
 * of the codemux block (null where no harness reported one) plus the
 * timeout it ran out of. */
export function runSlotTimeoutEnvelope(request: RunRequest, timeoutMs: number | undefined, afterChecks = false): string {
  const codemux: CodemuxResultBlock = {
    agent: request.agent,
    model: request.model ?? null,
    served_model: null,
    model_alias: request.modelAlias ?? null,
    labels: request.labels ?? null,
    usage: emptyUsage(),
    session_id: null,
    recording: null,
    failure_code: afterChecks ? "preflight_timeout" : "run_slot_timeout",
    final_message: null,
    truncated: false,
    timeout_seconds: timeoutMs === undefined ? null : timeoutMs / 1_000,
  };
  return `${JSON.stringify({ is_error: true, result: null, codemux })}\n`;
}

/** `run`'s launch under the cap: takes a slot (none for `--print-sandbox`,
 * which spawns nothing), launches, and frees the slot. The wait counts
 * against the run's timeout: the launch gets only what is left, and a run
 * with nothing left exits 124 without launching, so a caller's own
 * deadline still sees codemux answer first. The caller's request is never
 * modified: a shortened timeout goes on a copy. While it holds a slot, the
 * run exports `CODEMUX_RUN_SLOTS=0` to its agent, so a `codemux run` the
 * agent starts does not wait for the slot its own parent holds. When the
 * slot files cannot be used, the run warns and launches without the cap. */
export async function launchInRunSlot(
  configured: number | false | undefined,
  adapter: BaseAdapter,
  request: RunRequest,
  options: LaunchOptions,
  seams: LaunchSeams = {}
): Promise<RunResult> {
  const {
    acquire = acquireRunSlot,
    launch = launchRunRequest,
    environment = process.env,
    warn = (line: string) => { process.stderr.write(line); },
    // Monotonic: a wall-clock correction must not stretch or cut the wait.
    now = () => performance.now(),
  } = seams;
  // Resolved even for --print-sandbox, which takes no slot, so an invalid
  // CODEMUX_RUN_SLOTS is refused the same way on every run.
  const resolved = resolveRunSlots(configured, environment);
  // Checked before any slot is tried, so a relative CODEMUX_RUN_SLOT_DIR
  // is refused instead of turning into an uncapped launch.
  const override = seams.directory ?? slotDirectoryOverride(environment);
  const slots = options.printSandbox ? null : resolved;
  const preflight = seams.preflight ?? (async () => {});
  if (slots === null) {
    // An exempt run (CODEMUX_RUN_SLOTS=0 inherited from a parent holding a
    // slot) passes the exemption on, so a scrubbing sandbox keeps it for
    // the next level too.
    const exempt = !options.printSandbox && resolved === null && isExemptValue(environment[RUN_SLOTS_ENV]);
    return launch(adapter, request, { ...options, ...(await preflight({ waited: false, timeoutMs: options.timeoutMs })), runSlotHeld: exempt });
  }
  const startedAt = now();
  // `held` marks the launch as holding a slot: launch.ts then gives the
  // agent CODEMUX_RUN_SLOTS=0 in ITS environment, so the agent's nested
  // runs are exempt. Nothing here touches this process's environment,
  // which another launch in the same process reads for its own cap.
  const launchWith = (timeoutMs: number | undefined, held: boolean, added: Partial<LaunchOptions> | void): Promise<RunResult> =>
    launch(
      adapter,
      timeoutMs === options.timeoutMs ? request : { ...request, timeoutMs },
      { ...options, ...added, timeoutMs, runSlotHeld: held }
    );
  // Whole milliseconds, rounded down: the clock is fractional, and the
  // process runner takes only an integer timeout.
  const left = (): number | undefined =>
    options.timeoutMs === undefined ? undefined : Math.floor(options.timeoutMs - (now() - startedAt));
  const timedOut = (afterChecks = false): RunResult => ({
    stdout: request.resultJson ? runSlotTimeoutEnvelope(request, options.timeoutMs, afterChecks) : "",
    stderr: afterChecks
      ? `Error: the checks after the run-slot wait used the rest of the ${formatSeconds(options.timeoutMs ?? 0)} s timeout\n`
      : `Error: no run slot became free within the ${formatSeconds(options.timeoutMs ?? 0)} s timeout\n`,
    exitCode: TIMEOUT_EXIT_CODE,
    success: false,
    timedOut: true,
  });
  let slot: RunSlot | null;
  try {
    slot = await acquire({
      slots,
      // The default is looked up only here, for a capped run; a failed
      // lookup lands in the warning below like any unusable pool.
      directory: override ?? runSlotDirectory(),
      repairMode: override === undefined,
      timeoutMs: options.timeoutMs,
      onWait: (count) => warn(
        `codemux: all ${count} run slots are in use; waiting for one (${RUN_SLOTS_ENV}=0 skips the limit)\n`
      ),
    });
  } catch (error) {
    warn(`codemux: run slots are unavailable (${error instanceof Error ? error.message : String(error)}); launching without the cap\n`);
    // Whatever time the failed attempt took still counts against --timeout,
    // and the failure may have come after a wait, so it counts as one.
    let remaining = left();
    if (remaining !== undefined && remaining <= 0) return timedOut();
    const added = await preflight({ waited: true, timeoutMs: remaining });
    remaining = left();
    if (remaining !== undefined && remaining <= 0) return timedOut(true);
    return launchWith(remaining, false, added);
  }
  if (slot === null) return timedOut();
  try {
    const leftAfterWait = (): number | undefined => options.timeoutMs === undefined
      ? undefined
      : Math.floor(options.timeoutMs - Math.max(slot.waitedMs, now() - startedAt));
    let timeoutMs = slot.waited ? leftAfterWait() : options.timeoutMs;
    if (timeoutMs !== undefined && timeoutMs <= 0) return timedOut();
    // The checks after a wait bound themselves by `timeoutMs` (the quota
    // recheck kills its own query), so they need no race here.
    const added = await preflight({ waited: slot.waited, timeoutMs });
    // Only a run that waited pays for its checks out of --timeout; one that
    // got a slot at once keeps the timeout it had before slots existed.
    if (slot.waited) {
      timeoutMs = leftAfterWait();
      if (timeoutMs !== undefined && timeoutMs <= 0) return timedOut(true);
    }
    return await launchWith(timeoutMs, true, added);
  } finally {
    slot.release();
  }
}
