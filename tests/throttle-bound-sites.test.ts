// Every place that reads a time bound scaled by the throttle factor, with the
// reason one reading suffices there. Until background priority is first seen,
// each read asks for the priority again, so two bounds that must agree can
// come out unscaled and scaled (review of 2026-12-28, edges 6; three rounds
// before it found one more site each). A new site fails this test until it is
// judged and listed.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { signaledPeerWaitMs, terminationBounds } from "../src/process-runner-exit.js";
import { beginCapturedCommand, endCapturedCommand, finishSignaledRun, noteSignaledRun } from "../src/process-runner-signals.js";
import { captureThrottleReading, forgetThrottleForTests, internalBoundMs, internalBoundsMs, internalBoundSeconds, throttleHost, withOneThrottleReading } from "../src/throttle.js";
import { scaledUsageTimeoutMs, usagemuxRecheckReserve } from "../src/usage.js";

/** Runs `body` with a process-wide factor that `move` raises from 1 to 4.
 * The priority stays the background one, so only the configured factor moves. */
async function withMove<T>(body: (move: () => void) => Promise<T> | T): Promise<T> {
  const saved = { factor: process.env.CODEMUX_THROTTLE_FACTOR, readPriority: throttleHost.readPriority, report: throttleHost.report };
  process.env.CODEMUX_THROTTLE_FACTOR = "off";
  throttleHost.readPriority = () => 4;
  throttleHost.report = () => {};
  try { return await body(() => { process.env.CODEMUX_THROTTLE_FACTOR = "4"; }); }
  finally {
    forgetThrottleForTests();
    throttleHost.readPriority = saved.readPriority;
    throttleHost.report = saved.report;
    if (saved.factor === undefined) delete process.env.CODEMUX_THROTTLE_FACTOR; else process.env.CODEMUX_THROTTLE_FACTOR = saved.factor;
  }
}

describe("one reading held over an operation", () => {
  test("every bound inside it, after an await and in a timer too, is scaled the same", async () => {
    await withMove(async (move) => {
      const seen = await withOneThrottleReading(async () => {
        const first = internalBoundMs(1_000);
        move();
        await Bun.sleep(1);
        const inTimer = await new Promise<number>((resolve) => { setTimeout(() => resolve(internalBoundMs(1_000)), 1); });
        // An operation inside another keeps the outer one's reading.
        const nested = withOneThrottleReading(() => internalBoundsMs(1_000, 2_000));
        return [first, inTimer, ...nested, internalBoundSeconds(1)];
      });
      expect(seen).toEqual([1_000, 1_000, 1_000, 2_000, 1]);
      // Outside it, the next reading is a new one.
      expect(internalBoundMs(1_000)).toBe(4_000);
    });
  });

  test("a quota recheck's reserve covers the query and the teardown read later (edges 6)", async () => {
    await withMove((move) => {
      withOneThrottleReading(() => {
        const { teardownMs } = usagemuxRecheckReserve(undefined, "linux");
        move();
        expect(scaledUsageTimeoutMs(10_000)).toBe(10_000);
        expect(terminationBounds().giveUpMs).toBeLessThanOrEqual(teardownMs);
      });
    });
    const gate = readFileSync(join(import.meta.dir, "../src/quota-gate.ts"), "utf8");
    expect(gate).toContain("withOneThrottleReading(() => judgeQuotaHeadroom(agent, policy, environment, recheck))");
    // Nothing else enters the gate, so no path goes around the held reading.
    expect(gate.match(/judgeQuotaHeadroom\b/g)).toHaveLength(2);
  });

  test("the time a signaled run gives its peers is on the reading their stop and cleanup use", async () => {
    await withMove((move) => {
      const onSignal = (): void => {};
      beginCapturedCommand(onSignal);
      noteSignaledRun();
      const peerWaitMs = signaledPeerWaitMs();
      move();
      expect(terminationBounds()).toEqual({ forceKillMs: 2_000, giveUpMs: 3_000 });
      expect(terminationBounds().giveUpMs).toBeLessThan(peerWaitMs);
      expect(finishSignaledRun()).toBe(true);
      endCapturedCommand(onSignal);
      // The shutdown is over: a new wait reads afresh.
      expect(terminationBounds().forceKillMs).toBe(8_000);
    });
  });

  test("a test's move does not scale the bounds of later tests", async () => {
    await withMove((move) => { move(); expect(internalBoundMs(1_000)).toBe(4_000); });
    const { readPriority } = throttleHost;
    throttleHost.readPriority = () => 31;
    try { expect(internalBoundMs(1_000)).toBe(1_000); } finally { throttleHost.readPriority = readPriority; }
  });

  test("a captured reading runs later work on it", async () => {
    await withMove((move) => {
      const held = captureThrottleReading();
      move();
      expect(held(() => internalBoundMs(1_000))).toBe(1_000);
    });
  });
});

const ACCESSORS = [
  "internalBoundMs", "internalBoundsMs", "internalBoundSeconds", "throttleFactor", "forceKillDelayMs", "pipeGiveUpMs",
  "bridgeCloseAbandonMs", "leftoverOutputMs", "signaledPeerWaitMs", "terminationBounds", "shutdownBoundsMs", "processTableBoundMs",
  "processTableWaitsMs", "graceReadBoundMs", "sessionPipeGiveUpMs", "defaultShutdownGraceMs", "usagemuxShutdownGraceMs",
  "usagemuxRecheckReserve", "scaledUsageTimeoutMs", "getUsagemuxProcessTimeout", "doctorUsageBudget",
];

/** File, number of reads outside comments and imports, and why they need not agree or do. */
const SITES: Record<string, [number, string]> = {
  "scripts/check-scode-version.ts": [1, "one probe, one bound"],
  "scripts/live-gate/candidate.ts": [1, "one command, one bound"],
  "scripts/live-gate/contracts.ts": [1, "one command, one bound"],
  "scripts/live-gate/options.ts": [1, "one default, read once at startup"],
  "scripts/live-gate/outer-allowance.ts": [1, "hands one reader to the shared helper, which calls it once (throttle-single-read.test.ts)"],
  "scripts/live-gate/run.ts": [1, "one wait, one bound"],
  "scripts/live-gate/runner.ts": [1, "terminationBounds once per run; its three waits share it"],
  "src/bounded-exit.ts": [1, "counted from the SIGKILL, added to nothing and compared with nothing"],
  "src/cli-runtime/scode.ts": [3, "three separate probes; the retries of one come from one internalBoundsMs"],
  "src/codex-native-cost.ts": [2, "the peer wait, on the shutdown's reading, and the one timer of the cost read"],
  "src/doctor-environment.ts": [2, "both waits of the version probe from one internalBoundsMs, and the sandbox test command's own bound"],
  "src/doctor-harness-row.ts": [1, "doctorUsageBudget computes every part from one reading"],
  "src/doctor-machine-check.ts": [1, "one probe, one bound"],
  "src/doctor-spend.ts": [1, "one command, one bound"],
  "src/experiment-bridge.ts": [2, "the close bound and the recheck wait, both on the reading captured at close"],
  "src/experiment-codex.ts": [1, "one timer for each call"],
  "src/experiment-kimi-run.ts": [1, "one deadline"],
  "src/experiment-kimi.ts": [1, "one timer for each call"],
  "src/experiment-relay.ts": [1, "one wait, one bound"],
  "src/experiment-server.ts": [1, "one drain deadline from one terminationBounds, on the bridge's reading"],
  "src/harness-compatibility.ts": [2, "a default reader called once per gate, and one probe's bound"],
  "src/harness-health-version.ts": [1, "one probe, one bound"],
  "src/hermetic-session-canary-driver.ts": [4, "a default reader called once, the stop and the give-up under one held reading, and the drain after both"],
  "src/own-route-litellm.ts": [1, "one probe, one bound"],
  "src/process-guarded-wait.ts": [1, "one grace for the SIGKILL timer and the deadline"],
  "src/process-runner-exit.ts": [7, "the accessors themselves; the ones a shutdown compares use its reading"],
  "src/process-runner-signals.ts": [2, "shutdownBoundsMs: the shutdown's reading, or a new one"],
  "src/process-runner.ts": [8, "re-exports, one cached terminationBounds, and three separate waits; the peer wait is on the shutdown's reading"],
  "src/process-table.ts": [8, "the accessors, and one read of the bound in each table, group and start-time read"],
  "src/process-tree.ts": [2, "the grace read's cap and the table read's bound, under one held reading"],
  "src/quota-gate.ts": [3, "the whole gate runs under one held reading"],
  "src/session/aider-finalize.ts": [1, "one grace, kept in a constant"],
  "src/session/cli-request.ts": [1, "the default grace of the session, read once"],
  "src/session/cline-history.ts": [1, "one command, one bound"],
  "src/session/opencode-finalize.ts": [1, "one grace, kept in a constant"],
  "src/session/process.ts": [2, "the default grace in the constructor; one give-up for the reads and the writer"],
  "src/session/shutdown-grace.ts": [2, "the accessors themselves"],
  "src/session/turn-driver-core.ts": [1, "one grace, kept in a constant"],
  "src/usage.ts": [8, "the accessors; the version probe's retry is computed from its first bound; each budget function takes one reader and calls it once, and the gate's calls share a held reading"],
  "src/verify.ts": [1, "one command, one bound"],
};

test("every site that reads a scaled bound is listed with the reason one reading suffices", () => {
  const root = join(import.meta.dir, "..");
  const call = new RegExp(`(?<!function )\\b(?:${ACCESSORS.join("|")})\\b(?=\\(|;|,|\\))`, "g");
  const found: Record<string, number> = {};
  for (const folder of ["src", "scripts"]) for (const name of readdirSync(join(root, folder), { recursive: true, encoding: "utf8" })) {
    const file = join(folder, name);
    if (!name.endsWith(".ts") || file === join("src", "throttle.ts")) continue;
    const text = readFileSync(join(root, file), "utf8").replace(/^import [\s\S]*?;$/gm, "")
      .split("\n").filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line)).join("\n").replace(/\s\/\/ .*$/gm, "");
    const count = text.match(call)?.length ?? 0;
    if (count > 0) found[file] = count;
  }
  expect(found).toEqual(Object.fromEntries(Object.entries(SITES).map(([file, [count]]) => [file, count])));
});
