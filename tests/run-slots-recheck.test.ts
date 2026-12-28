import { describe, expect, test } from "bun:test";
import { TIMEOUT_EXIT_CODE } from "../src/process-runner.js";
import { launchInRunSlot, type RunSlot } from "../src/run-slots.js";
import type { BaseAdapter } from "../src/adapters/base.js";
import type { RunRequest, RunResult } from "../src/types.js";

// The quota recheck after a run-slot wait, and the exemption a launch that
// holds a slot gives its agent (src/run-slots.ts, src/quota-gate.ts).

describe("the quota recheck after a run-slot wait", () => {
  const adapter = {} as BaseAdapter;
  const ok: RunResult = { stdout: "answer", stderr: "", exitCode: 0, success: true };

  function slot(waitedMs: number, released: { count: number }): RunSlot {
    return { index: 0, waitedMs, waited: waitedMs > 0, release: () => { released.count += 1; } };
  }

  // A stand-in for run-command's preflight: it counts the quota rechecks
  // (made only after a wait) and the version checks (made every time).
  function preflightRecorder(onRecheck: (ms?: number) => Promise<void> = async () => {}) {
    const calls = { rechecks: 0, versionChecks: 0 };
    const preflight = async ({ waited, timeoutMs }: { waited: boolean; timeoutMs?: number }) => {
      if (waited) { calls.rechecks += 1; await onRecheck(timeoutMs); }
      calls.versionChecks += 1;
      return { harnessVersion: "9.9.9" };
    };
    return { calls, preflight };
  }

  test("the quota gate is checked again after a wait, and not without one", async () => {
    // Regression (review round 3): a queued run launched on a quota
    // decision taken before its wait.
    const { calls, preflight } = preflightRecorder();
    const base = { environment: {}, directory: "/x", launch: async () => ok, preflight };
    await launchInRunSlot(2, adapter, {} as RunRequest, { sandbox: false, requestedAutonomy: "read-only" },
      { ...base, acquire: async () => slot(0, { count: 0 }) });
    expect(calls.rechecks).toBe(0);
    await launchInRunSlot(2, adapter, {} as RunRequest, { sandbox: false, requestedAutonomy: "read-only" },
      { ...base, acquire: async () => slot(50, { count: 0 }) });
    expect(calls.rechecks).toBe(1);
    const released = { count: 0 };
    let launched = false;
    const refusing = preflightRecorder(async () => { throw new Error("quota below the ceiling"); });
    await expect(launchInRunSlot(2, adapter, {} as RunRequest, { sandbox: false, requestedAutonomy: "read-only" },
      { environment: {}, directory: "/x", acquire: async () => slot(50, released),
        launch: async () => { launched = true; return ok; }, preflight: refusing.preflight })).rejects.toThrow("quota below the ceiling");
    expect(launched).toBe(false);
    expect(released.count).toBe(1);
  });

  test("options the checks return reach the launch, with and without a cap", async () => {
    // The seam only: production checks the version before the slot and
    // refuses a changed binary after it (see "the harness binary after a
    // wait" below), but launch options from the checks must still arrive.
    const order: string[] = [];
    let launchedWith: string | null | undefined;
    await launchInRunSlot(2, adapter, {} as RunRequest, { sandbox: false, requestedAutonomy: "read-only" },
      { environment: {}, directory: "/x",
        acquire: async () => { order.push("slot"); return slot(50, { count: 0 }); },
        preflight: async () => { order.push("version"); return { harnessVersion: "2.0.0" }; },
        launch: async (_a, _r, o) => { order.push("launch"); launchedWith = o.harnessVersion; return ok; } });
    expect(order).toEqual(["slot", "version", "launch"]);
    // Regression (review round 11): the real clock is fractional, and the
    // process runner refuses a non-integer timeout.
    const timeouts: (number | undefined)[] = [];
    for (const waited of [false, true]) {
      await launchInRunSlot(2, adapter, { agent: "claude" } as RunRequest,
        { sandbox: false, requestedAutonomy: "read-only", timeoutMs: 5_000 },
        { environment: {}, directory: "/x",
          acquire: async () => ({ index: 0, waitedMs: waited ? 12.375 : 0.003, waited, release: () => {} }),
          launch: async (_a, r, o) => { timeouts.push(r.timeoutMs, o.timeoutMs); return ok; } });
    }
    // [request, options] per run: an uncontended run keeps its request and
    // its 5 s; one that waited gets whole milliseconds on a copy.
    expect(timeouts.slice(0, 2)).toEqual([undefined, 5_000]);
    expect(Number.isInteger(timeouts[2])).toBe(true);
    expect(timeouts[3]).toBe(timeouts[2]);
    expect(launchedWith).toBe("2.0.0");
    // Without a cap the version is still checked, right before the launch.
    await launchInRunSlot(undefined, adapter, {} as RunRequest, { sandbox: false, requestedAutonomy: "read-only" },
      { environment: {}, directory: "/x", preflight: async () => ({ harnessVersion: "3.0.0" }),
        launch: async (_a, _r, o) => { launchedWith = o.harnessVersion; return ok; } });
    expect(launchedWith).toBe("3.0.0");
  });

  test("the recheck gets the time left and cannot push the run past its timeout", async () => {
    // Regression (review round 4): the recheck ran a full quota query
    // after a long wait, so a 61 s run answered after about 120 s.
    let now = 0;
    let given: number | undefined;
    let launched = false;
    const { preflight } = preflightRecorder(async (ms) => { given = ms; now += ms ?? 0; });
    const result = await launchInRunSlot(2, adapter, {} as RunRequest,
      { sandbox: false, requestedAutonomy: "read-only", timeoutMs: 61_000 },
      { environment: {}, directory: "/x", now: () => now, preflight,
        acquire: async () => { now = 60_500; return slot(60_500, { count: 0 }); },
        launch: async () => { launched = true; return ok; } });
    expect(given).toBe(500);
    expect(launched).toBe(false);
    expect(result.exitCode).toBe(TIMEOUT_EXIT_CODE);
  });

  test("a slot taken on the first pass skips the recheck, even when that took a millisecond", async () => {
    // Regression (review round 4): waitedMs of 1 on an uncontended run ran
    // a second quota query.
    const { calls, preflight } = preflightRecorder();
    await launchInRunSlot(2, adapter, {} as RunRequest, { sandbox: false, requestedAutonomy: "read-only" },
      { environment: {}, directory: "/x", launch: async () => ok, preflight,
        acquire: async () => ({ index: 0, waitedMs: 1, waited: false, release: () => {} }) });
    expect(calls.rechecks).toBe(0);
    expect(calls.versionChecks).toBe(1);
  });

  test("an acquisition error after a wait still checks the quota again", async () => {
    // Regression (review round 6): the error path launched on the pre-wait
    // quota decision.
    let launched = false;
    const { calls, preflight } = preflightRecorder(async () => { throw new Error("quota below the ceiling"); });
    await expect(launchInRunSlot(2, adapter, {} as RunRequest, { sandbox: false, requestedAutonomy: "read-only" },
      { environment: {}, directory: "/x", warn: () => {}, acquire: async () => { throw new Error("gone"); }, preflight,
        launch: async () => { launched = true; return ok; } })).rejects.toThrow("quota below the ceiling");
    expect(calls.rechecks).toBe(1);
    expect(launched).toBe(false);
  });

  test("time used by the checks after a wait is reported as such, not as a slot wait", async () => {
    // Regression (review round 6): a slot was taken, the recheck used the
    // rest of the budget, and the run said no slot became free.
    let now = 0;
    const { preflight } = preflightRecorder(async () => { now += 100; });
    const result = await launchInRunSlot(2, adapter, { agent: "claude", resultJson: true } as RunRequest,
      { sandbox: false, requestedAutonomy: "read-only", timeoutMs: 1_000 },
      { environment: {}, directory: "/x", now: () => now, preflight,
        acquire: async () => { now = 900; return slot(900, { count: 0 }); }, launch: async () => ok });
    expect(result.exitCode).toBe(TIMEOUT_EXIT_CODE);
    expect(result.stderr).toContain("the checks after the run-slot wait used the rest of the 1 s timeout");
    expect(JSON.parse(result.stdout).codemux.failure_code).toBe("preflight_timeout");
  });

  test("an exempt run passes the exemption on to its own agent", async () => {
    // Regression (review round 8): a nested run took no slot and so did not
    // inject CODEMUX_RUN_SLOTS=0; under a scrubbing sandbox its agent lost
    // the exemption and the next level waited on the ancestor's slot.
    const held: Array<boolean | undefined> = [];
    const record = async (_a: unknown, _r: unknown, o: { runSlotHeld?: boolean }) => { held.push(o.runSlotHeld); return ok; };
    for (const value of ["0", "off", undefined]) {
      await launchInRunSlot(4, adapter, {} as RunRequest, { sandbox: false, requestedAutonomy: "read-only" },
        { environment: value === undefined ? {} : { CODEMUX_RUN_SLOTS: value }, directory: "/x",
          acquire: async () => slot(0, { count: 0 }), launch: record });
    }
    expect(held).toEqual([true, true, true]);
    await launchInRunSlot(undefined, adapter, {} as RunRequest, { sandbox: false, requestedAutonomy: "read-only" },
      { environment: {}, directory: "/x", launch: record });
    expect(held[3]).toBe(false);
  });
});

describe("the exemption under a scrubbing sandbox", () => {
  test("it is injected, so --keep-env keeps it", async () => {
    // Regression (review round 4): only the ambient environment carried
    // it, and --sandbox-scrub-env or an untrusted sandbox stripped it.
    const { runSlotExemption } = await import("../src/environment.js");
    const { withKeepEnvExemption } = await import("../src/sandbox.js");
    expect(runSlotExemption(false)).toEqual({});
    const injected = runSlotExemption(true);
    for (const options of [{ scrubEnv: true }, { trust: "untrusted" as const }]) {
      expect(withKeepEnvExemption(options, injected, false).keepEnv).toEqual(["CODEMUX_RUN_SLOTS"]);
    }
  });
});

describe("the post-wait quota recheck", () => {
  test("its budget leaves room for the runner's teardown", async () => {
    const { USAGEMUX_TEARDOWN_MS } = await import("../src/usage.js");
    const { FORCE_KILL_DELAY_MS, PIPE_GIVE_UP_MS } = await import("../src/process-runner-exit.js");
    expect(USAGEMUX_TEARDOWN_MS).toBe(FORCE_KILL_DELAY_MS + PIPE_GIVE_UP_MS);
  });
});

describe("CODEMUX_RUN_SLOTS through the CLI", () => {
  test("an invalid value is a request error, refused before the availability check", async () => {
    // Regression (review round 8): the variable was read only at launch, so
    // a missing harness answered "is not installed" (exit 1) first.
    const { runCli } = await import("./helpers/cli.js");
    const outcome = await runCli(
      ["run", "--no-sandbox", "--auto", "high", "-a", "goose", "-p", "test"],
      { CODEMUX_RUN_SLOTS: "invalid" }
    );
    expect(outcome.exitCode).toBe(64);
    expect(outcome.stderr).toContain("CODEMUX_RUN_SLOTS must be");
    expect(outcome.stderr).not.toContain("is not installed");
  });
});

describe("the harness binary after a wait", () => {
  test("a binary replaced or removed during the wait reads as changed; an untouched one does not", async () => {
    // Regression (review round 10): probing the version again after a wait
    // needed a bound, ran on uncancelled after the deadline, and failed open
    // when it timed out. The check before the wait stands, and the run is
    // refused when the binary it covered changed.
    const { mkdtempSync, writeFileSync, renameSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { watchBinaries } = await import("../src/run-slots.js");
    const dir = mkdtempSync(join(tmpdir(), "codemux-watch-"));
    const path = join(dir, "harness");
    try {
      writeFileSync(path, "#!/bin/sh\necho 1.0\n", { mode: 0o755 });
      const untouched = watchBinaries([path]);
      expect(untouched()).toBe(false);
      writeFileSync(join(dir, "next"), "#!/bin/sh\necho 2.0\n", { mode: 0o755 });
      renameSync(join(dir, "next"), path);
      expect(untouched()).toBe(true);
      const removed = watchBinaries([path]);
      rmSync(path);
      expect(removed()).toBe(true);
      expect(watchBinaries([join(dir, "never-there")])()).toBe(false);
      // Regression (review round 12): a binary missing when recorded (an
      // updater between its remove and install) and installed during the
      // wait was never checked, yet read as unchanged.
      const missingAtRecord = watchBinaries([join(dir, "late")]);
      writeFileSync(join(dir, "late"), "#!/bin/sh\necho 9.0\n", { mode: 0o755 });
      expect(missingAtRecord()).toBe(true);
      // Regression (review round 11): a new executable earlier on PATH
      // went unnoticed, since only the old paths were compared.
      writeFileSync(path, "#!/bin/sh\necho 1.0\n", { mode: 0o755 });
      let entry: string | null = path;
      const shadowed = watchBinaries([path], () => entry);
      expect(shadowed()).toBe(false);
      entry = join(dir, "earlier", "harness");
      expect(shadowed()).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a refusal from the checks after a wait stops the launch and frees the slot", async () => {
    let launched = false;
    let released = false;
    const refusal = launchInRunSlot(2, {} as BaseAdapter, { agent: "claude" } as RunRequest,
      { sandbox: false, requestedAutonomy: "read-only", timeoutMs: 5_000 },
      { environment: {}, directory: "/x",
        acquire: async () => ({ index: 0, waitedMs: 50, waited: true, release: () => { released = true; } }),
        preflight: async () => { throw new Error("the claude binary changed while this run waited for a run slot"); },
        launch: async () => { launched = true; return { stdout: "", stderr: "", exitCode: 0, success: true }; } });
    await expect(refusal).rejects.toThrow("binary changed");
    expect(launched).toBe(false);
    expect(released).toBe(true);
  });
});
