// Contracts lane of the review of 2026-12-28: runProbes without a config left
// the usage query out of a probe's allowance, although a codemux launched
// without a quota setting runs the gate on the default policy.
import { afterAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { parseOptions } from "../scripts/live-gate/options.js";
import { outerAllowanceSeconds } from "../scripts/live-gate/outer-allowance.js";
import { runProbes } from "../scripts/live-gate/run.js";
import { DEFAULT_QUOTA_POLICY } from "../src/config.js";
import { quotaTimeoutSecondsFor } from "../src/quota-gate.js";
import type { CodemuxConfig } from "../src/types.js";
import { cleanupLoggedInHomes, factsFor, fixtureDirectory, loggedInEnv, mediumHash } from "./helpers/live-gate.js";

afterAll(cleanupLoggedInHomes);

async function allowance(config?: CodemuxConfig): Promise<number> {
  const reportDirectory = fixtureDirectory();
  const seen: number[] = [];
  try {
    await runProbes([factsFor("agy")], parseOptions(["--probe", "A", "--timeout", "12"], ""), {
      async run(_command, _expected, timeout) {
        seen.push(timeout);
        return { status: "PASS", seconds: 0, stderr: "" };
      },
      async capture(command, _verify, timeout, prefix) { return this.run(command, mediumHash(command), timeout, prefix); },
    }, reportDirectory, loggedInEnv().env, config);
  } finally { rmSync(reportDirectory, { recursive: true, force: true }); }
  expect(seen).toHaveLength(1);
  return seen[0]!;
}

test("without a config the allowance counts the default gate's usage query; with the gate off it does not", async () => {
  const quotaSeconds = quotaTimeoutSecondsFor(DEFAULT_QUOTA_POLICY, "agy");
  const withGate = outerAllowanceSeconds("agy", 12, 1, undefined, { quotaSeconds, experiment: false });
  const withoutGate = outerAllowanceSeconds("agy", 12, 1, undefined, { quotaSeconds: undefined, experiment: false });
  expect(withGate).toBeGreaterThan(withoutGate);
  expect(await allowance()).toBe(withGate);
  expect(await allowance({ quota: DEFAULT_QUOTA_POLICY } as CodemuxConfig)).toBe(withGate);
  expect(await allowance({ quota: false } as CodemuxConfig)).toBe(withoutGate);
});
