/** Regressions for the review of 2026-12-24 (runner and session findings).
 * Fixtures only: no harness, no provider, no real credential. */
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import { getAdapter } from "../src/adapters/index.js";
import * as runtime from "../src/cli-runtime.js";
import { HARNESS_AUTH_ENV_NAMES, isCredentialEnvName } from "../src/credential-env-names.js";
import { GEMINI_LOGIN_FILE, writeGeminiAccessOnlyLogin } from "../src/gemini-access-login.js";
import { launchRunRequest } from "../src/launch.js";
import { runCapturedCommand, type StdoutSink } from "../src/process-runner.js";
import { normalizeCursorUsage } from "../src/result-envelope/cursor.js";
import type { RunContext } from "../src/run-context.js";
import { withKeepEnvExemption } from "../src/sandbox.js";
import { callerHarnessHomeAuthEnvironment } from "../src/session/harness-home.js";
import { OpenCodeSessionDriver, type OpenCodeDriverOptions } from "../src/session/opencode-driver.js";
import type { SessionPrivateHome } from "../src/session/private-home-types.js";
import { openSessionMeter, type SessionMeterInput } from "../src/session/session-meter.js";
import { SESSION_ANNOUNCED, writeSessionSpend } from "../src/session/session-spend.js";
import { addUsage } from "../src/session/usage.js";
import type { RunRequest } from "../src/types.js";
import { overflowedFields } from "../src/usage-overflow.js";
import { UsageRefusalError } from "../src/validation.js";
import { useLinuxScodeFloors } from "./helpers/scode-platform.js";

useLinuxScodeFloors();
const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-review-a27-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => { SESSION_ANNOUNCED.id = null; delete SESSION_ANNOUNCED.costUsd; });

describe("a usage refusal keeps exit 64 when the cleanup also fails", () => {
  test("the aggregate's cause decides the exit code", async () => {
    const adapter = new ClaudeAdapter({});
    const request: RunRequest = { agent: "claude", prompt: "fixture", sandboxed: true, autonomy: "read-only", resultJson: true };
    const spies = [
      spyOn(adapter, "validateRunRequest").mockImplementation(() => {}),
      spyOn(adapter, "prepareRun").mockReturnValue({} as RunContext),
      spyOn(adapter, "buildRunCommand").mockReturnValue(["synthetic-harness"]),
      spyOn(runtime, "assertHarnessSupported").mockImplementation(async () => "2.1.280"),
      spyOn(runtime, "runSandboxedWithStdin").mockImplementation(async () => { throw new UsageRefusalError("refused after prepare"); }),
      spyOn(adapter, "cleanupRun").mockImplementation(async () => { throw new Error("private home is busy"); }),
      spyOn(adapter, "cleanupRetryPending").mockReturnValue(false),
    ];
    let caught: unknown;
    try { await launchRunRequest(adapter, request, { sandbox: true, requestedAutonomy: "read-only" }); }
    catch (error) { caught = error; }
    finally { for (const spy of spies) spy.mockRestore(); }
    expect(caught).toBeInstanceOf(AggregateError);
    expect((caught as Error).message).toContain("refused after prepare; cleanup failed: private home is busy");
    expect(runtime.unexpectedErrorExitCode(caught)).toBe(64);
  });

  test("an aggregate of cleanup failures alone stays exit 1", () => {
    expect(runtime.unexpectedErrorExitCode(new AggregateError([new UsageRefusalError("a"), new Error("b")], "a; b"))).toBe(1);
    expect(runtime.unexpectedErrorExitCode(new AggregateError([new Error("a")], "a", { cause: new Error("a") }))).toBe(1);
  });
});

describe("the native session budget is not rounded to cents", () => {
  const registryPath = join(root, "state", "live-sessions.json");
  const input = (extra: Partial<SessionMeterInput>): SessionMeterInput =>
    ({ model: undefined, maxBudgetUsd: 1, overrides: [], networkRestricted: false, printOnly: false, registryPath, resumeId: undefined, ...extra });
  const adapter = () => getAdapter("claude", { PATH: "", HOME: join(root, "no-home") });

  test("0.006 USD left is passed as 0.006, not as 0.01", () => {
    writeSessionSpend(registryPath, "nearly-spent", { limit_usd: 1, spent_usd: 0.994, requests: 0 });
    const runLike: RunRequest = { agent: "claude", prompt: "", maxBudgetUsd: 1 };
    openSessionMeter(adapter(), input({ resumeId: "nearly-spent", runLike }));
    expect(runLike.maxBudgetUsd).toBe(0.006);
  });

  test("0.004 USD left resumes instead of being refused as spent", () => {
    writeSessionSpend(registryPath, "almost-spent", { limit_usd: 1, spent_usd: 0.996, requests: 0 });
    const runLike: RunRequest = { agent: "claude", prompt: "", maxBudgetUsd: 1 };
    openSessionMeter(adapter(), input({ resumeId: "almost-spent", runLike }));
    expect(runLike.maxBudgetUsd).toBe(0.004);
    writeSessionSpend(registryPath, "spent", { limit_usd: 1, spent_usd: 1, requests: 0 });
    expect(() => openSessionMeter(adapter(), input({ resumeId: "spent", runLike: { ...runLike } }))).toThrow("has reached its spend limit");
  });
});

test("a deadline that passes while a completed sink run is being stopped does not recast it as a timeout", async () => {
  let kept = "";
  const sink: StdoutSink = {
    completeAfterEndMs: 50,
    start(_write, end) { end(); },
    push(chunk) { kept += chunk; },
    finish() { return kept; },
    keptBytes() { return kept.length; },
  };
  // The child ignores SIGTERM, so the kill grace outlasts the 700 ms deadline.
  const result = await runCapturedCommand(
    [process.execPath, "-e", "process.on('SIGTERM', () => {}); console.log('answer'); await Bun.sleep(60_000)"],
    { cwd: process.cwd(), env: {}, timeoutMs: 700, stdoutSink: sink });
  expect(result.timedOut).toBeUndefined();
  expect(result.exitCode).toBe(0);
  expect(result.success).toBe(true);
  expect(result.stdout).toContain("answer");
}, 20_000);

test("opencode: a --final end that removed the home but lost the registry stamp fails the exit", async () => {
  const dir = mkdtempSync(join(root, "opencode-stamp-"));
  const events: Record<string, any>[] = [];
  let removals = 0;
  const home: SessionPrivateHome = { dir: join(dir, "private"), resumed: true, settled: true, blockedPaths: [],
    settle() {}, remove: () => { removals++; return true; } };
  const options: OpenCodeDriverOptions = {
    resumeSessionId: "ses_stamp1234567890", autonomy: "low", cwd: dir, hermetic: true,
    privateHome: home, final: true, sandboxed: false, sandboxTrust: "standard",
    sandboxNoNet: false, sandboxScrubEnv: false, passEnv: [], authorPrefix: false,
    sessionTimeoutMs: null, registryPath: join(dir, "live-sessions.json"), harnessHome: dir, providerBaseUrl: null,
    spawnTurn: async () => { throw new Error("idle session must not spawn"); },
    sink: (line) => { events.push(JSON.parse(line)); },
  };
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const driver = new OpenCodeSessionDriver(options);
  try {
    driver.adoptResumeClaim();
    const code = driver.run();
    await Bun.sleep(20);
    // The record the session start wrote is gone: the end stamp finds no entry.
    rmSync(join(dir, "live-sessions.json"), { force: true });
    driver.handleCallerLine('{"type":"shutdown"}');
    expect(await code).toBe(1);
    expect(removals).toBe(1);
    expect(errors.mock.calls.flat().join("\n")).toContain("cannot stamp the session end");
    expect(events.at(-1)).toMatchObject({ type: "session_ended", exit_code: 1 });
  } finally { errors.mockRestore(); driver.dispose(); }
});

describe("every caller-home credential name requires the scrub exemption", () => {
  test("each name of the table is a credential name", () => {
    for (const names of Object.values(HARNESS_AUTH_ENV_NAMES)) {
      for (const name of names) expect(isCredentialEnvName(name), name).toBe(true);
    }
    expect(isCredentialEnvName("CLAUDE_SECURESTORAGE_CONFIG_DIR")).toBe(false);
    expect(isCredentialEnvName("OPENAI_BASE_URL")).toBe(false);
  });

  test("a Claude session whose only credential is its OAuth token makes the exemption required", () => {
    const auth = callerHarnessHomeAuthEnvironment("claude", { CLAUDE_CODE_OAUTH_TOKEN: "synthetic" });
    expect(Object.keys(auth)).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
    expect(Object.keys(auth).some(isCredentialEnvName)).toBe(true);
    const options = withKeepEnvExemption({ scrubEnv: true }, auth, false);
    expect(options.keepEnvRequired).toBe(true);
    expect(options.keepEnv).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
  });
});

test("gemini: the access-token copy is removed once the operator's login is gone", () => {
  const source = mkdtempSync(join(root, "gemini-source-"));
  const home = mkdtempSync(join(root, "gemini-home-"));
  mkdirSync(home, { recursive: true });
  writeFileSync(join(source, GEMINI_LOGIN_FILE), JSON.stringify({ access_token: "synthetic-access", refresh_token: "synthetic-refresh", expiry_date: Date.now() + 3_600_000 }));
  expect(writeGeminiAccessOnlyLogin(source, home)).toBe(true);
  expect(existsSync(join(home, GEMINI_LOGIN_FILE))).toBe(true);
  // Logout: the next turn's refresh finds no login.
  rmSync(join(source, GEMINI_LOGIN_FILE));
  expect(writeGeminiAccessOnlyLogin(source, home)).toBe(false);
  expect(existsSync(join(home, GEMINI_LOGIN_FILE))).toBe(false);
});

test("cursor: an overflowed cache sum is marked, so a later turn does not revive the field", () => {
  const big = Number.MAX_SAFE_INTEGER - 1;
  const first = normalizeCursorUsage({ inputTokens: 1, outputTokens: 1, cacheReadTokens: big, cacheWriteTokens: big });
  expect(first.cached_input_tokens).toBeNull();
  expect(overflowedFields(first)).toContain("cached_input_tokens");
  const later = normalizeCursorUsage({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 3, cacheWriteTokens: 4 });
  expect(addUsage(first, later).cached_input_tokens).toBeNull();
  // An unreported counter is not an overflow.
  const unreported = normalizeCursorUsage({ inputTokens: 1, outputTokens: 1 });
  expect(overflowedFields(unreported)).toEqual([]);
  expect(addUsage(unreported, later).cached_input_tokens).toBe(7);
});
