/**
 * The quota gate's recheck after a run-slot wait (src/quota-gate.ts)
 * against a fake usagemux on a private PATH: nothing spends a real request.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertQuotaHeadroom, resetQuotaGateState } from "../src/quota-gate.js";
import { usagemuxRecheckReserve } from "../src/usage.js";
import type { UsageResult } from "../src/usage-protocol.js";
import { createFakeBinaryEnv } from "./helpers/cli.js";
import { POLICY, result } from "./helpers/quota-gate.js";

/** What a recheck sets aside: 8 s, and on macOS 18 s more for process-table reads. */
const { teardownMs, graceMs } = usagemuxRecheckReserve();
const RESERVE_MS = teardownMs + graceMs;

describe("the quota recheck against a fake usagemux", () => {
  let warnings: string[] = [];
  let originalError: typeof console.error;

  const snapshotScript = (results: UsageResult[], generatedAt = new Date().toISOString()): string =>
    `printf '%s' '${JSON.stringify({ schemaVersion: "1", generatedAt, results })}'`;

  beforeEach(() => {
    resetQuotaGateState();
    warnings = [];
    originalError = console.error;
    console.error = (message?: unknown) => void warnings.push(String(message));
    // The suite-wide hermeticity switch (tests/setup.ts) must not silence
    // the real gate these tests exercise.
    delete process.env.CODEMUX_TEST_NO_QUOTA_GATE;
  });

  afterEach(() => {
    console.error = originalError;
    process.env.CODEMUX_TEST_NO_QUOTA_GATE =
      (globalThis as { __codemuxTestNoQuotaGate?: string }).__codemuxTestNoQuotaGate ?? "1";
  });

  test("a recheck after a run-slot wait bypasses both caches and fits the time left (review rounds 4 and 6)", async () => {
    // Regression: the post-wait recheck reused the snapshot from before
    // the wait, so headroom another run spent meanwhile went unseen. It
    // turns usagemux's shared cache off through USAGEMUX_CACHE_TTL=0, which
    // usagemux before 1.2.0 ignores, rather than a --fresh flag it refuses.
    const fake = createFakeBinaryEnv({
      usagemux: `printf '%s ttl=%s\\n' "$*" "\${USAGEMUX_CACHE_TTL:-unset}" >> "$(dirname "$0")/runs"\n${snapshotScript([result()])}`,
    });
    const runsPath = join(fake.env.PATH!.split(":")[0]!, "runs");
    try {
      const env = { ...process.env, PATH: fake.env.PATH } as Record<string, string>;
      delete env.USAGEMUX_CACHE_TTL;
      await assertQuotaHeadroom("claude", POLICY, env);
      // Time left, less the teardown, less usagemux's 5 s
      // shutdown grace (review round 10): a 1.5 s provider timeout.
      await assertQuotaHeadroom("claude", POLICY, env, { timeoutMs: RESERVE_MS + 1_500 });
      const runs = readFileSync(runsPath, "utf8").trim().split("\n");
      expect(runs).toHaveLength(2);
      expect(runs[0]).toContain("ttl=unset");
      expect(runs[0]).not.toContain("--fresh");
      expect(runs[1]).toContain("ttl=0");
      expect(runs[1]).toContain("--timeout 1.5");
    } finally {
      fake.cleanup();
    }
  });

  test("a recheck's usagemux run, teardown included, ends within the time left (review rounds 5 and 6)", async () => {
    // Regression: the runner's shutdown grace and SIGKILL delay sat on top
    // of the recheck's bound, so a usagemux ignoring SIGTERM held the slot
    // seconds past --timeout.
    const fake = createFakeBinaryEnv({ usagemux: "trap '' TERM\nwhile :; do /bin/sleep 1; done" });
    try {
      const env = { ...process.env, PATH: fake.env.PATH } as Record<string, string>;
      const started = Date.now();
      await assertQuotaHeadroom("claude", POLICY, env, { timeoutMs: RESERVE_MS + 1_500 });
      expect(Date.now() - started).toBeLessThan(RESERVE_MS + 1_500);
    } finally {
      fake.cleanup();
    }
  }, 60_000);

  test("a recheck with too little time left keeps the earlier decision and says so", async () => {
    const fake = createFakeBinaryEnv({ usagemux: `printf 'x' >> "$(dirname "$0")/runs"\n${snapshotScript([result()])}` });
    try {
      const env = { ...process.env, PATH: fake.env.PATH } as Record<string, string>;
      // Half a second short of what a recheck needs: teardown, usagemux's
      // shutdown grace, and a 1 s query (review round 10).
      await assertQuotaHeadroom("claude", POLICY, env, { timeoutMs: RESERVE_MS + 500 });
      expect(existsSync(join(fake.env.PATH!.split(":")[0]!, "runs"))).toBe(false);
      expect(warnings.join("\n")).toContain("too little time left to check usage again");
    } finally {
      fake.cleanup();
    }
  });
});
