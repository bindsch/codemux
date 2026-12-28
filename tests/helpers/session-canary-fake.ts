/**
 * Shared by the session-check tests that drive the fake session CLI
 * (tests/fixtures/live/fake-codemux-session.ts) through the canary's
 * command seam: the fake's environment, the capture of what the check
 * prints, and each test's time limit.
 */
import { spyOn } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runHermeticSessionCanary, sessionCanary, type HermeticSessionCanaryRequest } from "../../src/hermetic-session-canary.js";
import type { AgentId } from "../../src/types.js";
import { VersionProbeTimeoutError } from "../../src/version-probe-timeout.js";

const FAKE = fileURLToPath(new URL("../fixtures/live/fake-codemux-session.ts", import.meta.url));
const FAKE_ENV = ["FAKE_CODEMUX_SCENARIO", "FAKE_CODEMUX_HOME_ROOT", "FAKE_CODEMUX_STATE", "FAKE_CODEMUX_PROBE_DELAY_MS"] as const;

/** One fake session's deadline: 40 s. A fake answers in about 0.1 s; the
 * room is for a loaded machine, where starting the child alone took more
 * than 5 s (review round 1 of the check75 patch, finding 2). */
export const SESSION = { timeoutMs: 35_000, killGraceMs: 5_000 } as const;
const SESSION_DEADLINE_MS = SESSION.timeoutMs + SESSION.killGraceMs;

/** The per-test limit of a test that starts up to `sessions` fake
 * sessions, each with a deadline of `deadlineMs`: every deadline, one
 * second per session for the stop itself, and 10 s for the rest. It is
 * above the test's worst case, so the runner never abandons a test whose
 * canary is still running. */
export const limit = (sessions: number, deadlineMs: number = SESSION_DEADLINE_MS): number =>
  sessions * (deadlineMs + 1_000) + 10_000;

/** The sentence the fake's child prints for an agent, without `Error: `. */
export const sentence = (agent: string): string =>
  new VersionProbeTimeoutError(agent, "/fixture/bin/harness", 10_000, 30_000).message;

/** Resolved when the last withFake body has ended and its spies are gone. */
let lastBody: Promise<void> = Promise.resolve();

/**
 * Runs `body` with the canary's sessions pointed at the fake and all
 * output captured. Returns what was printed and how many sessions ran.
 *
 * The spies are removed only after `body` has ended. Bodies also never
 * overlap: a call first waits for the previous one to end. If the runner
 * gave up on a test, that test's canary still runs to its own deadline
 * with its own spies, and the next test starts capturing only afterwards,
 * so no test reads another test's output.
 */
export async function withFake<T>(
  scenario: string,
  body: (root: string) => Promise<T>,
  environment: Record<string, string> = {}
): Promise<{ result: T; errors: string; out: string; sessions: number }> {
  const previous = lastBody;
  let ended!: () => void;
  lastBody = new Promise<void>((resolve) => { ended = resolve; });
  await previous;
  try { return await captured(scenario, body, environment); } finally { ended(); }
}

async function captured<T>(
  scenario: string,
  body: (root: string) => Promise<T>,
  environment: Record<string, string>
): Promise<{ result: T; errors: string; out: string; sessions: number }> {
  const root = mkdtempSync(join(tmpdir(), "session-canary-fake-test-"));
  const state = join(root, "state.jsonl");
  const before = FAKE_ENV.map((name) => process.env[name]);
  const errors: string[] = [];
  const out: string[] = [];
  const text = (chunk: Uint8Array | string): string => typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
  const mocks = [
    spyOn(sessionCanary, "command").mockReturnValue([process.execPath, FAKE]),
    spyOn(console, "error").mockImplementation((...values: unknown[]) => { errors.push(values.map(String).join(" ")); }),
    spyOn(process.stderr, "write").mockImplementation(((chunk: Uint8Array | string) => { errors.push(text(chunk)); return true; }) as typeof process.stderr.write),
    spyOn(process.stdout, "write").mockImplementation(((chunk: Uint8Array | string) => { out.push(text(chunk)); return true; }) as typeof process.stdout.write),
  ];
  delete process.env.FAKE_CODEMUX_PROBE_DELAY_MS;
  Object.assign(process.env, { FAKE_CODEMUX_SCENARIO: scenario, FAKE_CODEMUX_HOME_ROOT: root, FAKE_CODEMUX_STATE: state }, environment);
  try {
    const result = await body(root);
    let sessions = 0;
    try { sessions = readFileSync(state, "utf8").trim().split("\n").length; } catch { /* no session ran */ }
    return { result, errors: errors.join("\n"), out: out.join(""), sessions };
  } finally {
    for (const mock of mocks) mock.mockRestore();
    FAKE_ENV.forEach((name, index) => {
      if (before[index] === undefined) delete process.env[name];
      else process.env[name] = before[index];
    });
    rmSync(root, { recursive: true, force: true });
  }
}

/** The whole session check on the fake, for one scenario. */
export const canary = (
  scenario: string,
  agent: AgentId = "claude",
  request: Partial<HermeticSessionCanaryRequest> = SESSION,
  environment: Record<string, string> = {}
) => withFake(scenario, () => runHermeticSessionCanary({ agent, autonomy: "read-only", passthroughEnv: [], timeoutMs: SESSION.timeoutMs, ...request }), environment);
