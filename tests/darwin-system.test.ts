import { ptr, toArrayBuffer, type Pointer } from "bun:ffi";
import { describe, expect, spyOn, test } from "bun:test";
import * as darwinSystem from "../src/darwin-system.js";
import { KINFO_PROC_SIZE, parseKinfoProcs, psStartToken, readDarwinAccountHome, readDarwinProcesses, type SystemLibrary } from "../src/darwin-system.js";
import { parsePsOutput, readProcessGroupStates, readProcessTable } from "../src/process-table.js";
import { parseDsclHome } from "../src/account-home.js";

// Every launch ran `/bin/ps -A` after each short command. Under load one took
// up to 35 s (2026-12-29). The kernel is asked directly now.

/** One `kinfo_proc` record with the fields codemux reads. */
function record(fields: { pid: number; ppid: number; pgid: number; state: number; seconds: number }): Uint8Array {
  const bytes = new Uint8Array(KINFO_PROC_SIZE);
  const view = new DataView(bytes.buffer);
  view.setBigInt64(0, BigInt(fields.seconds), true);
  view.setInt32(8, 250_000, true);
  view.setUint8(36, fields.state);
  view.setInt32(40, fields.pid, true);
  view.setInt32(560, fields.ppid, true);
  view.setInt32(564, fields.pgid, true);
  return bytes;
}

describe("the kernel's process list", () => {
  const seconds = Date.UTC(2026, 8, 3, 0, 0, 2) / 1_000;
  const self = record({ pid: 40, ppid: 7, pgid: 40, state: 2, seconds });

  test("is read when it describes this process correctly", () => {
    const zombie = record({ pid: 41, ppid: 40, pgid: 40, state: 5, seconds });
    expect(parseKinfoProcs(Buffer.concat([self, zombie]), { pid: 40, ppid: 7 })).toEqual([
      { pid: 40, ppid: 7, pgid: 40, zombie: false, startUs: seconds * 1e6 + 250_000 },
      { pid: 41, ppid: 40, pgid: 40, zombie: true, startUs: seconds * 1e6 + 250_000 },
    ]);
  });

  test("is not trusted with another layout", () => {
    expect(parseKinfoProcs(new Uint8Array(0), { pid: 40, ppid: 7 })).toBeNull();
    expect(parseKinfoProcs(self.subarray(1), { pid: 40, ppid: 7 })).toBeNull();
    expect(parseKinfoProcs(self, { pid: 40, ppid: 8 })).toBeNull();
    expect(parseKinfoProcs(self, { pid: 99, ppid: 7 })).toBeNull();
  });

  test("a start time is the token older versions took from ps", () => {
    // The row of tests/process-table.test.ts, with ps's two-column day.
    const row = parsePsOutput("  340     1   340 S    Thu Sep  3 00:00:02 2026").get(340)!;
    expect(psStartToken(seconds * 1e6 + 999_999)).toBe(row.start);
  });

  test("other platforms have none", () => {
    expect(readDarwinProcesses("linux")).toBeNull();
    expect(readDarwinAccountHome(0, "linux")).toBeNull();
  });
});

describe("the calls into the C library", () => {
  const bytes = (at: unknown, length: number): Uint8Array => new Uint8Array(toArrayBuffer(at as Pointer, 0, length));
  const own = record({ pid: process.pid, ppid: process.ppid, pgid: process.pid, state: 2, seconds: 1_798_000_000 });

  /** A sysctl that answers `table`, failing its first `failing` reads. */
  const library = (table: Uint8Array, failing = 0): SystemLibrary => {
    let left = failing;
    return {
      sysctl: (_mib: unknown, _names: number, target: unknown, length: unknown) => {
        if (target !== null && left-- > 0) return -1;
        new DataView(toArrayBuffer(length as Pointer, 0, 8)).setBigUint64(0, BigInt(table.byteLength), true);
        if (target !== null) bytes(target, table.byteLength).set(table);
        return 0;
      },
      getpwuid: () => null,
    } as unknown as SystemLibrary;
  };

  test("a table that grew between the two calls is read again; one that never fits is not", () => {
    expect(readDarwinProcesses("darwin", library(own, 1))?.map((entry) => entry.pid)).toEqual([process.pid]);
    expect(readDarwinProcesses("darwin", library(own, 3))).toBeNull();
    expect(readDarwinProcesses("darwin", { sysctl: () => -1 } as unknown as SystemLibrary)).toBeNull();
    expect(readDarwinProcesses("darwin", { sysctl: () => { throw new Error("denied"); } } as unknown as SystemLibrary)).toBeNull();
  });

  test("the account home comes from the record of the user that was asked for", () => {
    const home = Buffer.from("/Users/someone\0");
    const passwd = new Uint8Array(72);
    const view = new DataView(passwd.buffer);
    view.setUint32(16, 501, true);
    view.setBigUint64(48, BigInt(ptr(home)), true);
    const api = { getpwuid: () => ptr(passwd) } as unknown as SystemLibrary;
    expect(readDarwinAccountHome(501, "darwin", api)).toBe("/Users/someone");
    expect(readDarwinAccountHome(502, "darwin", api)).toBeNull();
    expect(readDarwinAccountHome(501, "darwin", { getpwuid: () => null } as unknown as SystemLibrary)).toBeNull();
    expect(readDarwinAccountHome(501, "darwin", { getpwuid: () => { throw new Error("denied"); } } as unknown as SystemLibrary)).toBeNull();
  });
});

/** A sandbox can allow the kernel read and refuse to start ps. */
function psStarts(): boolean {
  try { return Bun.spawnSync(["/bin/ps", "-p", String(process.pid)]).exitCode === 0; } catch { return false; }
}
const canCompareWithPs = process.platform === "darwin" && readDarwinProcesses() !== null && psStarts();

describe.skipIf(process.platform !== "darwin" || readDarwinProcesses() === null)("on this Mac", () => {
  test.skipIf(!canCompareWithPs)("the table agrees with /bin/ps on every process both list", () => {
    const table = readProcessTable();
    const ps = Bun.spawnSync(["/bin/ps", "-A", "-ww", "-o", "pid=,ppid=,pgid=,stat=,lstart="], { env: { TZ: "UTC", LC_ALL: "C" } });
    const listed = parsePsOutput(ps.stdout.toString());
    let compared = 0;
    let differing = 0;
    for (const [pid, entry] of listed) {
      const own = table.get(pid);
      if (own === undefined) continue; // started since
      compared += 1;
      if (JSON.stringify(own) !== JSON.stringify(entry)) differing += 1;
    }
    expect(compared).toBeGreaterThan(50);
    // A process can change its parent or group between the two reads.
    expect(differing).toBeLessThanOrEqual(3);
    expect(table.get(process.pid)).toEqual(listed.get(process.pid)!);
  }, 60_000);

  test("a group read reports its members", async () => {
    expect(await readProcessGroupStates(readProcessTable().get(process.pid)!.pgid)).toContain("R");
    expect(await readProcessGroupStates(0x7ffffffe)).toEqual([]);
  });

  test("the account home is the one dscl prints", () => {
    const user = Bun.spawnSync(["/usr/bin/id", "-un"]).stdout.toString().trim();
    const printed = Bun.spawnSync(["/usr/bin/dscl", ".", "-read", `/Users/${user}`, "NFSHomeDirectory"]).stdout.toString();
    expect(readDarwinAccountHome(process.getuid!())).toBe(parseDsclHome(printed));
  }, 60_000);
});

test.skipIf(!canCompareWithPs)("ps describes this process as the kernel does when the kernel cannot be asked", async () => {
  const direct = readProcessTable().get(process.pid)!;
  const unavailable = spyOn(darwinSystem, "readDarwinProcesses").mockReturnValue(null);
  try {
    expect(readProcessTable().get(process.pid)).toEqual(direct);
    const states = await readProcessGroupStates(direct.pgid);
    expect(states!.length).toBeGreaterThan(0);
    expect(unavailable).toHaveBeenCalledTimes(2);
  } finally {
    unavailable.mockRestore();
  }
});
