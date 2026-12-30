/**
 * A short program that runs beside the agent: the usage refresh and the
 * version check of a harness that has no stored version. codemux never waits
 * for one. The child does not keep codemux alive, and codemux ends it, with
 * everything it started, when codemux exits first.
 */

import { closeSync, fstatSync, mkdtempSync, openSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertExecutablesUnchanged } from "./executable-security.js";
import { spawnGuarded } from "./guarded-spawn.js";
import { signalProcess } from "./process-signal.js";
import { readProcessTable } from "./process-table.js";
import { createTerminationTarget } from "./process-tree.js";

const MAX_OUTPUT_BYTES = 1024 * 1024;
const ANSWER_GRACE_MS = 500;
const STOP_SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;

/** An open file with no name: what the child writes there leaves nothing
 * behind, whatever ends codemux. */
function unnamedFile(): number {
  const dir = mkdtempSync(join(tmpdir(), "codemux-beside-"));
  try { return openSync(join(dir, "output"), "wx+", 0o600); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

function readAll(fd: number): string {
  const bytes = Buffer.alloc(Math.min(fstatSync(fd).size, MAX_OUTPUT_BYTES));
  return bytes.toString("utf8", 0, readSync(fd, bytes, 0, bytes.length, 0));
}

/** Ends what an exited program left in its own group. The system gives a
 * group's id to no new process while the group has a member, so with a member
 * and without a process of that id the group is still the program's. One in a
 * session of its own is not in it: usagemux's background refresh runs on. */
function endGroup(leader: number): void {
  const table = readProcessTable();
  if (table.has(leader) || ![...table.values()].some(({ pgid }) => pgid === leader)) return;
  try { process.kill(-leader, "SIGKILL"); } catch { /* it ended by itself */ }
}

/** The exit code and output of `command`, or null when it did not start or
 * did not end in time. `stderr` says whether its stderr is part of it.
 * `answered` says that the output holds the whole answer: a program that
 * still runs half a second later is ended, and counts as exit 0. Cursor
 * prints its version and stays (its contract). */
export async function runBeside(
  command: string[],
  options: { cwd: string; env: Record<string, string>; timeoutMs: number; stderr: boolean; answered?: (output: string) => boolean }
): Promise<{ code: number; output: string } | null> {
  let fd: number | undefined;
  try {
    fd = unnamedFile();
    assertExecutablesUnchanged(command, "command");
    const child = spawnGuarded(command, {
      cwd: options.cwd, env: options.env, stdin: "ignore", stdout: fd, stderr: options.stderr ? fd : "ignore",
      detached: true, // a group of its own, so that what it leaves behind can be ended
    });
    child.unref();
    const target = createTerminationTarget(child, true);
    let ended = false;
    const stop = (): void => { ended = true; signalProcess(target, "SIGKILL", "tree"); };
    // A signal's default action ends codemux without the exit event, and the
    // runner's own handlers come later. With no other handler the signal then
    // does what it would have done.
    const onSignal = (signal: NodeJS.Signals): void => {
      stop();
      process.off(signal, onSignal);
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    };
    process.on("exit", stop);
    for (const signal of STOP_SIGNALS) process.on(signal, onSignal);
    const timer = setTimeout(stop, options.timeoutMs);
    timer.unref();
    let seen = false;
    let answer = false;
    const output = fd;
    const look = setInterval(() => {
      if (ended || !options.answered?.(readAll(output))) return;
      if (seen) { answer = true; stop(); }
      seen = true;
    }, ANSWER_GRACE_MS);
    look.unref();
    const code = await child.exited;
    clearTimeout(timer);
    clearInterval(look);
    process.off("exit", stop);
    for (const signal of STOP_SIGNALS) process.off(signal, onSignal);
    if (!ended) endGroup(child.pid);
    if (answer) return { code: 0, output: readAll(fd) };
    return ended ? null : { code, output: readAll(fd) };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
