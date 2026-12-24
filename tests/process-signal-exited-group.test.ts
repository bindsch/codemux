import { describe, expect, test } from "bun:test";
import { groupHoldsOnlyExited, signalProcess, type SignalHost } from "../src/process-signal.js";
import type { TerminationTarget } from "../src/process-tree.js";
import type { ProcessTable } from "../src/process-table.js";
import { PROCESS_TABLE_TIMEOUT_MS, parsePsOutput, psTimedOut } from "../src/process-table.js";
import { GRACE_READ_FLOOR_MS, graceReadBoundMs } from "../src/process-tree.js";

const START = "Thu Dec 24 10:00:00 2026";

describe("a refused group signal on a group of exited processes", () => {
  // `ps` output with the group leader 500 exited and unreaped (Z), which
  // is what macOS answers EPERM for.
  const exitedOnly = parsePsOutput(
    [`  100     1   100 Ss   ${START}`, `  500   100   500 Z    ${START}`].join("\n")
  );
  const liveMember = parsePsOutput(
    [`  100     1   100 Ss   ${START}`, `  500   100   500 Z    ${START}`, `  501   500   500 S    ${START}`].join("\n")
  );

  test("EPERM on macOS with no listed member is not a failure to report", () => {
    expect(groupHoldsOnlyExited("EPERM", "darwin", exitedOnly, 500)).toBe(true);
  });

  test("a live member of the group keeps the report", () => {
    expect(groupHoldsOnlyExited("EPERM", "darwin", liveMember, 500)).toBe(false);
  });

  test("an unreadable table keeps the report", () => {
    expect(groupHoldsOnlyExited("EPERM", "darwin", new Map(), 500)).toBe(false);
  });

  test("another error or another platform keeps the report", () => {
    expect(groupHoldsOnlyExited("EINVAL", "darwin", exitedOnly, 500)).toBe(false);
    expect(groupHoldsOnlyExited(undefined, "darwin", exitedOnly, 500)).toBe(false);
    expect(groupHoldsOnlyExited("EPERM", "linux", exitedOnly, 500)).toBe(false);
  });

  test("the process-table read allows for a loaded host", () => {
    expect(PROCESS_TABLE_TIMEOUT_MS).toBeGreaterThanOrEqual(5_000);
  });

  test("a table read inside the grace wait is bounded by what is left of the grace", () => {
    expect(graceReadBoundMs(60_000)).toBe(PROCESS_TABLE_TIMEOUT_MS);
    expect(graceReadBoundMs(1_200)).toBe(1_200);
    expect(graceReadBoundMs(10)).toBe(GRACE_READ_FLOOR_MS);
  });
});

describe("signalProcess when the group send is refused", () => {
  const eperm = Object.assign(new Error("kill() failed: EPERM: Operation not permitted"), { code: "EPERM" });
  // No fixture table lists a descendant of the leader, so the code under
  // test sends no real signal: the group send and the child's own signal
  // both go to the fakes below.
  const LEADER = 4_194_000;
  const MEMBER = 4_194_001;
  const row = (ppid: number, pgid: number) => ({ ppid, pgid, start: START });

  function scenario(table: ProcessTable, platform: NodeJS.Platform = "darwin") {
    const events: string[] = [];
    const reports: string[] = [];
    const proc = {
      pid: LEADER,
      kill: () => {
        events.push("child-kill");
      },
    } as unknown as TerminationTarget["proc"];
    const target: TerminationTarget = { proc, processGroup: true, descendants: new Map(), childExited: false };
    const host: SignalHost = {
      platform,
      killGroup: (pgid) => {
        events.push(`group-kill ${pgid}`);
        throw eperm;
      },
      readTable: () => {
        events.push("read");
        return table;
      },
      report: (line) => {
        reports.push(line);
      },
    };
    signalProcess(target, "SIGKILL", "tree", host);
    return { events, reports };
  }

  // The leader has exited and is not reaped, so the table omits it.
  const exitedLeader: ProcessTable = new Map([[100, row(1, 100)]]);
  const liveLeader: ProcessTable = new Map([[LEADER, row(1, LEADER)]]);
  const liveMember: ProcessTable = new Map([
    [100, row(1, 100)],
    [MEMBER, row(1, LEADER)],
  ]);

  test("a group of exited members prints nothing, judged from the one table read before the send", () => {
    const { events, reports } = scenario(exitedLeader);
    expect(reports).toEqual([]);
    // One read, before the signals; the child's own signal still goes out.
    expect(events).toEqual(["read", `group-kill ${LEADER}`, "child-kill"]);
  });

  test("a listed leader keeps the report", () => {
    const { reports } = scenario(liveLeader);
    expect(reports).toEqual([
      `codemux: could not send SIGKILL to process group ${LEADER}: kill() failed: EPERM: Operation not permitted`,
    ]);
  });

  test("another listed member of the group keeps the report", () => {
    expect(scenario(liveMember).reports).toHaveLength(1);
  });

  test("an unreadable table keeps the report", () => {
    expect(scenario(new Map()).reports).toHaveLength(1);
  });

  test("on Linux an EPERM is always reported", () => {
    const { events, reports } = scenario(exitedLeader, "linux");
    expect(reports).toHaveLength(1);
    expect(events.filter((event) => event === "read")).toHaveLength(1);
  });
});

describe("a /bin/ps that did not exit", () => {
  test("only the spawn's own timeout counts as one", () => {
    expect(psTimedOut({ exitCode: null, exitedDueToTimeout: true })).toBe(true);
    expect(psTimedOut({ exitCode: null, exitedDueToTimeout: false })).toBe(false);
    expect(psTimedOut({ exitCode: null })).toBe(false);
    expect(psTimedOut({ exitCode: 1, exitedDueToTimeout: true })).toBe(false);
  });
});
