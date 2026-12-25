import { readdirSync, readFileSync } from "node:fs";
import { internalBoundMs } from "./throttle.js";

/**
 * Process enumeration for the runner's tree-scoped termination: which
 * processes exist, who their parents are, which process group each is in,
 * and when each started. The start time is the identity check: a pid seen
 * again with a different start time belongs to a different process, so pid
 * reuse does not mislead the walk (short of the token-resolution caveat on
 * `ProcessEntry.start`).
 */

/** The largest process id a kernel assigns (a 32-bit signed pid_t). */
export const MAX_PID = 0x7fffffff;

/** The owner pid a file names: a decimal in 1..MAX_PID, or null for any
 * other content (empty, not a number, past the ceiling). */
export function parseOwnerPid(text: string): number | null {
  if (!/^[1-9]\d*$/.test(text)) return null;
  const pid = Number(text);
  return Number.isSafeInteger(pid) && pid <= MAX_PID ? pid : null;
}

/** How old an artifact whose owner pid is unreadable must be before a
 * sweeper removes it: longer than any run lasts. An unreadable owner is
 * not proof of a dead run when the run's own child can rewrite the file,
 * so only age removes it (review round 116). */
export const UNREADABLE_OWNER_STALE_MS = 2 * 86_400_000;

/** The one liveness probe for pids read from names or files: a signal-0
 * `process.kill` where success and EPERM mean alive and only ESRCH means
 * gone; any other error on an in-range pid also reads as alive, the
 * conservative answer for a sweeper (it only delays a deletion). A value
 * no kernel assigns is never probed at all: 0 and negatives address
 * process groups — a probe of 0 succeeds for the caller's whole group —
 * and values past MAX_PID are rejected by `process.kill` itself with a
 * non-ESRCH error that would otherwise read as alive. */
export function pidProbeAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_PID) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export interface ProcessEntry {
  ppid: number;
  /** Process group id, so a signal already delivered to a whole group is not
   * delivered to its members a second time. */
  pgid: number;
  /** Opaque start-time token (`ps lstart` text on macOS, one-second
   * resolution; `starttime` clock ticks on Linux). Compared for equality
   * only. A pid reused within the same token resolution would compare
   * equal, which takes a full cycle of the pid space inside a second. */
  start: string;
}

export type ProcessTable = Map<number, ProcessEntry>;

// `/bin/ps -A` takes tens of milliseconds on an idle host and has taken
// more than a second on a Mac running dozens of agent sessions, where a
// one-second bound left the table unread and the tree walk off. The bound
// is what a termination signal can be delayed by at most, since the
// snapshot deliberately precedes the signals (see `signalProcess` in
// process-signal.ts). It is also the bound of every other read: the
// session registry's owner checks and the run directory's owner check.
export const PROCESS_TABLE_TIMEOUT_MS = 5_000;

/** The bound in force: the constant, scaled for a throttled codemux, where
 * `/bin/ps -A` took 3 to 8 s (src/throttle.ts). */
export const processTableBoundMs = (): number => internalBoundMs(PROCESS_TABLE_TIMEOUT_MS);

/** The bound of a read of one process group (`ps -g <pgid>`), far cheaper
 * than the whole table. */
export const PROCESS_GROUP_READ_MS = 1_000;

/** The outcome of `ps -x -o stat= -g <pgid>` as the group's member states:
 * one `stat` text per member (`Z` first for a zombie), an empty list when
 * the group has no member, or null when the read failed and nothing is
 * known. */
export function parseProcessGroupStates(exitCode: number | null, stdout: string): string[] | null {
  const states = stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  // ps exits 1 and prints nothing for a group that has no member.
  if (exitCode === 1 && states.length === 0) return [];
  return exitCode === 0 && states.length > 0 ? states : null;
}

/** The state column of every member of one process group on macOS, of any
 * user and including exited members that are not reaped; null when the
 * read failed or timed out. The read does not block: `signalProcess` calls
 * it on a path where timers (the SIGKILL escalation, the pipe give-up)
 * are pending, and a synchronous read held them for up to its bound. */
export async function readProcessGroupStates(pgid: number): Promise<string[] | null> {
  if (process.platform !== "darwin" || !Number.isInteger(pgid) || pgid <= 0 || pgid > MAX_PID) return null;
  try {
    const ps = Bun.spawn(["/bin/ps", "-x", "-o", "stat=", "-g", String(pgid)], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      env: psEnvironment(process.env),
    });
    return await collectProcessGroupStates(ps, internalBoundMs(PROCESS_GROUP_READ_MS));
  } catch {
    return null;
  }
}

/** The part of the read that `readProcessGroupStates` runs on the spawned
 * `ps`: its output and exit, bounded. A `ps` that outlives the bound is
 * killed and the read is null. Separate so that it is testable on every
 * platform with a stand-in process. */
export async function collectProcessGroupStates(
  ps: { stdout: ReadableStream<Uint8Array>; exited: Promise<number>; kill(signal: "SIGKILL"): void },
  boundMs: number
): Promise<string[] | null> {
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ps.kill("SIGKILL");
  }, boundMs);
  try {
    const [stdout, exitCode] = await Promise.all([new Response(ps.stdout).text(), ps.exited]);
    return timedOut ? null : parseProcessGroupStates(exitCode, stdout);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

let processTableWarned = false;

/** Warn once per process: a silent degrade to the group-only kill is the
 * exact leak the tree walk exists to prevent, so the operator must see it. */
function warnProcessTable(detail: string): void {
  if (processTableWarned) return;
  processTableWarned = true;
  console.error(
    `codemux: could not read the process table (${detail}); ` +
      "descendants of a timed-out run that escaped its process group may survive"
  );
}

/** Whether this host lets the runner enumerate processes. Exported so tests
 * can skip the tree-walk cases where it cannot (e.g. nested in a sandbox
 * that denies process enumeration), instead of failing for the wrong reason. */
export function processTableReadable(): boolean {
  return readProcessTable().size > 0;
}

/**
 * Snapshot of `pid -> ppid` for every process on the host. Linux reads
 * `/proc` directly, with no spawn at all; macOS runs `/bin/ps` by absolute
 * path, never via PATH, because this runs outside the scode sandbox with the
 * operator's environment and a PATH entry writable from inside the sandbox
 * would otherwise let an agent plant the binary the runner executes. Returns
 * an empty map (after warning) when the table cannot be read, so termination
 * degrades to the process-group path instead of failing. `timeoutMs` shortens
 * the bound of the macOS read; a read that a shortened bound cut off returns
 * the empty map without the warning.
 */
export function readProcessTable(timeoutMs?: number): ProcessTable {
  const table: ProcessTable = new Map();
  // One read of the bound for the whole call: two reads can straddle the
  // move to background priority (src/throttle.ts), and a full-length read
  // that timed out would then count as shortened and lose its warning.
  const boundMs = processTableBoundMs();
  // A caller with a deadline passes what is left of it. A read that such
  // a shorter bound cut off is the caller's own choice, not a host that
  // cannot be read, and is the one failure that does not warn.
  const shortened = timeoutMs !== undefined && timeoutMs < boundMs;
  if (process.platform === "win32") return table;
  if (process.platform === "linux") return readProcTable(table);
  let result: ReturnType<typeof Bun.spawnSync>;
  try {
    // -ww: unlimited width, so an exported COLUMNS cannot truncate the
    // trailing start-time column that the identity check depends on.
    result = Bun.spawnSync(["/bin/ps", "-A", "-ww", "-o", "pid=,ppid=,pgid=,stat=,lstart="], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      timeout: Math.max(1, Math.ceil(Math.min(timeoutMs ?? boundMs, boundMs))),
      env: psEnvironment(process.env),
    });
  } catch (error) {
    warnProcessTable(error instanceof Error ? error.message : String(error));
    return table;
  }
  if (result.exitCode !== 0) {
    if (!(shortened && psTimedOut(result))) {
      warnProcessTable(psTimedOut(result)
        ? `/bin/ps did not finish within ${boundMs / 1_000} s`
        : `/bin/ps exited ${result.exitCode}`);
    }
    return table;
  }
  parsePsOutput(result.stdout?.toString() ?? "", table);
  if (table.size === 0) warnProcessTable("/bin/ps printed nothing usable");
  return table;
}

/** Whether the spawn's own timeout ended `/bin/ps`, as distinct from a
 * `ps` some other signal killed (both leave a null exit code). */
export function psTimedOut(result: { exitCode: number | null; exitedDueToTimeout?: boolean }): boolean {
  return result.exitCode === null && result.exitedDueToTimeout === true;
}

/** The environment `/bin/ps` runs under: the caller's environment with
 * `TZ` and `LC_ALL` pinned (review live14). BSD ps formats the `lstart`
 * text in the ambient time zone and locale, and the caller's environment
 * passes through to the child by default — two codemux processes started
 * from different shells (CEST vs. UTC) would mint different tokens for
 * the same live pid, and every identity check that compares them (the
 * registry's live-owner guard, the writer lock) would judge a live
 * writer dead. Pinning the clock and the spelling makes the token a
 * property of the process, not of the invoker's shell. */
export function psEnvironment(
  env: Record<string, string | undefined>
): Record<string, string | undefined> {
  return { ...env, TZ: "UTC", LC_ALL: "C" };
}

/** Parse `ps -o pid=,ppid=,pgid=,stat=,lstart=` output: "pid ppid pgid stat
 * start..." per line, the start time being the rest of the line (it
 * contains spaces). A zombie (stat beginning with `Z`) is omitted: it is
 * dead, cannot be signaled, and its children have already been reparented. */
export function parsePsOutput(
  output: string,
  table: ProcessTable = new Map()
): ProcessTable {
  for (const line of output.split("\n")) {
    const [pidText, ppidText, pgidText, stat = "", ...start] = line.trim().split(/\s+/);
    const pid = Number(pidText);
    const ppid = Number(ppidText);
    const pgid = Number(pgidText);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid) || !Number.isInteger(pgid)) continue;
    if (stat.startsWith("Z")) continue;
    // A row without a start time has no identity to check against; it is
    // dropped rather than given an empty token every reused pid would match.
    if (start.length === 0) continue;
    table.set(pid, { ppid, pgid, start: start.join(" ") });
  }
  return table;
}

/** Read the table from a procfs tree. `procRoot` is a parameter only so tests
 * can point it at a fixture; production always reads `/proc`. */
export function readProcTable(
  table: ProcessTable = new Map(),
  procRoot = "/proc"
): ProcessTable {
  let entries: string[];
  try {
    entries = readdirSync(procRoot);
  } catch (error) {
    warnProcessTable(error instanceof Error ? error.message : String(error));
    return table;
  }
  let listed = 0;
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    listed += 1;
    let stat: string;
    try {
      stat = readFileSync(`${procRoot}/${name}/stat`, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // ENOENT/ESRCH: exited between readdir and read. EACCES/EPERM: another
      // user's process on a hidepid procfs, which cannot be a descendant of
      // ours (same uid, so readable) and could not be signaled anyway.
      if (code === "ENOENT" || code === "ESRCH" || code === "EACCES" || code === "EPERM") {
        continue;
      }
      // Anything else (EIO, a broken procfs) makes the snapshot untrustworthy:
      // report it as unreadable so callers treat the table as unknown.
      warnProcessTable(error instanceof Error ? error.message : String(error));
      return new Map();
    }
    // "pid (comm) state ppid pgrp ... starttime ..." — comm may itself
    // contain spaces and parentheses, so the fields are taken after the last
    // ')': state is then field 0, ppid field 1, pgrp field 2, and starttime
    // (field 22 of the whole line) field 19. A zombie (state Z) is omitted
    // for the reason given at `parsePsOutput`.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ppid = Number(fields[1]);
    const pgid = Number(fields[2]);
    if (fields[0] === "Z") continue;
    const start = fields[19];
    // A truncated stat line has no identity to check against; drop it.
    if (Number.isInteger(ppid) && Number.isInteger(pgid) && start !== undefined && start.length > 0) {
      table.set(Number(name), { ppid, pgid, start });
    }
  }
  if (listed > 0 && table.size === 0) {
    warnProcessTable(`every entry under ${procRoot} was unreadable`);
  }
  return table;
}

/** Every process below any of `roots` in the table, breadth first, each
 * listed once. The parent index is built once per call, so walking from
 * many roots costs the same as walking from one. */
export function listDescendants(
  roots: number | Iterable<number>,
  table: ProcessTable
): number[] {
  const children = new Map<number, number[]>();
  for (const [pid, { ppid }] of table) {
    const siblings = children.get(ppid) ?? [];
    siblings.push(pid);
    children.set(ppid, siblings);
  }
  const queue = typeof roots === "number" ? [roots] : [...roots];
  const seen = new Set<number>(queue);
  const descendants: number[] = [];
  while (queue.length > 0) {
    const pid = queue.shift() as number;
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      descendants.push(child);
      queue.push(child);
    }
  }
  return descendants;
}

/**
 * Whether a remembered pid is still the process that was seen: it is in
 * the table with the same start time. Reparenting (to init, or on Linux to
 * a subreaper such as a user's systemd) does not change the start time, so
 * an orphan stays ours; a pid reused by a new process has a new start time
 * (to the token's resolution, see `ProcessEntry.start`), so a stranger does
 * not. A zombie is not in the table, so it is not ours either (it is dead).
 */
export function isStillOurs(
  pid: number,
  remembered: ProcessEntry,
  table: ProcessTable
): boolean {
  const current = table.get(pid);
  return current !== undefined && current.start === remembered.start;
}
