/**
 * Launches that share the operator's Claude login on macOS.
 *
 * Claude Code keeps one OAuth login per profile in the macOS Keychain. Each
 * process that uses it can refresh the access token, and a refresh replaces
 * the single refresh token. A process killed between the provider's answer
 * and the Keychain write leaves the superseded token behind, and the
 * provider then revokes the whole login. Many concurrent launches under
 * load, each with a kill timeout, make that likely.
 *
 * A launch shares the login when the agent is `claude`, the child gets no
 * token, API key, or provider endpoint in its environment, and the child
 * can reach the Keychain: every unsandboxed launch, and a sandboxed launch
 * with the login-store grant. Such a headless launch (`run`, `check`)
 * takes one of a small number of cross-process slots first and waits for
 * one inside its own timeout. Every such launch, a TUI included, also
 * gets a longer interval between SIGTERM and SIGKILL when it is stopped.
 * Sessions already wait 30 s (DEFAULT_SHUTDOWN_GRACE_MS).
 *
 * A headless launch also runs behind the refresh guard
 * (src/claude-refresh-guard.ts): it cannot reach the OAuth token endpoint,
 * so it never sends the refresh token. Behind the guard the slots are not
 * needed, and no limit applies unless one is configured. With the guard
 * off or not applicable, the default limit of 2 applies.
 */
import { join } from "node:path";
import { codemuxStateDir } from "./call-log.js";
import { loadConfig } from "./config.js";
import { attachRefreshGuard, refreshGuardEnabled } from "./claude-refresh-guard.js";
import { acquireSlot } from "./login-slots.js";
import { grantsLoginStore, usesOperatorLogin } from "./sandbox-login-policy.js";
import type { SandboxOptions } from "./sandbox.js";
import type { AgentId } from "./types.js";
import { UsageRefusalError } from "./validation.js";

export const SHARED_LOGIN_CONCURRENCY_ENV = "CODEMUX_CLAUDE_SHARED_LOGIN_CONCURRENCY";
export const DEFAULT_SHARED_LOGIN_CONCURRENCY = 2;
export const MAX_SHARED_LOGIN_CONCURRENCY = 1024;
/** SIGTERM to SIGKILL for a launch that shares the login: long enough for
 * a refresh in flight to store its token (Claude's own refresh lock goes
 * stale after 15 s). */
export const SHARED_LOGIN_TERMINATION_GRACE_MS = 15_000;
/** The timeout a run has when none was given (DEFAULT_RUN_TIMEOUT_MS). */
const DEFAULT_WAIT_MS = 30 * 60 * 1000;

export interface SharedLoginLaunch {
  agentId: AgentId | undefined;
  /** Whether the child runs under scode. */
  sandboxed: boolean;
  /** The resolved sandbox options of a sandboxed launch. */
  sandboxOptions?: SandboxOptions;
  /** The environment the child receives. */
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

/** Whether the child reads and can rotate the operator's Keychain login. */
export function sharesClaudeLogin(launch: SharedLoginLaunch): boolean {
  if (launch.agentId !== "claude" || (launch.platform ?? process.platform) !== "darwin") return false;
  const options: SandboxOptions = { ...launch.sandboxOptions, agentId: "claude" };
  return launch.sandboxed ? grantsLoginStore(options, launch.env) : usesOperatorLogin(options, launch.env);
}

/** Whether the launch runs under `--sandbox-provider-net` with the refresh
 * guard on: its allowlist then has no token host. */
function providerNetGuarded(launch: SharedLoginLaunch): boolean {
  return launch.sandboxed && (launch.sandboxOptions?.providerNet === true || launch.sandboxOptions?.netProxy !== undefined) &&
    refreshGuardEnabled();
}

/** The SIGTERM-to-SIGKILL interval of a launch, or undefined for the default. */
export function sharedLoginGraceMs(launch: SharedLoginLaunch): number | undefined {
  return sharesClaudeLogin(launch) ? SHARED_LOGIN_TERMINATION_GRACE_MS : undefined;
}

/** A whole number from 0 to MAX_SHARED_LOGIN_CONCURRENCY, or null. */
export function parseSharedLoginConcurrency(value: unknown): number | null {
  const parsed = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  return typeof parsed === "number" && Number.isInteger(parsed) && parsed >= 0 && parsed <= MAX_SHARED_LOGIN_CONCURRENCY
    ? parsed : null;
}

/** The cap: the environment variable, else the user configuration, else
 * `fallback` (2 without the refresh guard, 0 behind it). 0 means no cap.
 * Read from codemux's own environment, never the child's. */
export function sharedLoginConcurrency(
  environment: NodeJS.ProcessEnv = process.env,
  configured: () => number | undefined = () => loadConfig().claudeSharedLoginConcurrency,
  fallback: number = DEFAULT_SHARED_LOGIN_CONCURRENCY
): number {
  const raw = environment[SHARED_LOGIN_CONCURRENCY_ENV];
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = parseSharedLoginConcurrency(raw);
    if (parsed === null) {
      throw new UsageRefusalError(
        `${SHARED_LOGIN_CONCURRENCY_ENV} must be a whole number from 0 to ${MAX_SHARED_LOGIN_CONCURRENCY} (0 means no limit)`);
    }
    return parsed;
  }
  let value: number | undefined;
  // An unreadable configuration is reported by the command itself.
  try { value = configured(); } catch { value = undefined; }
  return value ?? fallback;
}

export interface SharedLoginBudget {
  /** What is left of the launch's timeout after the wait for a slot. */
  timeoutMs: number | undefined;
  terminationGraceMs?: number;
  /** The refresh guard's variables, to lay over the child's environment. */
  guardEnv?: Record<string, string>;
}

export interface SharedLoginDeps {
  limit?: number;
  /** The refresh guard of this launch; null runs without one. */
  guard?: (env: NodeJS.ProcessEnv) => Promise<{ env: Record<string, string> } | null>;
  directory?: string;
  pollMs?: number;
  warn?: (line: string) => void;
}

/** Run one headless launch. A launch that shares the login holds a slot
 * for as long as `run` takes; the wait for the slot counts against
 * `timeoutMs`. A slot directory that cannot be used never fails the
 * launch: it runs without the cap, after one warning. */
export async function withSharedClaudeLogin<T>(
  launch: SharedLoginLaunch,
  timeoutMs: number | undefined,
  run: (budget: SharedLoginBudget) => Promise<T>,
  deps: SharedLoginDeps = {}
): Promise<T> {
  if (!sharesClaudeLogin(launch)) return run({ timeoutMs });
  const terminationGraceMs = SHARED_LOGIN_TERMINATION_GRACE_MS;
  const warn = deps.warn ?? ((line: string) => console.error(line));
  // Under --sandbox-provider-net the allowlist itself leaves the token
  // hosts out (withProviderNetTargets), and its proxy variables stay.
  const guard = providerNetGuarded(launch) ? { env: {} }
    : await (deps.guard ?? ((env: NodeJS.ProcessEnv) => attachRefreshGuard(env, { warn })))(launch.env);
  const guardEnv = guard === null ? undefined : guard.env;
  const limit = deps.limit ??
    sharedLoginConcurrency(process.env, undefined, guard === null ? DEFAULT_SHARED_LOGIN_CONCURRENCY : 0);
  if (limit === 0) return run({ timeoutMs, terminationGraceMs, guardEnv });
  const budgetMs = timeoutMs ?? DEFAULT_WAIT_MS;
  const started = performance.now();
  let slot: Awaited<ReturnType<typeof acquireSlot>>;
  try {
    slot = await acquireSlot({
      directory: deps.directory ?? join(codemuxStateDir(), "claude-login-slots"),
      limit,
      waitMs: budgetMs,
      pollMs: deps.pollMs,
      onWait: (inUse) => warn(`codemux: waiting for a shared Claude login slot (${inUse} in use)`),
    });
  } catch (error) {
    warn(`codemux: the shared Claude login limit is not applied to this launch: ${error instanceof Error ? error.message : String(error)}`);
    return run({ timeoutMs, terminationGraceMs, guardEnv });
  }
  if ("timedOut" in slot) {
    throw new UsageRefusalError(
      `no shared Claude login slot became free within the launch's ${budgetMs} ms timeout ` +
      `(${slot.inUse} in use, limit ${limit}). Launches that share the Keychain login run ${limit} at a time. ` +
      "Set CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`) to run without the shared login, or raise " +
      `claudeSharedLoginConcurrency (${SHARED_LOGIN_CONCURRENCY_ENV}); see docs/authentication.md`);
  }
  try {
    const waited = Math.round(performance.now() - started);
    return await run({ timeoutMs: Math.max(1, budgetMs - waited), terminationGraceMs, guardEnv });
  } finally {
    slot.release();
  }
}

/** The refresh guard's variables for a session child, which is spawned
 * without `withSharedClaudeLogin`: empty when the child does not share
 * the login or runs without the guard. */
export async function sharedLoginGuardEnv(
  launch: SharedLoginLaunch,
  guard: (env: NodeJS.ProcessEnv) => Promise<{ env: Record<string, string> } | null> = (env) => attachRefreshGuard(env)
): Promise<Record<string, string>> {
  if (!sharesClaudeLogin(launch) || providerNetGuarded(launch)) return {};
  return (await guard(launch.env))?.env ?? {};
}
