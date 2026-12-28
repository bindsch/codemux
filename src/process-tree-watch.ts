/**
 * Keeps the remembered descendants of one spawned command current while
 * its run lives, and stops the tree from that memory.
 *
 * A stop that keeps a spend limit must reach the harness at once: every
 * moment it runs on, it can send another paid request. The ordinary
 * tree-scoped signal reads the process table first. On macOS that read
 * runs `/bin/ps`, and on a loaded host it took 2 to 4 s from a long-lived
 * codemux process and missed its bound (live, 2026-12-24). With nothing
 * remembered, the stop then reached only the launch's direct child. Under
 * the sandbox that child is scode's shell, which does not pass SIGTERM
 * on, so the harness ran through the whole grace period and sent one more
 * paid request.
 *
 * `watchTree` samples the table every TREE_WATCH_INTERVAL_MS without
 * blocking the event loop and records the descendants it finds, each with
 * its start time. `signalTreeFromMemory` then signals the direct child
 * and its process group when it leads one, without reading the table at
 * that moment. A remembered descendant outside that group is signaled
 * only after a read of that one process shows the recorded start time
 * (`readProcessStarts`: `/proc/<pid>/stat` on Linux, one bounded
 * `/bin/ps -p` on macOS). One table read follows in the background; a
 * descendant it finds that was not signaled is signaled then.
 *
 * Targets are the spawned child and processes a sample found beneath it,
 * never a pid from elsewhere. The memory can be one interval and one read
 * old, and a pid can be reused in that time, so no remembered pid is
 * signaled on the memory alone: a pid whose start time differs, or cannot
 * be read inside the bound, gets no signal from this path.
 */
import { signalProcess } from "./process-signal.js";
import { isStillOurs, readProcessStarts, sampleProcessTable, type ProcessTable } from "./process-table.js";
import { rememberDescendants, signalDescendant, type TerminationTarget } from "./process-tree.js";

/** The delay before the first sample: past a launch's own startup forks. */
export const TREE_WATCH_FIRST_MS = 250;
/** The pause between the end of one sample and the start of the next. */
export const TREE_WATCH_INTERVAL_MS = 2_000;

/** Records one readable table into the target's memory and drops what is gone. */
function recordSample(target: TerminationTarget, table: ProcessTable): void {
  if (table.size === 0) return; // unreadable: unknown, so nothing is forgotten
  rememberDescendants(target, table);
  for (const [pid, entry] of target.descendants) {
    if (!isStillOurs(pid, entry, table)) target.descendants.delete(pid);
  }
  target.sampledAt = performance.now();
  target.sampledGroup = table.get(target.proc.pid)?.pgid;
}

/** Samples the tree of `target` until the returned function is called or
 * the child exits. The timers are not referenced, so a watch never keeps
 * codemux alive. */
export function watchTree(target: TerminationTarget, read: () => Promise<ProcessTable> = sampleProcessTable): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const arm = (delayMs: number): void => {
    timer = setTimeout(() => { void sample(); }, delayMs);
    timer.unref?.();
  };
  const sample = async (): Promise<void> => {
    timer = null;
    let table: ProcessTable = new Map();
    try { table = await read(); } catch { /* one lost sample */ }
    // After the child's exit the end path owns the memory (waitForDescendantsGrace).
    if (stopped || target.childExited) return;
    recordSample(target, table);
    arm(TREE_WATCH_INTERVAL_MS);
  };
  arm(TREE_WATCH_FIRST_MS);
  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
}

/** Signals the whole tree of `target` without waiting for a table read.
 *
 * With a memory to act on (a sample was recorded, or the child leads a
 * process group the signal can address), the signal goes out at once to
 * the child, its group and the remembered descendants. One background
 * read then finds descendants the memory did not hold and signals those.
 * Without either, and after the child's exit (where the group address
 * needs the table's check against pid reuse), this is the ordinary
 * tree-scoped signal with its own read. */
export function signalTreeFromMemory(target: TerminationTarget, signal: NodeJS.Signals,
  read: () => Promise<ProcessTable> = sampleProcessTable,
  readStarts: (pids: readonly number[]) => Map<number, string> = readProcessStarts): void {
  const remembered = target.sampledAt !== undefined || target.processGroup;
  if (process.platform === "win32" || target.childExited || !remembered) {
    signalProcess(target, signal, "tree");
    return;
  }
  // No table read. First the group and the child's handle, which need no
  // check; the handle is skipped only when the last sample saw the child in
  // its own group.
  signalProcess(target, signal, "tree", undefined, { leaderInGroup: target.processGroup && target.sampledGroup === target.proc.pid });
  const group = target.processGroup ? target.proc.pid : null;
  // Then the remembered descendants the group signal does not cover, each
  // only when a single-process read shows the start time the sample
  // recorded. A pid reused since the sample, or one the read cannot
  // confirm inside its bound, gets no signal here.
  const outside = [...target.descendants].filter(([, entry]) => signal === "SIGKILL" || entry.pgid !== group);
  const starts = outside.length > 0 ? readStarts(outside.map(([pid]) => pid)) : new Map<number, string>();
  const reached = new Set<number>();
  for (const [pid, entry] of outside) {
    if (starts.get(pid) !== entry.start) continue;
    reached.add(pid);
    signalDescendant(pid, signal);
  }
  void read().then((table) => {
    if (table.size === 0) return;
    rememberDescendants(target, table);
    for (const [pid, entry] of target.descendants) {
      if (reached.has(pid) || !isStillOurs(pid, entry, table)) continue;
      // The group signal above reached a member of the group; a second SIGTERM would cost it its grace period.
      if (signal !== "SIGKILL" && table.get(pid)?.pgid === group && !target.childExited) continue;
      signalDescendant(pid, signal);
    }
  }, () => { /* the escalation after the grace period reads again */ });
}
