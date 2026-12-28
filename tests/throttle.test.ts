import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createThrottle,
  DARWIN_BACKGROUND_PRIORITY,
  DEFAULT_THROTTLE_FACTOR,
  priorityFromTaskInfo,
  PROC_TASKINFO_SIZE,
  readOwnPriority,
  throttleFactorFrom,
  type ThrottleHost,
} from "../src/throttle.js";
import { scaledUsageTimeoutMs, MAX_USAGE_TIMEOUT_SECONDS } from "../src/usage.js";
import { BRIDGE_CLOSE_ABANDON_MS, FORCE_KILL_DELAY_MS, PIPE_GIVE_UP_MS } from "../src/process-runner-exit.js";

/** A `proc_taskinfo` buffer with one value at the priority offset. */
const taskInfo = (priority: number, size = PROC_TASKINFO_SIZE): Uint8Array => {
  const buffer = new Uint8Array(size);
  if (size >= 96) new DataView(buffer.buffer).setInt32(92, priority, true);
  return buffer;
};

const fakeHost = (priorities: (number | null)[], environment: NodeJS.ProcessEnv = {}) => {
  const reports: string[] = [];
  let reads = 0;
  const host: ThrottleHost = {
    environment,
    readPriority: () => {
      reads += 1;
      return priorities.length > 1 ? priorities.shift()! : priorities[0]!;
    },
    report: (line) => void reports.push(line),
  };
  return { host, reports, reads: () => reads };
};

describe("codemux's own internal bounds when it runs throttled", () => {
  test("a normal process keeps every bound and prints nothing", () => {
    const { host, reports } = fakeHost([31]);
    const throttle = createThrottle(host);
    expect(throttle.boundMs(30_000)).toBe(30_000);
    expect(throttle.factor()).toBe(1);
    expect(reports).toEqual([]);
  });

  test("background priority multiplies the bounds and prints one line", () => {
    const { host, reports } = fakeHost([DARWIN_BACKGROUND_PRIORITY]);
    const throttle = createThrottle(host);
    expect(throttle.boundMs(30_000)).toBe(30_000 * DEFAULT_THROTTLE_FACTOR);
    expect(throttle.boundMs(5_000)).toBe(5_000 * DEFAULT_THROTTLE_FACTOR);
    expect(throttle.boundMs(250)).toBe(250 * DEFAULT_THROTTLE_FACTOR);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("background priority (PRI 4)");
    expect(reports[0]).toContain(`multiplied by ${DEFAULT_THROTTLE_FACTOR}`);
    expect(reports[0]).toContain("--timeout is unchanged");
    expect(reports[0]).toContain("CODEMUX_THROTTLE_FACTOR");
  });

  test("the move can come after start, and then stays in force without another read", () => {
    const { host, reports, reads } = fakeHost([31, 31, 4, 31]);
    const throttle = createThrottle(host);
    expect(throttle.boundMs(1_000)).toBe(1_000);
    expect(throttle.boundMs(1_000)).toBe(1_000);
    expect(throttle.boundMs(1_000)).toBe(4_000);
    const readsAtMove = reads();
    expect(throttle.boundMs(1_000)).toBe(4_000);
    expect(reads()).toBe(readsAtMove);
    expect(reports).toHaveLength(1);
  });

  test("an unreadable priority (another platform) is a normal process", () => {
    const { host, reports } = fakeHost([null]);
    expect(createThrottle(host).boundMs(30_000)).toBe(30_000);
    expect(reports).toEqual([]);
    expect(readOwnPriority("linux")).toBeNull();
  });

  test("the environment sets the factor or turns scaling off", () => {
    expect(throttleFactorFrom({})).toBe(DEFAULT_THROTTLE_FACTOR);
    expect(throttleFactorFrom({ CODEMUX_THROTTLE_FACTOR: "10" })).toBe(10);
    expect(throttleFactorFrom({ CODEMUX_THROTTLE_FACTOR: "2.5" })).toBe(2.5);
    for (const off of ["off", "OFF", "0", "1"]) expect(throttleFactorFrom({ CODEMUX_THROTTLE_FACTOR: off })).toBe(1);
    for (const bad of ["fast", "-3", "0.5", "101", "NaN"]) {
      expect(throttleFactorFrom({ CODEMUX_THROTTLE_FACTOR: bad })).toBe(DEFAULT_THROTTLE_FACTOR);
    }
    const scaled = fakeHost([4], { CODEMUX_THROTTLE_FACTOR: "10" });
    expect(createThrottle(scaled.host).boundMs(30_000)).toBe(300_000);
    expect(scaled.reports[0]).toContain("multiplied by 10");
    const off = fakeHost([4], { CODEMUX_THROTTLE_FACTOR: "off" });
    expect(createThrottle(off.host).boundMs(30_000)).toBe(30_000);
    expect(off.reports).toEqual([]);
    // Off reads no priority at all.
    expect(off.reads()).toBe(0);
  });

  test("the quota gate's usagemux timeout never passes what usagemux accepts, and an invalid one stays invalid", () => {
    // The preload turns scaling off, so the configured value comes back.
    expect(scaledUsageTimeoutMs(10_000)).toBe(10_000);
    const maxMs = MAX_USAGE_TIMEOUT_SECONDS * 1_000;
    expect(scaledUsageTimeoutMs(maxMs)).toBe(maxMs);
    expect(scaledUsageTimeoutMs(0)).toBe(0);
    expect(scaledUsageTimeoutMs(-5)).toBe(-5);
    expect(scaledUsageTimeoutMs(maxMs + 1)).toBe(maxMs + 1);
    expect(Number.isNaN(scaledUsageTimeoutMs(Number.NaN))).toBe(true);
  });
});

describe("a priority reading that cannot be trusted is unknown, not throttled", () => {
  test("a reading of the expected size in the priority range is used", () => {
    expect(priorityFromTaskInfo(PROC_TASKINFO_SIZE, taskInfo(31))).toBe(31);
    expect(priorityFromTaskInfo(PROC_TASKINFO_SIZE, taskInfo(4))).toBe(4);
    expect(priorityFromTaskInfo(PROC_TASKINFO_SIZE, taskInfo(1))).toBe(1);
    expect(priorityFromTaskInfo(PROC_TASKINFO_SIZE, taskInfo(127))).toBe(127);
  });

  test("a value outside 1 to 127 is rejected: zeroed padding, a counter, a negative", () => {
    for (const value of [0, -1, 128, 4096, -2147483648]) {
      expect(priorityFromTaskInfo(PROC_TASKINFO_SIZE, taskInfo(value))).toBeNull();
    }
  });

  test("a call that returned another size is rejected, whatever the buffer holds", () => {
    for (const written of [0, -1, 88, 92, 100]) expect(priorityFromTaskInfo(written, taskInfo(4))).toBeNull();
    expect(priorityFromTaskInfo(PROC_TASKINFO_SIZE, taskInfo(4, 92))).toBeNull();
  });

  test("an implausible reading from the host scales nothing and prints nothing", () => {
    for (const value of [0, -3, 128, 2.5, Number.NaN]) {
      const { host, reports } = fakeHost([value]);
      const throttle = createThrottle(host);
      expect(throttle.boundMs(30_000)).toBe(30_000);
      expect(throttle.factor()).toBe(1);
      expect(reports).toEqual([]);
    }
  });
});

describe("the experiment shutdown waits keep their order under every factor", () => {
  test("the bridge's abandonment is later than the server's drain plus the inventory recheck", () => {
    for (const factor of ["off", "1.5", "4", "7.3", "100"]) {
      const { host } = fakeHost([4], { CODEMUX_THROTTLE_FACTOR: factor });
      const scaled = createThrottle(host).boundMs;
      const serverDrain = scaled(FORCE_KILL_DELAY_MS) + scaled(PIPE_GIVE_UP_MS);
      // The runner's own cleanup deadline is the force-kill delay.
      expect(scaled(BRIDGE_CLOSE_ABANDON_MS)).toBeGreaterThan(scaled(FORCE_KILL_DELAY_MS));
      expect(scaled(BRIDGE_CLOSE_ABANDON_MS)).toBeGreaterThan(serverDrain + scaled(PIPE_GIVE_UP_MS));
    }
  });
});

describe("no call site reads a raw internal bound", () => {
  // Each constant below is defined once and read through its accessor.
  // A use outside the allowed files is a bound that would not scale.
  const RAW: Record<string, string[]> = {
    DEFAULT_VERSION_PROBE_TIMEOUT_MS: ["harness-compatibility.ts", "launch/probe-allowance.ts"],
    VERSION_VERDICT_PROBE_TIMEOUT_MS: ["harness-health-version.ts", "harness-health.ts", "doctor-machine-check.ts"],
    PROCESS_TABLE_TIMEOUT_MS: ["process-table.ts", "usage.ts", "launch/probe-allowance.ts"],
    PROCESS_GROUP_READ_MS: ["process-table.ts"],
    // The runner's grace waits. The experiment bridge, relay and server
    // read the accessors, so their waits scale with the runner's.
    FORCE_KILL_DELAY_MS: ["process-runner-exit.ts", "process-runner.ts", "usage.ts"],
    PIPE_GIVE_UP_MS: ["process-runner-exit.ts", "process-runner.ts", "usage.ts", "session/shutdown-grace.ts"],
    BRIDGE_CLOSE_ABANDON_MS: ["process-runner-exit.ts", "process-runner.ts"],
    SCODE_VERSION_TIMEOUT_MS: ["cli-runtime/scode.ts", "launch/probe-allowance.ts"],
    // The waits of `scode --version` and its one retry. The doctor's
    // environment row and the launch read them through internalBoundsMs.
    SCODE_VERSION_TIMEOUTS_MS: ["cli-runtime/scode-version-probe.ts", "cli-runtime/scode.ts", "doctor-environment.ts", "launch/probe-allowance.ts"],
    SESSION_KILL_GRACE_MS: ["hermetic-session-canary-driver.ts"],
    SESSION_DRAIN_GRACE_MS: ["hermetic-session-canary-driver.ts"],
    DEFAULT_SHUTDOWN_GRACE_MS: ["session/shutdown-grace.ts", "session/process.ts"],
    SIGNALED_PEER_WAIT_MS: ["process-runner-exit.ts"],
    USAGEMUX_SHUTDOWN_GRACE_MS: ["usage.ts", "launch/probe-allowance.ts"],
    USAGEMUX_TEARDOWN_MS: ["usage.ts", "launch/probe-allowance.ts"],
    USAGEMUX_VERSION_TIMEOUT_MS: ["usage.ts"],
    CLINE_HISTORY_TIMEOUT_MS: ["session/cline-history.ts"],
    COST_READ_TIMEOUT_MS: ["codex-native-cost.ts"],
    CALL_ID_TIMEOUT_MS: ["experiment-codex.ts", "experiment-kimi.ts"],
    LITELLM_HELPER_TIMEOUT_MS: ["own-route-litellm.ts", "launch/probe-allowance.ts"],
  };
  const root = join(import.meta.dir, "../src");
  const files = (readdirSync(root, { recursive: true }) as string[]).filter((name) => name.endsWith(".ts"));

  for (const [name, allowed] of Object.entries(RAW)) {
    test(`${name} is read only where it is defined or scaled`, () => {
      const users = files.filter((file) => {
        const code = readFileSync(join(root, file), "utf8")
          .split("\n")
          .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
          .join("\n");
        return new RegExp(`\\b${name}\\b`).test(code);
      });
      expect(users.map((file) => file.replaceAll("\\", "/")).sort()).toEqual([...allowed].sort());
    });
  }

  test("no external command runs under a bound written as a number", () => {
    // Linux only, where nothing is scaled; and a field of OpenHands' own file.
    const known = ["src/run-slot-directory.ts", "src/session/openhands-home.ts"];
    const repository = join(root, "..");
    const users = ["src", "scripts"].flatMap((folder) =>
      (readdirSync(join(repository, folder), { recursive: true }) as string[]).filter((name) => name.endsWith(".ts"))
        .map((name) => `${folder}/${name.replaceAll("\\", "/")}`))
      .filter((file) => /\b(timeout|timeoutMs)(: | = |: [\w.]+ \?\? )[1-9]/.test(readFileSync(join(repository, file), "utf8")));
    expect(users.sort()).toEqual(known);
  });

  test("every allowed file passes the constant to the bound helper or only declares it", () => {
    for (const [name, allowed] of Object.entries(RAW)) {
      for (const file of allowed) {
        const lines = readFileSync(join(root, file), "utf8").split("\n")
          .filter((line) => new RegExp(`\\b${name}\\b`).test(line) && !/^\s*(\*|\/\/|\/\*)/.test(line));
        for (const line of lines) {
          const fine =
            line.includes("internalBoundMs(") ||
            line.includes("internalBoundsMs(") ||
            // A `bounds: BoundsReader` parameter, which defaults to internalBoundsMs.
            /\bbounds\(/.test(line) ||
            // Handed with that `bounds` parameter to an allowance helper,
            // which passes both to the one `bounds` call in
            // versionGateAllowanceWith (tests/throttle-single-read.test.ts).
            /\b(versionGate|launchProbe)AllowanceWith\(\w+, (\{[^}]*\}, )?bounds, /.test(line) ||
            new RegExp(`^(export )?const ${name} = `).test(line) ||
            /^\s*(import|export) /.test(line) ||
            // A line of an import or export list: names only.
            /^\s*(\w+, )*\w+,?$/.test(line);
          expect({ file, line: line.trim(), fine }).toEqual({ file, line: line.trim(), fine: true });
        }
      }
    }
  });
});
