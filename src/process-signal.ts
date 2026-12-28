import { rememberDescendants, signalDescendant, signalDescendants, type TerminationTarget } from "./process-tree.js";
import { readProcessGroupStates, readProcessTable, type ProcessTable } from "./process-table.js";

/**
 * Signal the child. `scope: "tree"` also signals its process group (when it
 * leads one) and every descendant found by walking the process table;
 * `scope: "process"` signals the child alone but still records its
 * descendants so a later tree-scoped escalation can reach them. This
 * function sends signals and reports send failures. Callers classify the
 * outcome; sessions can accept an owned kill after an idle shutdown.
 * Process-table reads serve tree cleanup alone:
 * `signalDescendants` walks before it signals — an agent that exits
 * promptly reparents its escaped descendants within milliseconds, so the
 * walk must come first or the tree kill has nothing to remember — and
 * the process-scope arm's `rememberDescendants` read keeps the map a
 * later escalation will need.
 *
 * The child is signaled through its subprocess handle, which cannot
 * address a reused pid even before the exit continuation runs. After an
 * observed exit only tree cleanup runs: remembered descendants with
 * isStillOurs guarding pid reuse, and the group address only when the
 * table lists a member of that group besides the leader slot
 * (groupAddressSafe below, review round 401, item 8) — a reaped child's pid may have been recycled
 * into a stranger's group leader, and the group signal must not reach
 * that group.
 *
 * A send that throws ESRCH is silent — the pid no longer exists.
 * Every other refusal names a process that exists (EPERM above
 * all — a live process the sender may not signal), so it is reported on
 * stderr as a signal failure the operator should see, never taken to
 * mean the child is gone (round al35, edges major 3). One exception:
 * macOS answers EPERM for a group signal when every member of the group
 * has exited and none is reaped yet; `groupHoldsOnlyExited` recognizes
 * that from the table read before the send, and it is silent; with an
 * unreadable table, `groupReadShowsOnlyExited` judges it from a read of
 * that one group. That read is asynchronous: `signalProcess` returns
 * first, and the report is printed when the read ends (or at process
 * exit, if the read has not ended by then).
 */
/** Whether the group address `-proc.pid` still names the child's own
 * process group (review round 401, item 8). While the child lives the
 * group is its own. After the exit the reaped pid may have been recycled
 * into a stranger's group leader, so the address is used only when the
 * table lists a member of that group other than the leader slot: a
 * process carries the child's group id only by descending from the child
 * (a stranger that reuses a pid inherits its own parent's group), so any
 * such member, remembered or not, keeps the group ours and keeps the
 * reach the group kill exists for (a descendant forked between two
 * snapshots). A listed leader slot alone is the recycled pid and takes no
 * signal. An unreadable table (size 0) keeps the old guarantee — the
 * group signal fires as before rather than losing reach on a host that
 * denies enumeration. Residual: a leader recycled inside the sampling
 * window that has already forked a child of its own looks like a live
 * group. */
function groupAddressSafe(target: TerminationTarget, table: ProcessTable): boolean {
  if (!target.childExited) return true;
  if (table.size === 0) return true;
  for (const [pid, entry] of table) {
    if (pid !== target.proc.pid && entry.pgid === target.proc.pid) return true;
  }
  return false;
}

/** Whether a refused group signal met a group with nothing left to signal.
 * macOS answers EPERM, not ESRCH, for a process group whose members have
 * all exited and are not reaped yet: a harness that died on SIGTERM is in
 * that state when the SIGKILL escalation arrives. The table omits exited
 * processes, so a readable table that lists no member of the group shows
 * that case, and the send has nothing to report. An unreadable table
 * (size 0) cannot show it, and the failure is reported as before. */
export function groupHoldsOnlyExited(
  code: string | undefined,
  platform: NodeJS.Platform,
  table: ProcessTable,
  pgid: number
): boolean {
  if (code !== "EPERM" || platform !== "darwin" || table.size === 0) return false;
  for (const entry of table.values()) {
    if (entry.pgid === pgid) return false;
  }
  return true;
}

/** What `signalProcess` reaches the host through; tests replace it. */
export interface SignalHost {
  platform: NodeJS.Platform;
  /** Send a signal to a process group (`pgid` is the positive group id). */
  killGroup(pgid: number, signal: NodeJS.Signals): void;
  readTable(): ProcessTable;
  /** The state column of every member of one process group: `Z...` for a
   * zombie, an empty list when the group has no member, null when the read
   * failed. Absent: nothing is known. Asynchronous: the caller does not
   * wait for it. */
  readGroupStates?(pgid: number): Promise<string[] | null>;
  report(line: string): void;
}

/** The second way to judge a refused group signal: for a table that could
 * not be read (a throttled `/bin/ps -A` runs past its bound), and for one
 * that listed a live member, which can have exited between that read and
 * the send (common on a loaded machine). It reads the
 * states of the members of that one group (`ps -g`), which lists members
 * of every user and exited members that are not reaped. When every member
 * is a zombie, or the group has no member left, the EPERM is macOS's
 * answer for a group of exited members and nothing is printed.
 *
 * The judgment rests on the group read alone. The leader's state is not
 * enough: a group whose leader exited while a member with other
 * credentials lives (a setuid helper) also answers EPERM, and that report
 * must stay. The remembered descendants are not enough either: they come
 * from earlier table reads, so on a host where every table read fails the
 * set is empty and shows nothing. Without a table (`tableWasRead` false) a
 * remembered descendant keeps the report: its present group is unknown.
 * With one, every descendant was signaled by its own pid after the refusal
 * or before it, so only the group's own state counts. Anything uncertain keeps it too: a failed read, a
 * live member, a group id that now names another group.
 *
 * Returns false at once when no read can settle it, and otherwise a
 * promise of the read's answer, so the caller never blocks on the read. */
export function groupReadShowsOnlyExited(
  code: string | undefined,
  target: TerminationTarget,
  host: Pick<SignalHost, "platform" | "readGroupStates">,
  tableWasRead = false
): false | Promise<boolean> {
  if (code !== "EPERM" || host.platform !== "darwin" || host.readGroupStates === undefined) return false;
  if (!tableWasRead && target.descendants.size > 0) return false;
  let read: Promise<string[] | null>;
  try {
    read = host.readGroupStates(target.proc.pid);
  } catch {
    return false;
  }
  return read.then(
    (states) => states !== null && states.every((state) => state.startsWith("Z")),
    () => false
  );
}

/** The reports that wait for a group read. `signalProcess` does not block
 * on the read (it held the event loop for up to the read's bound, 4 s
 * when throttled, while the SIGKILL escalation and the pipe give-up were
 * due), so the report is decided when the read ends. A report still
 * waiting when the process exits is printed then: nothing was learned,
 * and an unknown outcome keeps the report. */
const deferredReports = new Set<{ print(): void; settled: Promise<void> }>();
let exitFlushArmed = false;

/** Print every report whose group read has not ended. Runs at process exit. */
export function flushDeferredSignalReports(): void {
  for (const entry of [...deferredReports]) entry.print();
}

/** Resolves when every group read started so far has ended and its report
 * is printed or dropped. A caller that is about to exit can wait for it. */
export async function signalReportsSettled(): Promise<void> {
  while (deferredReports.size > 0) await Promise.all([...deferredReports].map((entry) => entry.settled));
}

function deferReport(onlyExited: Promise<boolean>, report: () => void): void {
  const entry = {
    print: (): void => {
      if (deferredReports.delete(entry)) report();
    },
    settled: onlyExited.then((drop) => {
      if (drop) deferredReports.delete(entry);
      else entry.print();
    }),
  };
  deferredReports.add(entry);
  if (!exitFlushArmed) {
    exitFlushArmed = true;
    process.on("exit", flushDeferredSignalReports);
  }
}

const REAL_HOST: SignalHost = {
  // Read at each use, not once at load: the platform arms are selected by
  // the live value, as they were before the host object existed.
  get platform() {
    return process.platform;
  },
  killGroup: (pgid, signal) => {
    process.kill(-pgid, signal);
  },
  readTable: () => readProcessTable(),
  readGroupStates: (pgid) => readProcessGroupStates(pgid),
  report: (line) => console.error(line),
};

export function signalProcess(
  target: TerminationTarget,
  signal: NodeJS.Signals,
  scope: "process" | "tree",
  host: SignalHost = REAL_HOST,
  /** Set by signalTreeFromMemory (src/process-tree-watch.ts), which calls
   * only while the child lives: no table is read, and only the child's
   * group and its handle are signaled here. Neither can name a stranger
   * (the group is the living child's own, the handle is the child). The
   * remembered descendants are left to the caller, which signals each
   * only after confirming its identity. `leaderInGroup` says the last
   * sample saw the child in its own group, so a delivered group signal
   * has reached it and the handle is not signaled a second time. */
  fromMemory?: { leaderInGroup: boolean }
): void {
  const outcome = deliverSignals(target, signal, scope, host, fromMemory);
  if (outcome === null) return;
  const { refusal, table } = outcome;
  const code = (refusal as NodeJS.ErrnoException).code;
  if (code === "ESRCH") return;
  // Judged from the table read before the send, with no second read: a
  // group that listed no live member then has nobody left to start one
  // (an exited process forks nothing), so the refusal can only be macOS's
  // answer for a group of exited, unreaped members.
  if (groupHoldsOnlyExited(code, host.platform, table, target.proc.pid)) return;
  const report = (): void => host.report(
    `codemux: could not send ${signal} to process group ${target.proc.pid}: ` +
      (refusal instanceof Error ? refusal.message : String(refusal))
  );
  // The table was unreadable, or it listed a member that was live then:
  // judge from a read of this one group, taken after the send. The read is
  // not awaited here; its outcome prints or drops the report.
  const onlyExited = groupReadShowsOnlyExited(code, target, host, table.size > 0);
  if (onlyExited === false) report();
  else deferReport(onlyExited, report);
}

/** Deliver the signal. Returns the error a refused group send threw and
 * the table read before the send, for `signalProcess` to judge after every
 * other signal has gone out, or null when no group send was refused. */
function deliverSignals(
  target: TerminationTarget,
  signal: NodeJS.Signals,
  scope: "process" | "tree",
  host: SignalHost,
  fromMemory?: { leaderInGroup: boolean }
): { refusal: unknown; table: ProcessTable } | null {
  const { proc, processGroup } = target;
  let groupRefusal: { refusal: unknown; table: ProcessTable } | null = null;
  if (host.platform !== "win32") {
    // One table read serves the descendant walk and the group-address
    // check, so the two never disagree about the same moment.
    const table: ProcessTable = fromMemory ? new Map() : host.readTable();
    const groupSignaled = processGroup && scope === "tree" ? proc.pid : null;
    let leftToGroup: number[] = [];
    if (fromMemory) {
      // Nothing here: no remembered pid is signaled without an identity check.
    } else if (scope === "tree") {
      leftToGroup = signalDescendants(target, signal, groupSignaled, table);
    } else {
      // Remember the descendants a process-scoped send leaves alive, so
      // the later tree-scoped escalation can reach them (the tree-kill
      // mechanics above).
      rememberDescendants(target, table);
    }
    // After the child's exit the group address is refused unless the table
    // shows a still-ours member of that group (round 401, item 8): a
    // reaped pid recycled into a stranger's group leader must not take a
    // group signal. The members left to the group are then reached one by
    // one, exactly as a failed group send reaches them below.
    const groupSafe = groupSignaled !== null && groupAddressSafe(target, table);
    if (groupSignaled !== null && !groupSafe) {
      for (const pid of leftToGroup) signalDescendant(pid, signal);
    }
    if (groupSignaled !== null && groupSafe) {
      try {
        host.killGroup(proc.pid, signal);
        // A child can leave its original group. Only skip its handle when
        // the snapshot confirms membership (the handle guards pid reuse).
        if (target.childExited || fromMemory?.leaderInGroup || table.get(proc.pid)?.pgid === proc.pid) return null;
      } catch (error) {
        // The group signal did not go out. ESRCH means the group is gone
        // (the child exited between the timer and delivery). EPERM on
        // macOS can mean that every member has exited and none is reaped.
        // `signalProcess` judges the refusal from this same table once
        // the signals below have gone out. Either way the members left to the group are reached
        // one by one: a member that moved to another group since the
        // snapshot is still alive, and ESRCH per pid is harmless.
        groupRefusal = { refusal: error, table };
        for (const pid of leftToGroup) signalDescendant(pid, signal);
      }
    }
    // The handle also guards the interval before the exit callback runs.
    if (target.childExited) return groupRefusal;
    try {
      proc.kill(signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        host.report(
          `codemux: could not send ${signal} to child ${proc.pid}: ` +
            (error instanceof Error ? error.message : String(error))
        );
      }
    }
    return groupRefusal;
  }
  // The platform without process groups and without a process table
  // reader (readProcessTable answers empty on win32): a tree-scoped
  // signal reaches the immediate child only, and descendants the harness
  // created survive. A KNOWN LIMITATION, stated in docs/sessions.md:
  // closing it needs a Windows job object or a taskkill tree walk, and
  // every Windows path that spawns a process tree of its own (the
  // experiments) is refused already (review rounds 232 and 235).
  // The same pid-reuse guard on the platform without process groups.
  if (target.childExited) return null;
  try {
    proc.kill(signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      host.report(
        `codemux: could not send ${signal} to child ${proc.pid}: ` +
          (error instanceof Error ? error.message : String(error))
      );
    }
  }
  return null;
}
