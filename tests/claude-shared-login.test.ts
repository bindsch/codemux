import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SHARED_LOGIN_CONCURRENCY, SHARED_LOGIN_CONCURRENCY_ENV, SHARED_LOGIN_TERMINATION_GRACE_MS,
  sharedLoginConcurrency, sharedLoginGraceMs, sharesClaudeLogin, withSharedClaudeLogin, type SharedLoginLaunch,
} from "../src/claude-shared-login.js";
import { ConfigError, loadConfig } from "../src/config.js";
import { guardedWait } from "../src/process-guarded-wait.js";
import { FORCE_KILL_DELAY_MS, runCapturedCommand, TIMEOUT_EXIT_CODE } from "../src/process-runner.js";
import { DEFAULT_SHUTDOWN_GRACE_MS } from "../src/session/process.js";
import { USAGE_REFUSAL_EXIT_CODE, UsageRefusalError } from "../src/validation.js";

const root = mkdtempSync(join(tmpdir(), "codemux-shared-login-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let counter = 0;
const directory = (): string => join(root, `slots-${counter++}`);
const mac = (launch: Partial<SharedLoginLaunch>): SharedLoginLaunch =>
  ({ agentId: "claude", sandboxed: true, env: {}, platform: "darwin", ...launch });
const shared = mac({ sandboxOptions: { agentId: "claude", loginStore: true } });

test("which launches share the Keychain login", () => {
  // Sandboxed: only with the effective login-store grant.
  expect(sharesClaudeLogin(shared)).toBe(true);
  expect(sharesClaudeLogin(mac({ sandboxOptions: { agentId: "claude" } }))).toBe(false);
  expect(sharesClaudeLogin(mac({ sandboxOptions: { agentId: "claude", loginStore: true, noLoginStore: true } }))).toBe(false);
  expect(sharesClaudeLogin(mac({ sandboxOptions: { agentId: "claude", loginStore: true, trust: "untrusted" } }))).toBe(false);
  // Unsandboxed: the child reaches the Keychain without any grant.
  expect(sharesClaudeLogin(mac({ sandboxed: false }))).toBe(true);
  // A token, a key, or a provider endpoint in the child's environment: never.
  for (const env of [{ CLAUDE_CODE_OAUTH_TOKEN: "synthetic" }, { ANTHROPIC_API_KEY: "synthetic" },
    { ANTHROPIC_AUTH_TOKEN: "synthetic" }, { ANTHROPIC_BASE_URL: "http://127.0.0.1:1" }]) {
    expect(sharesClaudeLogin({ ...shared, env })).toBe(false);
    expect(sharesClaudeLogin(mac({ sandboxed: false, env }))).toBe(false);
    expect(sharedLoginGraceMs({ ...shared, env })).toBeUndefined();
  }
  // A key the scrub removes does not reach the child, so the login is shared.
  expect(sharesClaudeLogin(mac({ sandboxOptions: { agentId: "claude", loginStore: true, scrubEnv: true },
    env: { ANTHROPIC_API_KEY: "synthetic" } }))).toBe(true);
  // Other agents and other platforms.
  for (const agentId of ["zai", "codex", "agy", undefined] as const) {
    expect(sharesClaudeLogin({ ...shared, agentId })).toBe(false);
    expect(sharesClaudeLogin(mac({ agentId, sandboxed: false }))).toBe(false);
  }
  expect(sharesClaudeLogin({ ...shared, platform: "linux" })).toBe(false);
  expect(sharesClaudeLogin(mac({ sandboxed: false, platform: "linux" }))).toBe(false);
});

test("the stop interval of a shared-login launch is at least 10 s, and sessions already wait longer", () => {
  expect(SHARED_LOGIN_TERMINATION_GRACE_MS).toBeGreaterThanOrEqual(10_000);
  expect(sharedLoginGraceMs(shared)).toBe(SHARED_LOGIN_TERMINATION_GRACE_MS);
  expect(sharedLoginGraceMs(mac({ sandboxed: false }))).toBe(SHARED_LOGIN_TERMINATION_GRACE_MS);
  expect(DEFAULT_SHUTDOWN_GRACE_MS).toBeGreaterThanOrEqual(10_000);
  expect(FORCE_KILL_DELAY_MS).toBeLessThan(10_000);
});

test("the limit comes from the environment, then the configuration, then the default", () => {
  expect(DEFAULT_SHARED_LOGIN_CONCURRENCY).toBe(2);
  expect(sharedLoginConcurrency({}, () => undefined)).toBe(2);
  expect(sharedLoginConcurrency({}, () => 5)).toBe(5);
  expect(sharedLoginConcurrency({}, () => 0)).toBe(0);
  expect(sharedLoginConcurrency({ [SHARED_LOGIN_CONCURRENCY_ENV]: "7" }, () => 5)).toBe(7);
  expect(sharedLoginConcurrency({ [SHARED_LOGIN_CONCURRENCY_ENV]: "0" }, () => 5)).toBe(0);
  expect(sharedLoginConcurrency({ [SHARED_LOGIN_CONCURRENCY_ENV]: "" }, () => 5)).toBe(5);
  // An unreadable configuration is the command's to report: the default applies.
  expect(sharedLoginConcurrency({}, () => { throw new ConfigError("broken"); })).toBe(2);
  for (const bad of ["-1", "1.5", "two", "1025", "1e3"]) {
    let refusal: unknown;
    try { sharedLoginConcurrency({ [SHARED_LOGIN_CONCURRENCY_ENV]: bad }, () => 5); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(UsageRefusalError);
    expect((refusal as Error).message).toContain(SHARED_LOGIN_CONCURRENCY_ENV);
  }
});

test("claudeSharedLoginConcurrency is a configuration key with the same bounds", () => {
  const dir = mkdtempSync(join(root, "config-"));
  const path = join(dir, "config.yaml");
  for (const value of [0, 2, 1024]) {
    writeFileSync(path, `claudeSharedLoginConcurrency: ${value}\n`);
    expect(loadConfig(path).claudeSharedLoginConcurrency).toBe(value);
  }
  writeFileSync(path, "defaultAgent: claude\n");
  expect(loadConfig(path).claudeSharedLoginConcurrency).toBeUndefined();
  for (const value of ["-1", "1.5", "true", "'2'", "1025"]) {
    writeFileSync(path, `claudeSharedLoginConcurrency: ${value}\n`);
    expect(() => loadConfig(path)).toThrow("claudeSharedLoginConcurrency must be a whole number from 0 to 1024");
  }
});

test("a launch that does not share the login takes no slot and keeps its timeout and default stop interval", async () => {
  const dir = directory();
  for (const launch of [mac({ sandboxOptions: { agentId: "claude" } }), { ...shared, env: { CLAUDE_CODE_OAUTH_TOKEN: "synthetic" } },
    { ...shared, agentId: "zai" as const }, { ...shared, platform: "linux" as const }]) {
    const budget = await withSharedClaudeLogin(launch, 1_234, async (given) => given, { limit: 1, directory: dir });
    expect(budget).toEqual({ timeoutMs: 1_234 });
  }
  expect(existsSync(dir)).toBe(false);
});

test("a shared-login launch holds a slot while it runs and releases it on success and on failure", async () => {
  const dir = directory();
  const budget = await withSharedClaudeLogin(shared, 5_000, async (given) => {
    expect(readdirSync(dir)).toEqual(["slot-0"]);
    return given;
  }, { limit: 2, directory: dir });
  expect(budget.terminationGraceMs).toBe(SHARED_LOGIN_TERMINATION_GRACE_MS);
  expect(budget.timeoutMs).toBeGreaterThan(4_000);
  expect(budget.timeoutMs).toBeLessThanOrEqual(5_000);
  expect(readdirSync(dir)).toEqual([]);
  await expect(withSharedClaudeLogin(shared, 5_000, async () => { throw new Error("launch failed"); },
    { limit: 2, directory: dir })).rejects.toThrow("launch failed");
  expect(readdirSync(dir)).toEqual([]);
});

test("a launch over the limit waits, says so once, and the wait counts against its timeout", async () => {
  const dir = directory();
  const lines: string[] = [];
  let releaseFirst: () => void = () => {};
  const first = withSharedClaudeLogin(shared, 10_000, () => new Promise<void>((resolve) => { releaseFirst = resolve; }),
    { limit: 1, directory: dir });
  await Bun.sleep(50);
  const second = withSharedClaudeLogin(mac({ sandboxed: false }), 10_000, async (given) => given,
    { limit: 1, directory: dir, pollMs: 25, warn: (line) => lines.push(line) });
  await Bun.sleep(400);
  releaseFirst();
  await first;
  const budget = await second;
  expect(lines).toEqual(["codemux: waiting for a shared Claude login slot (1 in use)"]);
  expect(budget.timeoutMs).toBeLessThanOrEqual(10_000 - 350);
  expect(budget.timeoutMs).toBeGreaterThan(8_000);
  expect(readdirSync(dir)).toEqual([]);
});

test("a launch whose timeout ends during the wait is refused with exit 64 and never runs", async () => {
  const dir = directory();
  let release: () => void = () => {};
  const holder = withSharedClaudeLogin(shared, 10_000, () => new Promise<void>((resolve) => { release = resolve; }),
    { limit: 1, directory: dir });
  await Bun.sleep(50);
  let ran = false;
  let refusal: unknown;
  const started = performance.now();
  try {
    await withSharedClaudeLogin(shared, 300, async () => { ran = true; }, { limit: 1, directory: dir, pollMs: 25, warn: () => {} });
  } catch (error) { refusal = error; }
  expect(performance.now() - started).toBeGreaterThanOrEqual(290);
  expect(ran).toBe(false);
  expect(refusal).toBeInstanceOf(UsageRefusalError);
  expect(USAGE_REFUSAL_EXIT_CODE).toBe(64);
  const message = (refusal as Error).message;
  expect(message).toContain("no shared Claude login slot became free within the launch's 300 ms timeout (1 in use, limit 1)");
  expect(message).toContain("CLAUDE_CODE_OAUTH_TOKEN");
  expect(message).toContain("claudeSharedLoginConcurrency");
  release();
  await holder;
});

test("limit 0 means no cap, and an unusable slot directory never fails the launch", async () => {
  const dir = directory();
  const unlimited = await Promise.all([1, 2, 3].map(() =>
    withSharedClaudeLogin(shared, 2_000, async (given) => { await Bun.sleep(50); return given; }, { limit: 0, directory: dir, guard: async () => null })));
  expect(unlimited).toEqual(Array(3).fill({ timeoutMs: 2_000, terminationGraceMs: SHARED_LOGIN_TERMINATION_GRACE_MS }));
  expect(existsSync(dir)).toBe(false);
  const blocked = join(root, "a-file");
  writeFileSync(blocked, "");
  const lines: string[] = [];
  const budget = await withSharedClaudeLogin(shared, 2_000, async (given) => given,
    { limit: 1, directory: join(blocked, "slots"), warn: (line) => lines.push(line), guard: async () => null });
  expect(budget).toEqual({ timeoutMs: 2_000, terminationGraceMs: SHARED_LOGIN_TERMINATION_GRACE_MS });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("the shared Claude login limit is not applied to this launch");
});

// A child that needs 3 s after SIGTERM to finish its write, as a token
// refresh in flight does. The default 2 s interval kills it first.
const slowStop = (marker: string): string[] => ["/bin/sh", "-c",
  `trap 'sleep 3; printf stored > "${marker}"; exit 0' TERM; printf ready; while :; do sleep 0.1; done`];

test("a timed-out run with the shared-login stop interval lets the child finish; the default interval does not", async () => {
  const dir = mkdtempSync(join(root, "grace-"));
  const quick = join(dir, "quick"), slow = join(dir, "slow");
  const killed = await runCapturedCommand(slowStop(quick), { cwd: dir, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 500 });
  expect(killed.exitCode).toBe(TIMEOUT_EXIT_CODE);
  expect(existsSync(quick)).toBe(false);
  const started = performance.now();
  const graceful = await runCapturedCommand(slowStop(slow), { cwd: dir, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 500,
    terminationGraceMs: SHARED_LOGIN_TERMINATION_GRACE_MS });
  expect(graceful.exitCode).toBe(TIMEOUT_EXIT_CODE);
  expect(graceful.timedOut).toBe(true);
  expect(readFileSync(slow, "utf8")).toBe("stored");
  // The run returns when the child exits, not after the whole interval.
  expect(performance.now() - started).toBeLessThan(SHARED_LOGIN_TERMINATION_GRACE_MS - 2_000);
}, 40_000);

test("an interactive wait takes the same stop interval", async () => {
  const dir = mkdtempSync(join(root, "tui-grace-"));
  mkdirSync(dir, { recursive: true });
  const spawn = (marker: string) => () => Bun.spawn(slowStop(marker), { cwd: dir, stdout: "ignore", stderr: "ignore", stdin: "ignore",
    env: { PATH: "/usr/bin:/bin" } });
  expect(await guardedWait(spawn(join(dir, "quick")), 500)).toBe(TIMEOUT_EXIT_CODE);
  expect(existsSync(join(dir, "quick"))).toBe(false);
  expect(await guardedWait(spawn(join(dir, "slow")), 500, SHARED_LOGIN_TERMINATION_GRACE_MS)).toBe(TIMEOUT_EXIT_CODE);
  expect(readFileSync(join(dir, "slow"), "utf8")).toBe("stored");
}, 40_000);

test("both headless spawn sites and both interactive ones go through the shared-login policy", async () => {
  const source = (path: string) => Bun.file(join(import.meta.dir, "..", path)).text();
  // Both sites start the harness through runWithStderrStopRetry, which passes these options to runCapturedCommand.
  expect(await source("src/launch/direct.ts")).toMatch(
    /withSharedClaudeLogin\(\{ agentId: adapter\.id, sandboxed: false, env \}, request\.timeoutMs,\s*\(\{ guardEnv, \.\.\.budget \}\) => withKimiPrivateState\([^]*?runWithStderrStopRetry\(command, \{\s*cwd,\s*env: guardEnv === undefined \? env : \{ \.\.\.env, \.\.\.guardEnv \},[^]*?\.\.\.budget,/);
  const runtime = await source("src/cli-runtime.ts");
  expect(runtime).toMatch(
    /withSharedClaudeLogin\(\{ agentId: effectiveSandboxOptions\?\.agentId, sandboxed: true,\s*sandboxOptions: effectiveSandboxOptions, env: extraEnv \?\? process\.env \}, timeoutMs,\s*\(\{ guardEnv, \.\.\.budget \}\) => withKimiPrivateState\([^]*?runWithStderrStopRetry\(scodeCmd, \{[^]*?env: guardEnv === undefined \? env : \{ \.\.\.env, \.\.\.guardEnv \},[^]*?\.\.\.budget,/);
  expect(runtime).toMatch(/guardedWait\(spawnSandboxChild, undefined, sharedLoginGraceMs\(/);
  expect(await source("src/adapters/interactive.ts")).toMatch(/sharedLoginGraceMs\(\{ agentId: this\.id, sandboxed: false, env \}\)/);
  // Both halves of a session spawn lay the refresh guard's variables over the child's environment.
  const session = await source("src/session/spawn.ts");
  expect(session).toMatch(/const guardedEnv = \{ \.\.\.sandboxEnv, \.\.\.await sharedLoginGuardEnv\(/);
  expect(session).toMatch(/const directEnv = \{ \.\.\.env, \.\.\.await sharedLoginGuardEnv\(/);
  expect(session).toMatch(/env: guardedEnv,/);
  expect(session).toMatch(/env: directEnv,/);
});
