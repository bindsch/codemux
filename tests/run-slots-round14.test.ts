import { describe, expect, test } from "bun:test";
import { closeSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tryExclusiveFlock } from "../src/flock.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertQuotaHeadroomForLaunch } from "../src/quota-gate.js";
import { acquireRunSlot, onPath, postWaitChecks, quotaRecheckFor, resolveRunSlots } from "../src/run-slots.js";
import { UsageRefusalError } from "../src/validation.js";
import { POLICY } from "./helpers/quota-gate.js";

describe("run slots, review round 14", () => {
  test("a binary replaced during the quota recheck is refused", async () => {
    // Regression: the binary was compared before the awaited quota query,
    // so an update during that query launched with the old version verdict.
    let replaced = false;
    const order: string[] = [];
    const preflight = postWaitChecks("claude", () => { order.push("binary"); return replaced; }, async (left) => {
      order.push(`quota ${left}`);
      replaced = true;
    });
    await expect(preflight({ waited: true, timeoutMs: 9_000 })).rejects.toThrow(UsageRefusalError);
    expect(order).toEqual(["quota 9000", "binary"]);
    // A run that did not wait checks nothing; a run with no gate checks the binary.
    order.length = 0;
    await preflight({ waited: false, timeoutMs: 9_000 });
    expect(order).toEqual([]);
    await expect(postWaitChecks("claude", () => true, null)({ waited: true })).rejects.toThrow("binary changed");
  });

  test("the helpers run-command builds its post-wait checks from", async () => {
    // Coverage (CI, 2026-12-17): these ran as closures inside run-command,
    // reached only after a real wait, which put that file under the floor.
    expect(onPath("sh", "/bin:/usr/bin")()).toMatch(/\/sh$/);
    expect(onPath("no-such-binary-codemux", "/bin")()).toBeNull();
    const adapter = { id: "claude" as const, capabilities: () => ({}) };
    expect(quotaRecheckFor(adapter, null)).toBeNull();
    // The suite's CODEMUX_TEST_NO_QUOTA_GATE switch makes the gate return at once.
    await expect(quotaRecheckFor(adapter, POLICY)!(5_000)).resolves.toBeUndefined();
  });

  test("the recheck under a provider override prints no second skip line", async () => {
    // Regression: the gate before the wait and the recheck after it each
    // printed "quota gate: skipped", though the docs promise one line.
    const lines: string[] = [];
    const original = console.error;
    console.error = (message?: unknown) => void lines.push(String(message));
    try {
      const adapter = { id: "claude" as const, capabilities: () => ({ supportsProviderOverride: true }) };
      const environment = {
        CODEMUX_CLAUDE_PROVIDER_BASE_URL: "https://gateway.example/v1",
        CODEMUX_CLAUDE_PROVIDER_API_KEY: "synthetic-key",
        CODEMUX_CLAUDE_PROVIDER_MODEL: "synthetic-model",
      };
      await assertQuotaHeadroomForLaunch(adapter, POLICY, environment);
      await assertQuotaHeadroomForLaunch(adapter, POLICY, environment, { timeoutMs: 9_000 });
    } finally {
      console.error = original;
    }
    expect(lines.filter((line) => line.startsWith("quota gate: skipped"))).toHaveLength(1);
  });

  test("CODEMUX_RUN_SLOTS takes decimal digits only", () => {
    // Regression: Number() accepted 0x10, 1e1 and +3, which the docs say are refused.
    for (const raw of ["0x10", "1e1", "+3", "3.0", "-1", " 4x"]) {
      expect(() => resolveRunSlots(undefined, { CODEMUX_RUN_SLOTS: raw })).toThrow(UsageRefusalError);
    }
    expect(resolveRunSlots(undefined, { CODEMUX_RUN_SLOTS: " 12 " })).toBe(12);
    expect(resolveRunSlots(undefined, { CODEMUX_RUN_SLOTS: "007" })).toBe(7);
  });

  test("a first scan slower than the timeout takes no later slot", async () => {
    // Regression: the deadline was checked only between scans, so with a
    // 1 ms timeout a busy slot 0 and a slow scan still took slot 1 at 2 ms,
    // marked as not waited, and launched with the full timeout.
    const directory = mkdtempSync(join(tmpdir(), "codemux-slow-scan-"));
    let clock = 0;
    let attempts = 0;
    try {
      const slot = await acquireRunSlot({
        slots: 2, directory, timeoutMs: 1,
        now: () => (clock += 1),
        // Slot 0 is busy; slot 1 is free, but only after the deadline.
        tryLock: () => (attempts += 1) === 2,
        sleep: async () => {},
      });
      slot?.release();
      expect(slot).toBeNull();
      expect(attempts).toBe(1);
      // Review round 15: a lock attempt that starts before the deadline
      // but succeeds after it gives the slot back.
      let late = 0;
      const lateLock = await acquireRunSlot({
        slots: 2, directory, timeoutMs: 5,
        now: () => late,
        // A real lock on the second attempt, so the release is observable.
        tryLock: (fd) => { late += 3; return late > 3 && tryExclusiveFlock(fd); },
        sleep: async () => {},
      });
      expect(lateLock).toBeNull();
      const probe = openSync(join(directory, "slot-1.lock"), "a");
      try {
        expect(tryExclusiveFlock(probe)).toBe(true);
      } finally {
        closeSync(probe);
      }
      const tried: number[] = [];
      let tick = 0;
      const free = await acquireRunSlot({
        slots: 3, directory, timeoutMs: 100,
        now: () => tick,
        tryLock: (fd) => { tried.push(fd); tick += 1; return tried.length === 3; },
      });
      expect(free?.waited).toBe(false);
      free?.release();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
