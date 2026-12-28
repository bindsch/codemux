import { describe, expect, test } from "bun:test";
import { groupReadShowsOnlyExited, signalProcess, signalReportsSettled, type SignalHost } from "../src/process-signal.js";
import { parseProcessGroupStates, type ProcessTable } from "../src/process-table.js";
import type { TerminationTarget } from "../src/process-tree.js";

const eperm = Object.assign(new Error("kill() failed: EPERM: Operation not permitted"), { code: "EPERM" });
const LEADER = 4_194_010;
const START = "Thu Dec 24 10:00:00 2026";

interface Setup {
  /** What `ps -x -o stat= -g <leader>` answers; undefined leaves the host without the read. */
  states?: string[] | null;
  platform?: NodeJS.Platform;
  childExited?: boolean;
  descendants?: number[];
  signal?: NodeJS.Signals;
  /** The table read before the send; absent, that read failed. */
  table?: ProcessTable;
}

async function scenario(setup: Setup) {
  const events: string[] = [];
  const reports: string[] = [];
  const proc = {
    pid: LEADER,
    kill: (signal: number | NodeJS.Signals) => void events.push(`child-kill ${signal}`),
  } as unknown as TerminationTarget["proc"];
  const target: TerminationTarget = {
    proc,
    processGroup: true,
    // The remembered pid is above every platform pid limit (Linux: 2^22),
    // so the per-pid signal the code sends for it can reach no process.
    descendants: new Map((setup.descendants ?? []).map((pid) => [pid, { ppid: LEADER, pgid: LEADER, start: START }])),
    childExited: setup.childExited ?? false,
  };
  const host: SignalHost = {
    platform: setup.platform ?? "darwin",
    killGroup: () => {
      events.push("group-kill");
      throw eperm;
    },
    // Without a table of its own: `/bin/ps -A` ran past its bound.
    readTable: () => setup.table ?? new Map(),
    ...("states" in setup
      ? { readGroupStates: async (pgid: number) => (events.push(`read-group ${pgid}`), setup.states ?? null) }
      : {}),
    report: (line) => void reports.push(line),
  };
  signalProcess(target, setup.signal ?? "SIGKILL", "tree", host);
  // The group read is not awaited by signalProcess; the report follows it.
  await signalReportsSettled();
  return { events, reports };
}

const REPORT = `codemux: could not send SIGKILL to process group ${LEADER}: kill() failed: EPERM: Operation not permitted`;

describe("a refused group signal when the process table could not be read", () => {
  test("a group of exited, unreaped members prints nothing", async () => {
    const { events, reports } = await scenario({ states: ["Z"] });
    expect(reports).toEqual([]);
    // The signals go out first; the group read follows. Nothing probes the leader.
    expect(events).toEqual(["group-kill", "child-kill SIGKILL", `read-group ${LEADER}`]);
    expect((await scenario({ states: ["Z", "Z+", "Z"] })).reports).toEqual([]);
  });

  test("a group with no member left prints nothing", async () => {
    expect((await scenario({ states: [] })).reports).toEqual([]);
    const gone = await scenario({ states: [], childExited: true });
    expect(gone.reports).toEqual([]);
    expect(gone.events).toEqual(["group-kill", `read-group ${LEADER}`]);
  });

  test("an exited leader with a live member keeps the report (review round 2)", async () => {
    // No descendant is remembered, because no table read ever succeeded. The
    // leader is a zombie or reaped, and a member with other credentials lives:
    // the leader's state alone would have dropped this report.
    expect((await scenario({ states: ["Z", "S"] })).reports).toEqual([REPORT]);
    expect((await scenario({ states: ["Ss"], childExited: true })).reports).toEqual([REPORT]);
  });

  test("a live leader keeps the report", async () => {
    for (const state of ["S", "R+", "Ss", "T"]) expect((await scenario({ states: [state] })).reports).toEqual([REPORT]);
  });

  test("a failed group read keeps the report", async () => {
    expect((await scenario({ states: null })).reports).toHaveLength(1);
  });

  test("a host without the group read keeps the report", async () => {
    expect((await scenario({})).reports).toHaveLength(1);
  });

  test("a remembered descendant keeps the report, and nothing more is read", async () => {
    const { events, reports } = await scenario({ states: ["Z"], descendants: [2_147_483_000] });
    expect(reports).toHaveLength(1);
    expect(events).not.toContain(`read-group ${LEADER}`);
  });

  test("Linux and other errors keep the report", async () => {
    expect((await scenario({ states: ["Z"], platform: "linux" })).reports).toHaveLength(1);
    const target = { proc: { pid: LEADER, kill: () => {} }, processGroup: true, descendants: new Map(), childExited: false } as unknown as TerminationTarget;
    const host = { platform: "darwin" as const, readGroupStates: async () => ["Z"] };
    expect(await groupReadShowsOnlyExited("EPERM", target, host)).toBe(true);
    expect(groupReadShowsOnlyExited("EINVAL", target, host)).toBe(false);
    expect(groupReadShowsOnlyExited(undefined, target, host)).toBe(false);
  });
});

// 2026-12-28: a loaded Mac printed "could not send SIGTERM ... EPERM" for
// groups whose last member had exited after the table read.
describe("a refused group signal after a table that listed a live member", () => {
  const table = (): ProcessTable => new Map([[LEADER, { ppid: 1, pgid: LEADER, start: START }]]) as ProcessTable;

  test("a member that exited between the table read and the send prints nothing", async () => {
    for (const states of [["Z"], []]) {
      const { events, reports } = await scenario({ table: table(), states });
      expect(reports).toEqual([]);
      expect(events.slice(-1)).toEqual([`read-group ${LEADER}`]);
    }
  });

  test("a remembered descendant does not keep the report: it was signaled by its own pid", async () => {
    expect((await scenario({ table: table(), states: ["Z"], descendants: [4_194_011] })).reports).toEqual([]);
  });

  test("a member that is still alive after the send keeps the report", async () => {
    expect((await scenario({ table: table(), states: ["Z", "S"] })).reports).toEqual([REPORT]);
    expect((await scenario({ table: table(), states: null })).reports).toEqual([REPORT]);
  });
});

describe("the output of the one-group read", () => {
  test("one state per member, padding removed", async () => {
    expect(parseProcessGroupStates(0, "Z     \nS     \n")).toEqual(["Z", "S"]);
    expect(parseProcessGroupStates(0, "Ss\n")).toEqual(["Ss"]);
  });

  test("exit 1 with no output is a group with no member", async () => {
    expect(parseProcessGroupStates(1, "")).toEqual([]);
    expect(parseProcessGroupStates(1, "\n")).toEqual([]);
  });

  test("a timeout, another exit code, or exit 0 with no line is unknown", async () => {
    expect(parseProcessGroupStates(null, "")).toBeNull();
    expect(parseProcessGroupStates(null, "Z\n")).toBeNull();
    expect(parseProcessGroupStates(2, "")).toBeNull();
    expect(parseProcessGroupStates(1, "Z\n")).toBeNull();
    expect(parseProcessGroupStates(0, "")).toBeNull();
  });
});
