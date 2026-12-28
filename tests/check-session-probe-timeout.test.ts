/**
 * `codemux check --session` and a version probe that timed out. A
 * `codemux session` child whose harness version probe timed out twice
 * exits 75 before any event (src/version-probe-timeout.ts). The check
 * must exit 75 too and print the child's sentence, for every session it
 * starts (hermetic, control, resumed, both caller-home sessions) and on
 * every harness. Any other child exit, 75 included, stays a failed check
 * (exit 1). Every child here is the fake session CLI
 * (tests/fixtures/live/fake-codemux-session.ts); no harness and no
 * provider is contacted, and no version probe runs.
 *
 * Time: a fake session answers in about 0.1 s, and each test names its own
 * limit, the sum of its sessions' deadlines plus a margin (`limit`), so a
 * slow machine fails an assertion and never leaves a canary running past
 * its test. The session-deadline tests are in
 * tests/check-session-probe-allowance.test.ts.
 */
import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { Command } from "commander";
import * as cliRuntime from "../src/cli-runtime.js";
import { getDefaultConfig } from "../src/config.js";
import { registerCheckCommand } from "../src/check-command.js";
import * as sessionCanaryModule from "../src/hermetic-session-canary.js";
import {
  canarySessionFailureExitCode, canarySessionProbeTimeout, canarySessionProtocolProblem, probeTimeoutLineScanner,
  sessionFailureDetail, type SessionRun,
} from "../src/hermetic-session-canary-driver.js";
import { plantHarnessHomeCanary, runCallerHarnessHomeCanary, runHarnessHomeSessionCanary } from "../src/hermetic-session-canary-home.js";
import { AGENT_IDS } from "../src/types.js";
import { VERSION_PROBE_TIMEOUT_EXIT_CODE, versionProbeTimeoutSentence } from "../src/version-probe-timeout.js";
import { createFakeBinaryEnv } from "./helpers/cli.js";
import { SESSION, canary, limit, sentence, withFake } from "./helpers/session-canary-fake.js";

test("the timeout sentence is read only from the CLI's own error line", () => {
  const message = sentence("claude");
  expect(versionProbeTimeoutSentence(`Error: ${message}`)).toBe(message);
  expect(versionProbeTimeoutSentence(`  Error: ${message}\r`)).toBe(message);
  // The warning a plain run prints for the same timeout is not an exit.
  expect(versionProbeTimeoutSentence(`Warning: ${message}`)).toBeNull();
  expect(versionProbeTimeoutSentence(message)).toBeNull();
  expect(versionProbeTimeoutSentence("Error: the harness child died mid-turn")).toBeNull();
  expect(versionProbeTimeoutSentence("")).toBeNull();
});

test("only exit 75 with the sentence and no started session counts as a probe timeout", () => {
  const timedOut: SessionRun = {
    exitCode: 75, stdout: "", stderr: "", stopped: false, failure: null, assistantText: "", completed: false,
    probeTimeoutSentence: sentence("codex"),
  };
  expect(canarySessionProbeTimeout(timedOut)).toBe(sentence("codex"));
  expect(canarySessionFailureExitCode(timedOut)).toBe(VERSION_PROBE_TIMEOUT_EXIT_CODE);
  expect(canarySessionProtocolProblem(timedOut, "fixture session")).toBe(`the fixture session did not start: ${sentence("codex")}`);
  for (const patch of [
    { exitCode: 1 }, { exitCode: 64 }, { exitCode: 0 }, { exitCode: null },
    { probeTimeoutSentence: undefined },
    { sessionId: "started" },
    { failure: "the session ran past its deadline and was stopped" },
  ] as Partial<SessionRun>[]) {
    const run = { ...timedOut, ...patch };
    expect({ patch, timeout: canarySessionProbeTimeout(run) }).toEqual({ patch, timeout: null });
    expect({ patch, code: canarySessionFailureExitCode(run) }).toEqual({ patch, code: 1 });
  }
  expect(canarySessionProtocolProblem({ ...timedOut, probeTimeoutSentence: undefined }, "fixture session"))
    .toBe("the fixture session exited 75");
});

// Review round 1 of the check75 patch, finding 3: the comment said a line
// longer than the cap is not the sentence, while the code cut such a line
// to the cap and still matched it.
test("the stderr scan matches whole lines only and drops a line longer than the cap", () => {
  const line = `Error: ${sentence("kimi")}`;
  // One line in one piece, in two pieces, and without a final newline.
  expect(probeTimeoutLineScanner()(`Warning: first\n${line}\nlater\n`)).toBe(sentence("kimi"));
  const split = probeTimeoutLineScanner();
  expect(split(line.slice(0, 40))).toBeUndefined();
  expect(split(`${line.slice(40)}\n`)).toBe(sentence("kimi"));
  const unterminated = probeTimeoutLineScanner();
  expect(unterminated(line)).toBeUndefined();
  expect(unterminated("\n")).toBe(sentence("kimi"));
  // A line over the cap cannot match, in one piece or grown piece by piece.
  const long = `${line}${"x".repeat(64)}`;
  expect(probeTimeoutLineScanner(long.length - 1)(`${long}\n`)).toBeUndefined();
  expect(probeTimeoutLineScanner(long.length)(`${long}\n`)).toBe(`${sentence("kimi")}${"x".repeat(64)}`);
  const grown = probeTimeoutLineScanner(line.length + 10);
  expect(grown(line)).toBeUndefined();
  for (let index = 0; index < 8; index++) expect(grown("xxxx")).toBeUndefined();
  expect(grown("\n")).toBeUndefined();
  // The dropped line ends at its newline; the next line is read normally.
  expect(grown(`${line}\n`)).toBe(sentence("kimi"));
  expect(probeTimeoutLineScanner()(`${line}${"x".repeat(10 * 1024)}\n${line}\n`)).toBe(sentence("kimi"));
});

test("a 75 whose timeout sentence starts an oversized stderr line is an ordinary failed check", async () => {
  const run = await canary("exit-75-oversized-line");
  expect(run.result).toBe(1);
  expect(run.errors).toContain("the hermetic claude session exited 75");
  expect(run.errors).not.toContain("did not start");
  expect(run.sessions).toBe(1);
}, limit(1));

// Finding 4 of the same review: the detail dropped the sentence for every
// run, so a run that was not accepted as a probe timeout printed it nowhere.
test("the failure detail drops the timeout sentence only for a run reported as a probe timeout", () => {
  const stderr = `Warning: kept line\nError: ${sentence("kimi")}\n`;
  const base = { stderr, stdout: "", assistantText: "", failure: null, probeTimeoutSentence: sentence("kimi") };
  expect(sessionFailureDetail({ ...base, exitCode: 75 })).toEqual(["Warning: kept line"]);
  const kept = ["Warning: kept line", `Error: ${sentence("kimi")}`];
  expect(sessionFailureDetail({ ...base, exitCode: 75, sessionId: "started" })).toEqual(kept);
  expect(sessionFailureDetail({ ...base, exitCode: 1 })).toEqual(kept);
  expect(sessionFailureDetail({ ...base, exitCode: 75, failure: "the session ran past its deadline and was stopped" })).toEqual(kept);
  expect(sessionFailureDetail({ ...base, exitCode: 75, probeTimeoutSentence: undefined })).toEqual(kept);
  expect(sessionFailureDetail({ stderr, stdout: "", assistantText: "" })).toEqual(kept);
});

for (const agent of ["claude", "codex", "cline"] as const) {
  test(`check --session exits 75 with the child's sentence when the first ${agent} session's version probe timed out`, async () => {
    const run = await canary("probe-timeout", agent);
    expect(run.result).toBe(75);
    expect(run.errors).toContain(`Error: the hermetic ${agent} session did not start: ${sentence(agent)}`);
    expect(run.errors).not.toContain("exited 75");
    // The sentence is printed once, in the check's own error line.
    expect(run.errors.split(sentence(agent))).toHaveLength(2);
    expect(run.out).not.toContain("HERMETIC SESSION");
    expect(run.sessions).toBe(1);
  }, limit(1));
}

for (const [scenario, sessions, where] of [
  ["probe-timeout-noisy", 1, "the hermetic claude session did not start: "],
  ["probe-timeout-control", 2, "the check proved nothing: the session did not start: "],
  ["probe-timeout-resume", 3, "the resumed hermetic claude session did not start: "],
  ["probe-timeout-caller", 4, "the claude --harness-home session did not start: "],
  ["probe-timeout-caller-resume", 5, "the resumed claude --harness-home session did not start: "],
] as const) {
  test(`check --session exits 75 for ${scenario}, at session ${sessions}`, async () => {
    const run = await canary(scenario);
    expect(run.result).toBe(75);
    expect(run.errors).toContain(`${where}${sentence("claude")}`);
    expect(run.out).not.toContain("HERMETIC SESSION");
    expect(run.sessions).toBe(sessions);
  }, limit(sessions));
}

test("a session child that exits 75 for another reason is an ordinary failed check", async () => {
  const run = await canary("exit-75-other");
  expect(run.result).toBe(1);
  expect(run.errors).toContain("the hermetic claude session exited 75");
  expect(run.errors).toContain("synthetic failure that is not a version probe timeout");
  expect(run.sessions).toBe(1);
}, limit(1));

test("exit 75 after session_started is an ordinary failed check, and the sentence on its stderr is still printed", async () => {
  const run = await canary("exit-75-started");
  expect(run.result).toBe(1);
  expect(run.errors).toContain("the hermetic claude session exited 75");
  expect(run.errors).not.toContain("did not start");
  expect(run.errors).toContain(`Error: ${sentence("claude")}`);
}, limit(1));

for (const scenario of ["refuse", "crash"]) {
  test(`a child that ends by ${scenario} keeps exit 1`, async () => {
    expect((await canary(scenario)).result).toBe(1);
  }, limit(1));
}

for (const agent of AGENT_IDS) {
  for (const [scenario, sessions, label] of [
    ["probe-timeout-caller", 1, `the ${agent} --harness-home session`],
    ["probe-timeout-caller-resume", 2, `the resumed ${agent} --harness-home session`],
  ] as const) {
    test(`${agent} caller-home session check exits 75 for ${scenario}`, async () => {
      const run = await withFake(scenario, async (root) => {
        const plant = plantHarnessHomeCanary(agent, root, {
          FAKE_CODEMUX_SCENARIO: scenario, FAKE_CODEMUX_STATE: join(root, "state.jsonl"), ZAI_API_KEY: "synthetic-zai-key",
        }, root);
        try {
          return await runHarnessHomeSessionCanary({ agent, autonomy: "read-only", passthroughEnv: [], ...SESSION }, plant);
        } finally { plant.cleanup(); }
      });
      expect(run.result).toBe(75);
      expect(run.errors).toContain(`Error: ${label} did not start: ${sentence(agent)}`);
      expect(run.sessions).toBe(sessions);
    }, limit(sessions));
  }
}

for (const [scenario, code] of [["probe-timeout-caller", 75], ["exit-75-other", 1]] as const) {
  test(`the caller-only session check exits ${code} for ${scenario}`, async () => {
    const run = await withFake(scenario, (root) => runCallerHarnessHomeCanary(
      { agent: "cursor", autonomy: "read-only", passthroughEnv: [], ...SESSION },
      { parent: root, environment: { FAKE_CODEMUX_SCENARIO: scenario, FAKE_CODEMUX_STATE: join(root, "state.jsonl") } }
    ));
    expect(run.result).toBe(code);
    expect(run.sessions).toBe(1);
  }, limit(1));
}

test("the check command exits 75 when its session canary reports a probe timeout", async () => {
  const originalPath = process.env.PATH;
  const originalExitCode = process.exitCode;
  const fake = createFakeBinaryEnv({ claude: "exit 0", scode: "exit 0" });
  const runCanary = sessionCanaryModule.runHermeticSessionCanary;
  const mocks = [
    spyOn(cliRuntime, "isScodeAvailable").mockReturnValue(true),
    spyOn(cliRuntime, "assertHarnessSupported").mockResolvedValue("2.1.220"),
    // The command's real canary, with this file's session deadline in place
    // of the production one (--timeout plus about 300 s of allowance).
    spyOn(sessionCanaryModule, "runHermeticSessionCanary").mockImplementation((request) => runCanary({ ...request, ...SESSION })),
  ];
  process.env.PATH = fake.env.PATH;
  try {
    const run = await withFake("probe-timeout", async () => {
      const program = new Command();
      registerCheckCommand(program, getDefaultConfig(), () => {});
      await program.parseAsync(["check", "-a", "claude", "--hermetic", "--session", "--timeout", "10"], { from: "user" });
      return process.exitCode;
    });
    expect(run.result).toBe(75);
    expect(run.errors).toContain(`did not start: ${sentence("claude")}`);
    expect(run.sessions).toBe(1);
  } finally {
    for (const mock of mocks) mock.mockRestore();
    process.env.PATH = originalPath;
    // A leftover 75 would become the test process's own exit code.
    process.exitCode = originalExitCode ?? 0;
    fake.cleanup();
  }
}, limit(1));
