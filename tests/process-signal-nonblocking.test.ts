import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  flushDeferredSignalReports,
  signalProcess,
  signalReportsSettled,
  type SignalHost,
} from "../src/process-signal.js";
import type { TerminationTarget } from "../src/process-tree.js";

// Review round 3 of the timing change, finding 3: the one-group read after
// a refused group signal ran synchronously, bounded at 1 s (4 s when
// throttled), inside signalProcess. The SIGKILL escalation, the pipe
// give-up and the peer waits could not run while it did.

const eperm = Object.assign(new Error("kill() failed: EPERM: Operation not permitted"), { code: "EPERM" });
const LEADER = 4_194_011;
const REPORT = `codemux: could not send SIGKILL to process group ${LEADER}: kill() failed: EPERM: Operation not permitted`;

function pendingRead() {
  const reports: string[] = [];
  let answer: (states: string[] | null) => void = () => {};
  const read = new Promise<string[] | null>((resolve) => { answer = resolve; });
  const target = {
    proc: { pid: LEADER, kill: () => {} },
    processGroup: true,
    descendants: new Map(),
    childExited: false,
  } as unknown as TerminationTarget;
  const host: SignalHost = {
    platform: "darwin",
    killGroup: () => { throw eperm; },
    readTable: () => new Map(),
    readGroupStates: () => read,
    report: (line) => void reports.push(line),
  };
  return { reports, answer, target, host };
}

describe("signalProcess does not wait for the one-group read", () => {
  test("it returns while the read is pending, timers run, and the report follows the read", async () => {
    const { reports, answer, target, host } = pendingRead();
    signalProcess(target, "SIGKILL", "tree", host);
    // The read has not answered and signalProcess is back: nothing printed yet.
    expect(reports).toEqual([]);
    // A timer due now runs while the read is still pending.
    let timerRan = false;
    await new Promise<void>((resolve) => setTimeout(() => { timerRan = true; resolve(); }, 0));
    expect(timerRan).toBe(true);
    expect(reports).toEqual([]);
    answer(["Z", "S"]); // a live member: the report stays
    await signalReportsSettled();
    expect(reports).toEqual([REPORT]);
  });

  test("a read that shows only exited members drops the report", async () => {
    const { reports, answer, target, host } = pendingRead();
    signalProcess(target, "SIGKILL", "tree", host);
    answer(["Z"]);
    await signalReportsSettled();
    expect(reports).toEqual([]);
  });

  test("a report still waiting at process exit is printed, once", async () => {
    const { reports, answer, target, host } = pendingRead();
    signalProcess(target, "SIGKILL", "tree", host);
    flushDeferredSignalReports(); // what the exit handler runs
    expect(reports).toEqual([REPORT]);
    answer(["S"]);
    await signalReportsSettled();
    await Bun.sleep(0);
    expect(reports).toEqual([REPORT]);
  });

  test("a group read that throws or rejects keeps the report", async () => {
    const thrown = pendingRead();
    thrown.host.readGroupStates = () => { throw new Error("spawn failed"); };
    signalProcess(thrown.target, "SIGKILL", "tree", thrown.host);
    expect(thrown.reports).toEqual([REPORT]);
    const rejected = pendingRead();
    rejected.host.readGroupStates = () => Promise.reject(new Error("read failed"));
    signalProcess(rejected.target, "SIGKILL", "tree", rejected.host);
    await signalReportsSettled();
    expect(rejected.reports).toEqual([REPORT]);
  });

  test("the group read starts no synchronous process", () => {
    const source = readFileSync(join(import.meta.dir, "../src/process-table.ts"), "utf8");
    const body = source.split("export async function readProcessGroupStates(")[1]!.split("\n}\n")[0]!;
    expect(body).toContain("Bun.spawn([");
    expect(body).not.toContain("spawnSync");
  });
});
