/**
 * The session check's deadline on each `codemux session` child (review
 * round 1 of the check75 patch, finding 1). The child's `--timeout` starts
 * when its harness is spawned. Before that the child probes the harness
 * version and, being sandboxed, scode (four
 * probes of 30 s). The canary stopped a child at `--timeout` + 30 s, which
 * is 90 s under the default `--timeout`: before a child whose version probe
 * timed out twice could exit 75. So the check reported an ordinary failure
 * (exit 1) on every harness but cursor, whose probe bound is 5 s.
 *
 * The deadline now adds the probes' share, from the helper the live gate's
 * row bound uses (src/launch/probe-allowance.ts). 
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { outerAllowanceSeconds, OUTER_TIMEOUT_GRACE_SECONDS } from "../scripts/live-gate/outer-allowance.js";
import { SCODE_VERSION_TIMEOUT_MS } from "../src/cli-runtime/scode.js";
import { versionGateAllowanceMs } from "../src/harness-compatibility.js";
import {
  SESSION_KILL_GRACE_MS, sessionCanaryAllowanceMs, sessionChildAllowanceMs,
} from "../src/hermetic-session-canary-driver.js";
import { plantHarnessHomeCanary, runCallerHarnessHomeCanary, runHarnessHomeSessionCanary } from "../src/hermetic-session-canary-home.js";
import { launchProbeAllowanceMs } from "../src/launch/probe-allowance.js";
import { SCODE_LAUNCH_PROBES } from "../src/launch/scode-floor.js";
import { AGENT_IDS } from "../src/types.js";
import { canary, limit, sentence, withFake } from "./helpers/session-canary-fake.js";

test("the session deadline's allowance is the shared helper's probes plus the kill grace, on every harness", () => {
  for (const agent of AGENT_IDS) {
    const probesMs = versionGateAllowanceMs(agent) + SCODE_LAUNCH_PROBES * SCODE_VERSION_TIMEOUT_MS;
    expect(launchProbeAllowanceMs(agent, true)).toBe(probesMs);
    expect({ agent, allowance: sessionCanaryAllowanceMs(agent) }).toEqual({ agent, allowance: probesMs + SESSION_KILL_GRACE_MS });
    // An unsandboxed launch has no scode probes; a canary session is always sandboxed.
    expect(launchProbeAllowanceMs(agent, false)).toBe(versionGateAllowanceMs(agent));
  }
  // 30 s for the version check, 120 s of scode probes, 30 s of grace.
  expect(sessionCanaryAllowanceMs("kimi")).toBe(30_000 + 120_000 + 30_000);
  expect(sessionCanaryAllowanceMs("cursor")).toBe(5_000 + 120_000 + 30_000);
  // The child's own road to exit 75 fits with room.
  expect(sessionCanaryAllowanceMs("kimi")).toBeGreaterThan(versionGateAllowanceMs("kimi"));
});

test("the session deadline is the live gate's bound on one launch with the same --timeout", () => {
  // Both graces are 30 s and both sums are whole seconds, so they are equal.
  expect(SESSION_KILL_GRACE_MS).toBe(OUTER_TIMEOUT_GRACE_SECONDS * 1_000);
  for (const agent of AGENT_IDS) {
    expect({ agent, seconds: 60 + sessionCanaryAllowanceMs(agent) / 1_000 })
      .toEqual({ agent, seconds: outerAllowanceSeconds(agent, 60) });
  }
});

test("a request's allowance is the helper's, and the test override replaces all of it", () => {
  expect(sessionChildAllowanceMs({ agent: "codex" })).toBe(sessionCanaryAllowanceMs("codex"));
  expect(sessionChildAllowanceMs({ agent: "codex", killGraceMs: 200 })).toBe(200);
});

// One twentieth of every bound: 1.5 s for the version check (0.25 s for cursor),
// 6 s of scode probes, and a kill grace of 1.5 s.
const twentieth = (agent: Parameters<typeof sessionCanaryAllowanceMs>[0]): number => sessionCanaryAllowanceMs(agent) / 20;
const SLOW = { timeoutMs: 500, killGraceMs: twentieth("claude") } as const;
/** The deadline before the fix: --timeout plus the kill grace alone. */
const OLD_DEADLINE_MS = SLOW.timeoutMs + SESSION_KILL_GRACE_MS / 20;
/** The fake reports the timeout this long after it starts. */
const DELAY_MS = 2_500;
const slowEnvironment = { FAKE_CODEMUX_PROBE_DELAY_MS: String(DELAY_MS) };
const deadlineMs = (agent: Parameters<typeof sessionCanaryAllowanceMs>[0]): number => SLOW.timeoutMs + twentieth(agent);

test("the slow fake reports after the old deadline and inside the new one", () => {
  expect(DELAY_MS).toBeGreaterThan(OLD_DEADLINE_MS);
  for (const agent of ["claude", "cursor"] as const) expect(deadlineMs(agent)).toBeGreaterThan(3 * DELAY_MS);
});

for (const [scenario, sessions, where] of [
  ["probe-timeout", 1, "the hermetic claude session did not start: "],
  ["probe-timeout-control", 2, "the check proved nothing: the session did not start: "],
  ["probe-timeout-resume", 3, "the resumed hermetic claude session did not start: "],
  ["probe-timeout-caller", 4, "the claude --harness-home session did not start: "],
  ["probe-timeout-caller-resume", 5, "the resumed claude --harness-home session did not start: "],
] as const) {
  test(`check --session exits 75 when session ${sessions} reports its probe timeout after --timeout plus the kill grace (${scenario})`, async () => {
    const started = performance.now();
    const run = await canary(scenario, "claude", SLOW, slowEnvironment);
    expect(performance.now() - started).toBeGreaterThan(OLD_DEADLINE_MS);
    expect(run.errors).not.toContain("ran past its deadline");
    expect(run.result).toBe(75);
    expect(run.errors).toContain(`${where}${sentence("claude")}`);
    expect(run.sessions).toBe(sessions);
  }, limit(sessions, deadlineMs("claude")));
}

test("the caller-home session check waits for a late probe timeout too", async () => {
  const run = await withFake("probe-timeout-caller-resume", async (root) => {
    const plant = plantHarnessHomeCanary("codex", root, {
      FAKE_CODEMUX_SCENARIO: "probe-timeout-caller-resume", FAKE_CODEMUX_STATE: join(root, "state.jsonl"), ...slowEnvironment,
    }, root);
    try {
      return await runHarnessHomeSessionCanary({ agent: "codex", autonomy: "read-only", passthroughEnv: [], ...SLOW }, plant);
    } finally { plant.cleanup(); }
  });
  expect(run.errors).not.toContain("ran past its deadline");
  expect(run.result).toBe(75);
  expect(run.errors).toContain(`Error: the resumed codex --harness-home session did not start: ${sentence("codex")}`);
  expect(run.sessions).toBe(2);
}, limit(2, deadlineMs("codex")));

test("the caller-only session check waits for a late probe timeout too", async () => {
  // cursor: the one harness whose version probes fit the old deadline in
  // production (20 s); the scode probes' share still applies to it.
  const run = await withFake("probe-timeout-caller", (root) => runCallerHarnessHomeCanary(
    { agent: "cursor", autonomy: "read-only", passthroughEnv: [], ...SLOW },
    { parent: root, environment: {
      FAKE_CODEMUX_SCENARIO: "probe-timeout-caller", FAKE_CODEMUX_STATE: join(root, "state.jsonl"), ...slowEnvironment,
    } }
  ));
  expect(run.errors).not.toContain("ran past its deadline");
  expect(run.result).toBe(75);
  expect(run.sessions).toBe(1);
}, limit(1, deadlineMs("cursor")));

test("a child that is still silent at the deadline is stopped and is an ordinary failed check", async () => {
  // The override replaces the whole allowance: 0.5 s + 0.5 s, before the
  // fake's 2.5 s. A stopped child is never read as a probe timeout.
  const run = await canary("probe-timeout", "claude", { timeoutMs: 500, killGraceMs: 500 }, slowEnvironment);
  expect(run.result).toBe(1);
  expect(run.errors).toContain("the session ran past its deadline and was stopped");
  expect(run.errors).not.toContain("did not start");
}, limit(1, 1_000));
