import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { outerAllowanceSeconds, OUTER_TIMEOUT_GRACE_SECONDS } from "../scripts/live-gate/outer-allowance.js";
import {
  DEFAULT_VERSION_PROBE_TIMEOUT_MS,
  VERSION_PROBE_RETRY_FACTOR,
  versionGateAllowanceMs,
} from "../src/harness-compatibility.js";
import { canaryQuotaSeconds } from "../src/quota-gate.js";
import type { AgentId } from "../src/types.js";
import { HARNESS_CONTRACTS } from "../src/harness-contracts.js";
import { SCODE_VERSION_TIMEOUT_MS, SCODE_VERSION_TIMEOUTS_MS } from "../src/cli-runtime/scode.js";
import { SCODE_LAUNCH_HELP_PROBES, SCODE_LAUNCH_PROBES, SCODE_LAUNCH_VERSION_PROBES } from "../src/launch/scode-floor.js";

// Review round 3 of the timing change, finding 5: the gate bounded a row at
// the child's --timeout plus one grace. The child's version probes run
// before its --timeout starts, and the retry after a probe that timed out
// adds three times the bound, so the gate could stop a child that was
// still inside its own --timeout.

describe("the live gate's own bound on a row", () => {
  test("the version probes of one launch: the bound, then the retry at three times the bound", () => {
    expect(VERSION_PROBE_RETRY_FACTOR).toBe(3);
    expect(HARNESS_CONTRACTS.kimi?.versionTimeoutMs).toBeUndefined();
    expect(versionGateAllowanceMs("kimi")).toBe(DEFAULT_VERSION_PROBE_TIMEOUT_MS + 3 * DEFAULT_VERSION_PROBE_TIMEOUT_MS);
    expect(versionGateAllowanceMs("cursor")).toBe(4 * HARNESS_CONTRACTS.cursor!.versionTimeoutMs!);
  });

  // Review round 1 of release 2.3.0: a sandboxed launch (every gate row)
  // also probes scode before --timeout starts. With those probes slow and
  // one harness-probe timeout, the preamble was up to 210 s against a
  // probe share of 120 s, so the gate could still stop a child inside its
  // own --timeout. A `scode --version` probe that timed out runs once more
  // under 90 s (src/cli-runtime/scode-version-probe.ts), so each of the
  // three counts 120 s; the allowance counted 30 s for it and could stop a
  // child whose scode probes were retried.
  const SCODE_VERSION_PROBE_MS = SCODE_VERSION_TIMEOUTS_MS.reduce((sum: number, waitMs) => sum + waitMs, 0);
  const SCODE_PROBES_SECONDS =
    (SCODE_LAUNCH_VERSION_PROBES * SCODE_VERSION_PROBE_MS + SCODE_LAUNCH_HELP_PROBES * SCODE_VERSION_TIMEOUT_MS) / 1_000;

  test("the scode probes of one sandboxed launch: three --version with one retry each and two --help", () => {
    expect(SCODE_LAUNCH_VERSION_PROBES).toBe(3);
    expect(SCODE_LAUNCH_HELP_PROBES).toBe(2);
    expect(SCODE_LAUNCH_PROBES).toBe(SCODE_LAUNCH_VERSION_PROBES + SCODE_LAUNCH_HELP_PROBES);
    expect(SCODE_VERSION_TIMEOUTS_MS).toEqual([30_000, 90_000]);
    expect(SCODE_VERSION_TIMEOUT_MS).toBe(30_000);
    expect(SCODE_PROBES_SECONDS).toBe(3 * 120 + 2 * 30);
    // The call sites the count names are still there.
    const read = (file: string) => readFileSync(join(import.meta.dir, "..", file), "utf8");
    expect(read("src/cli-runtime.ts").match(/await assertEarlyScodeFloor\(/g)).toHaveLength(1);
    expect(read("src/launch.ts").match(/await assertEarlyScodeFloor\(/g)).toHaveLength(1);
    const runner = read("src/cli-runtime.ts").split("export async function runSandboxedWithStdin(")[1]!;
    expect(runner.match(/await assertCompatibleScode\(/g)).toHaveLength(1);
    expect(runner.match(/await assertScodeSupportsAccounting\(/g)).toHaveLength(1);
    expect(runner.match(/await resolveKeepEnvSandboxOptions\(/g)).toHaveLength(1);
  });

  test("a row's allowance is the --timeout, both version probes, the scode probes, and one grace", () => {
    // 600 s --timeout, 30 s probe, 90 s retry, 420 s of scode probes, 30 s
    // grace. The bound before the first fix was 630 s: a child whose first
    // probe timed out and whose run then used 495 s of its 600 s would have
    // been stopped by the gate.
    expect(outerAllowanceSeconds("kimi", 600)).toBe(600 + 30 + 90 + SCODE_PROBES_SECONDS + OUTER_TIMEOUT_GRACE_SECONDS);
    // The longest preamble (every probe at its bound) and a full --timeout fit.
    expect(outerAllowanceSeconds("kimi", 600)).toBeGreaterThanOrEqual(30 + 90 + SCODE_PROBES_SECONDS + 600);
    expect(outerAllowanceSeconds("cursor", 600)).toBe(600 + 5 + 15 + SCODE_PROBES_SECONDS + 30);
  });

  test("every sequential launch of a row gets its own --timeout and probes; the grace is added once", () => {
    expect(outerAllowanceSeconds("kimi", 600, 2)).toBe(2 * (600 + 120 + SCODE_PROBES_SECONDS) + 30);
    expect(outerAllowanceSeconds("kimi", 600, 3)).toBe(3 * (600 + 120 + SCODE_PROBES_SECONDS) + 30);
  });

  // Review of the parity merge, round 2, finding 2: an experiment launch
  // passes the launch gate a second time (the experiment's own floor), and
  // each time asks scode for its version first. Gemini has no contract, so
  // its version is read there, under 30 s and then 90 s.
  test("an experiment row covers the second launch gate, and Gemini's own version read", () => {
    const experiment = (agent: AgentId) => outerAllowanceSeconds(agent, 600, 1, undefined, { experiment: true });
    expect(experiment("kimi") - outerAllowanceSeconds("kimi", 600)).toBe(120 + 120);
    expect(experiment("cursor") - outerAllowanceSeconds("cursor", 600)).toBe(120 + 20);
    expect(experiment("gemini") - outerAllowanceSeconds("gemini", 600)).toBe(120 + 120);
    const arms = readFileSync(join(import.meta.dir, "../src/launch/experiment-arms.ts"), "utf8");
    expect(arms.match(/await assertHarnessSupported\(/g)).toHaveLength(1);
    expect(arms.match(/await readUncontractedHarnessVersion\(/g)).toHaveLength(1);
    const run = readFileSync(join(import.meta.dir, "../scripts/live-gate/run.ts"), "utf8");
    expect(run).toContain('experiment: letter === "G"');
  });

  test("the quota gate's usage query counts per launch, and a session check's own gate once", () => {
    // 60 s, 5 s of grace and 3 s of teardown; on macOS three process-table reads of 6 s more.
    const query = 60 + 5 + 3 + (process.platform === "darwin" ? 18 : 0);
    expect(outerAllowanceSeconds("kimi", 600, 2, undefined, { quotaSeconds: 60 }) - outerAllowanceSeconds("kimi", 600, 2)).toBe(2 * query);
    expect(outerAllowanceSeconds("kimi", 600, 2, undefined, { quotaSeconds: 60, ownGate: true }))
      .toBe(outerAllowanceSeconds("kimi", 600, 2, undefined, { quotaSeconds: 60 }) + query + 120 + 120);
    expect(canaryQuotaSeconds(false, "kimi")).toBe(60);
    expect(canaryQuotaSeconds({ minRemainingPercent: 10, weeklyWarnUsedPercent: 50, timeoutSeconds: 90 }, "kimi")).toBe(90);
  });

  test("every outer bound in the gate goes through the allowance", () => {
    const source = readFileSync(join(import.meta.dir, "../scripts/live-gate/run.ts"), "utf8");
    expect(source).not.toContain("outerGraceSeconds");
    expect(source).not.toContain("OUTER_TIMEOUT_GRACE_SECONDS");
    expect(source.match(/outerAllowanceSeconds\(fact\.id, /g)).toHaveLength(4);
  });
});
