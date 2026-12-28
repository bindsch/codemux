import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createThrottle, throttleHost, type ThrottleHost } from "../src/throttle.js";
import { probeEnvironment } from "../src/environment.js";
import { assertSupportedHarnessVersion, probeHarnessVersion, VersionProbeTimeoutError } from "../src/harness-compatibility.js";
import { terminationBounds } from "../src/process-runner-exit.js";
import { doctorUsageBudget, getUsagemuxProcessTimeout, scaledUsageTimeoutMs, usagemuxRecheckReserve, MAX_USAGE_TIMEOUT_SECONDS } from "../src/usage.js";
import { outerAllowanceSeconds } from "../scripts/live-gate/outer-allowance.js";

// Review round 3 of the timing change. Until background priority is first
// seen, every bound read asks for the priority again, so two reads for one
// wait can return one bound unscaled and the other scaled.

describe("the bounds of one wait come from one reading of the throttle factor", () => {
  test("boundsMs reads the priority once, also when the move lands right after", () => {
    const priorities = [31, 4];
    let reads = 0;
    const host: ThrottleHost = {
      environment: {},
      readPriority: () => {
        reads += 1;
        return priorities.length > 1 ? priorities.shift()! : priorities[0]!;
      },
      report: () => {},
    };
    const throttle = createThrottle(host);
    // Two separate boundMs calls here would return 2000 and 12000.
    expect(throttle.boundsMs(2_000, 3_000)).toEqual([2_000, 3_000]);
    expect(reads).toBe(1);
    expect(throttle.boundsMs(2_000, 3_000)).toEqual([8_000, 12_000]);
  });
});

// Each test below passes the `boundsMs` of its own throttle. The process-wide
// throttle is never moved: once it has seen background priority it stays
// scaled for every later test file that clears CODEMUX_THROTTLE_FACTOR.
const throttleWith = (priorities: number[]) => {
  let reads = 0;
  const throttle = createThrottle({
    environment: {},
    readPriority: () => {
      reads += 1;
      return priorities.length > 1 ? priorities.shift()! : priorities[0]!;
    },
    report: () => {},
  });
  return { bounds: throttle.boundsMs, reads: () => reads };
};

describe("call sites under a move to background priority", () => {
  test("one termination's SIGKILL delay and pipe give-up agree when the move lands between two reads", () => {
    // The first priority read is normal and the next is background. The
    // code before the fix read the SIGKILL delay (2 s), then the give-up
    // wait from two more reads (8 s + 4 s).
    const { bounds, reads } = throttleWith([31, 4]);
    expect(terminationBounds(bounds)).toEqual({ forceKillMs: 2_000, giveUpMs: 3_000 });
    expect(reads()).toBe(1);
    expect(terminationBounds(bounds)).toEqual({ forceKillMs: 8_000, giveUpMs: 12_000 });
  });

  test("doctor's usage query is allowed as long as a launch's on a throttled host (finding 1)", () => {
    const { bounds } = throttleWith([4]);
    // quota.timeoutSeconds 75 at factor 4: the launch gate gives usagemux
    // 300 s (the scaled 300 s, at the cap) and its process 300 s plus the
    // 20 s scaled grace (src/quota-gate.ts, getUsagemuxProcessTimeout).
    const launchProcessMs = 300_000 + 20_000;
    const budget = doctorUsageBudget(75, 30, bounds);
    // usagemux refuses a --timeout over 300 s, so the query stays at it.
    expect(budget.queryMs).toBe(MAX_USAGE_TIMEOUT_SECONDS * 1_000);
    // The process bound is what stops a read: doctor's is the launch's.
    expect(budget.processMs).toBe(launchProcessMs);
    // A read that takes 310 s passes the launch gate and is inside the
    // row's launch budget, so the row does not call it unreadable.
    expect(budget.launchBudgetSeconds).toBe(320);
    expect(310).toBeLessThanOrEqual(budget.launchBudgetSeconds!);
    expect(budget).toMatchObject({ configuredSeconds: 300, graceSeconds: 20 });

    // Below the cap the row waits for the launch's timeout or the client's
    // known answer time, whichever is longer, and never less than a launch
    // (40 s scaled timeout plus the 20 s grace).
    const small = doctorUsageBudget(10, 30, bounds);
    expect(small).toEqual({ configuredSeconds: 40, graceSeconds: 20, launchBudgetSeconds: 60, queryMs: 120_000, processMs: 140_000 });
    expect(doctorUsageBudget(null, 30, bounds)).toMatchObject({ configuredSeconds: null, launchBudgetSeconds: null, queryMs: 120_000 });
  });

  test("a quota recheck's teardown and shutdown grace come from one reading (2.3.1 merge review, finding 7)", () => {
    // Two reads returned the teardown unscaled (3 s) and the grace scaled (20 s).
    const { bounds, reads } = throttleWith([31, 4]);
    expect(usagemuxRecheckReserve(bounds, "linux")).toEqual({ teardownMs: 3_000, graceMs: 5_000 });
    expect(reads()).toBe(1);
    expect(usagemuxRecheckReserve(bounds, "linux")).toEqual({ teardownMs: 12_000, graceMs: 20_000 });
    // The recheck sets aside these two and reads no bound of its own for them.
    const gate = readFileSync(join(import.meta.dir, "../src/quota-gate.ts"), "utf8");
    expect(gate.match(/usagemuxRecheckReserve\(\)/g)).toHaveLength(1);
    expect(gate).not.toContain("usagemuxShutdownGraceMs");
  });

  test("an unthrottled doctor query is the launch's own query or the client's longer answer time", () => {
    // Review of 2026-12-28, round 5: doctor gave usagemux 65 s, so it could
    // call a reading healthy that a launch, which gives 60 s, times out on.
    expect(doctorUsageBudget(60, 60)).toEqual({ configuredSeconds: 60, graceSeconds: 5, launchBudgetSeconds: 65, queryMs: 60_000, processMs: 65_000 });
    expect(doctorUsageBudget(60, 90).queryMs).toBe(90_000);
    // The unscaled launch: usagemux gets 60 s, its process 65 s.
    expect(getUsagemuxProcessTimeout(scaledUsageTimeoutMs(60_000))).toBe(65_000);
  });

  test("the live gate's outer allowance covers the scaled version probes too (finding 5)", () => {
    // kimi: a 30 s version bound, 120 s scaled; the retry runs under 360 s.
    // The scode probes scaled: three --version of 120 s with a 360 s retry
    // and two --help of 120 s, 1,680 s. The grace is 120 s scaled.
    expect(outerAllowanceSeconds("kimi", 600, 1, throttleWith([4]).bounds)).toBe(600 + 120 + 360 + 1_680 + 120);
  });

  test("the live gate's outer allowance reads the throttle factor once (review round 1 of release 2.3.0)", () => {
    // The first priority read is normal and the next is background. The
    // code before the fix read the grace first (30 s, unscaled) and the
    // version bound in a second call (scaled): 600 + 480 + 30.
    const { bounds, reads } = throttleWith([31, 4]);
    expect(outerAllowanceSeconds("kimi", 600, 1, bounds)).toBe(600 + 120 + 420 + 30);
    expect(reads()).toBe(1);
    // Every part is scaled from the next reading on.
    expect(outerAllowanceSeconds("kimi", 600, 1, bounds)).toBe(600 + 480 + 1_680 + 120);
    // The function hands `bounds` to one helper and never calls it itself,
    // and that helper calls it once, so nothing can be read twice.
    const body = readFileSync(join(import.meta.dir, "../scripts/live-gate/outer-allowance.ts"), "utf8")
      .split("export function outerAllowanceSeconds(")[1]!;
    expect(body.match(/\bbounds\b(?!:)/g)).toEqual(["bounds"]);
    expect(body).toContain("launchProbeAllowanceWith(agent, { ...probes, sandboxed: true }, bounds, ");
    // The shared helper (also the session check's) does the same.
    const shared = readFileSync(join(import.meta.dir, "../src/launch/probe-allowance.ts"), "utf8")
      .split("export const launchProbeAllowanceWith = ")[1]!.split("\n};")[0]!;
    expect(shared.match(/\bbounds\b(?!:)/g)).toEqual(["bounds"]);
    expect(shared).toContain("versionGateAllowanceWith(agent, bounds, ");
    const session = readFileSync(join(import.meta.dir, "../src/hermetic-session-canary-driver.ts"), "utf8")
      .split("export function sessionCanaryAllowanceMs(")[1]!.split("\n}\n")[0]!;
    expect(session.match(/\bbounds\b(?!:)/g)).toEqual(["bounds"]);
    expect(session).toContain("launchProbeAllowanceWith(agent, { sandboxed: true, quotaSeconds }, bounds, ");
    const helper = readFileSync(join(import.meta.dir, "../src/harness-compatibility.ts"), "utf8")
      .split("export const versionGateAllowanceWith = ")[1]!.split("\n};")[0]!;
    expect(helper.match(/\bbounds\(/g)).toHaveLength(1);
  });
});

describe("bounds an outer caller took from one reading (review of the parity merge, round 2)", () => {
  test("the launch gate's retry is three times the first bound, also when the move lands between the two (finding 3)", async () => {
    // The process-wide throttle reads its host at each call: background
    // priority from the second reading on, and reset to a factor of 1 after.
    const waits: number[] = [];
    const binary = process.execPath;
    const run = (async (_command: string[], options: { timeoutMs: number }) => {
      waits.push(options.timeoutMs);
      process.env.CODEMUX_THROTTLE_FACTOR = "4"; // the move to background priority
      return { stdout: "", stderr: "", exitCode: 124, success: false, timedOut: true };
    }) as never;
    const saved = { factor: process.env.CODEMUX_THROTTLE_FACTOR, readPriority: throttleHost.readPriority, report: throttleHost.report };
    process.env.CODEMUX_THROTTLE_FACTOR = "off";
    throttleHost.readPriority = () => 4;
    throttleHost.report = () => {};
    try {
      await expect(assertSupportedHarnessVersion({
        agent: "cline", binary, binaryName: "cline", workdir: process.cwd(), override: false,
        probeEnvironment: probeEnvironment({ PATH: "/usr/bin:/bin" }), probe: { run },
      })).rejects.toBeInstanceOf(VersionProbeTimeoutError);
    } finally {
      throttleHost.readPriority = saved.readPriority;
      throttleHost.report = saved.report;
      if (saved.factor === undefined) delete process.env.CODEMUX_THROTTLE_FACTOR;
      else process.env.CODEMUX_THROTTLE_FACTOR = saved.factor;
    }
    expect(waits).toEqual([30_000, 90_000]);
  });

  test("a version read outside the gate takes both waits from one reading", async () => {
    const { bounds, reads } = throttleWith([31, 4]);
    const waits: number[] = [];
    const run = (async (_command: string[], options: { timeoutMs: number }) => {
      waits.push(options.timeoutMs);
      return { stdout: "", stderr: "", exitCode: 124, success: false, timedOut: true };
    }) as never;
    const contract = { versionArgs: ["--version"], pattern: /(x)/ };
    await expect(probeHarnessVersion("/bin/none", contract, "/", probeEnvironment({ PATH: "/bin" }), "none", { run }, bounds))
      .rejects.toBeInstanceOf(VersionProbeTimeoutError);
    expect(waits).toEqual([30_000, 90_000]);
    expect(reads()).toBe(1);
  });

  test("the recheck reserve covers the process-table reads of the stop on macOS (finding 4)", () => {
    const { bounds } = throttleWith([31]);
    // Three reads of 1 s and then 5 s, besides the 3 s of teardown.
    expect(usagemuxRecheckReserve(bounds, "darwin")).toEqual({ teardownMs: 3_000 + 3 * 6_000, graceMs: 5_000 });
    expect(usagemuxRecheckReserve(throttleWith([4]).bounds, "darwin")).toEqual({ teardownMs: 4 * 21_000, graceMs: 20_000 });
  });
});

describe("no wait reads the same bound twice (finding 2)", () => {
  const ACCESSORS = [
    "forceKillDelayMs", "pipeGiveUpMs", "sessionPipeGiveUpMs", "processTableBoundMs",
    "usagemuxShutdownGraceMs", "usagemuxTeardownMs", "defaultShutdownGraceMs",
    "usagemuxRecheckReserve",
  ];
  /** Two reads this close together belong to one wait. */
  const WINDOW = 12;
  const root = join(import.meta.dir, "..");
  const files = ["src", "scripts"].flatMap((folder) =>
    (readdirSync(join(root, folder), { recursive: true }) as string[])
      .filter((name) => name.endsWith(".ts"))
      .map((name) => join(folder, name))
  );

  test("each accessor is called at most once within a wait's lines", () => {
    const repeated: string[] = [];
    for (const file of files) {
      const lines = readFileSync(join(root, file), "utf8").split("\n");
      for (const name of ACCESSORS) {
        const call = new RegExp(`\\b${name}\\(\\)`, "g");
        let last = -Infinity;
        lines.forEach((line, index) => {
          if (/^\s*(\*|\/\/|\/\*)/.test(line)) return;
          const count = line.match(call)?.length ?? 0;
          if (count === 0) return;
          if (count > 1 || index - last <= WINDOW) repeated.push(`${file}:${index + 1} ${name}`);
          last = index;
        });
      }
    }
    expect(repeated).toEqual([]);
  });

  test("the process-table read takes its bound once", () => {
    const body = readFileSync(join(root, "src/process-table.ts"), "utf8").split("export function readProcessTable(")[1]!.split("\n}\n")[0]!;
    expect(body.match(/processTableBoundMs\(\)/g)).toHaveLength(1);
  });
});
