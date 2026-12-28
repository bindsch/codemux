/**
 * The session spawn path (design §4.7): a peer of `runSandboxedWithStdin`
 * in cli-runtime.ts, not a detour through it — that path writes stdin
 * once and closes it, caps capture at 16 MiB, and force-kills 2 s after
 * a signal, all wrong for a hours-long bidirectional stream. Every seam
 * that makes "codemux executes only what it validated" true is reused
 * verbatim here: the working-directory validation, the project scode
 * policy refusal, the scode resolution and compatibility probe, the
 * trusted-command resolution, the --keep-env resolution, and the scode
 * argv/env builders. A parity test asserts the scode argv prefix and
 * environment this builds match `run`'s for the same request.
 */

import { sharedLoginGuardEnv } from "../claude-shared-login.js";
import { attachProviderNet, previewProviderNet } from "../provider-net.js";
import { guardChildKeychainHomes } from "../darwin-keychain-home.js";
import {
  assertCompatibleScode,
  assertNoProjectScodePolicy,
  resolveKeepEnvSandboxOptions,
  resolveScodeExecutableForEnv,
} from "../cli-runtime.js";
import {
  executableCheck,
  commandProgramIndex,
  resolveTrustedCommand,
  trustCheckedCommandChecks,
  trustCheckedCommandPaths,
  type ExecutableCheck,
} from "../executable-security.js";
import { buildSandboxEnv, buildScodeCommand, type SandboxOptions } from "../sandbox.js";
import { scodeSupportsAllowRo, scodeSupportsAllowStaged, scodeSupportsNoCredentialSync, scodeSupportsNoLoginStore } from "../cli-runtime/scode.js";
import { reportSandboxLoginStore } from "../sandbox-login-notice.js";
import { sandboxLoginUnavailable } from "../sandbox-login-policy.js";
import { validateWorkingDirectory } from "../validation.js";
import { withOperatorReadOnlyGrants } from "../sandbox-operator-grants.js";
import type { AgentId, AutonomyLevel } from "../types.js";
import type { SessionFatal } from "./process.js";
import { SessionProcess, type SessionProcessOptions } from "./process.js";
import { beginKimiPrivateState } from "../kimi-auth-state.js";

/** The final launch and its pinned native program, including any scode/env prefix. */
export interface ResolvedSessionLaunch {
  command: string[];
  programIndex: number;
  env: Record<string, string>;
  executablePin: { requiredPaths: readonly string[]; checks: readonly ExecutableCheck[] };
}

export interface SessionSpawnOptions {
  /** The harness the child is. Required: what the spawn does for one
   * harness (the Claude refresh guard) is decided from this declared
   * identity, never from the command's file name, which a version-named
   * or script install does not carry. */
  agentId: AgentId;
  cwd?: string;
  sandboxed: boolean;
  /** The autonomy the caller asked for; it selects the scode policy. */
  autonomy: AutonomyLevel;
  sandboxOptions?: SandboxOptions;
  graceMs?: number;
  /** Adapter env omissions, deleted from the sandbox environment like
   * `runSandboxedWithStdin` deletes them (belt over buildExecutionEnv). */
  envOmissions?: readonly string[];
  /** Executables the command embeds inside an argument (the Playwright
   * MCP binary inside --mcp-config JSON, review round 110): trust-checked
   * where the argv was built, invisible to the command re-check, and
   * revalidated here immediately before the spawn. */
  extraExecutableChecks?: readonly ExecutableCheck[];
  /** True once the caller gave up on this spawn (an end path whose
   * bounded wait ran out, spawn-wait.ts). Read synchronously right before
   * the process is created, after every await: a spawn that was stalled
   * in a probe then rejects instead of starting a child the session's
   * cleanup has already run past (review round 111). */
  abandoned?: () => boolean;
  /** Recheck caller-owned state after asynchronous probes, before creating a child. */
  validateBeforeSpawn?: () => void;
  onResolvedLaunch?: (launch: ResolvedSessionLaunch) => void;
  /** Test seams of the refresh-guard lookup: the platform it decides for and the guard it attaches. */
  sharedLogin?: { platform?: NodeJS.Platform; guard?: Parameters<typeof sharedLoginGuardEnv>[1] };
}

/** The refusal of a spawn its caller abandoned while it was resolving. */
function refuseAbandonedSpawn(options: SessionSpawnOptions): void {
  if (options.abandoned?.() === true) {
    throw new Error("the session spawn was abandoned before its process started");
  }
}

/**
 * Everything the sandboxed half of a session spawn resolves before the
 * spawn itself: the scode argv and the child environment. Split out of
 * spawnSessionChild so `session --print-sandbox` can resolve exactly what
 * a spawn would exec — probes, trusted-command resolution, keep-env
 * resolution included — without creating a process. `workdir` is the
 * already-validated working directory.
 */
export async function resolveSessionSandboxSpawn(
  command: string[],
  env: Record<string, string>,
  options: SessionSpawnOptions,
  workdir: string,
  /** True for the real spawn only: a preview starts no provider-net proxy
   * and prints placeholders (buildScodeCommand). */
  spawning = false
): Promise<{
  scodeCmd: string[];
  programIndex: number;
  sandboxEnv: Record<string, string>;
  /** This spawn's own resolutions, captured in each resolution's own
   * synchronous block (round 20, minor 6): the scode identity before
   * the first await, and the resolved command's trust-checked
   * positions right after resolveTrustedCommand. The SessionProcess
   * re-stats pins these, so its check compares this spawn's identities
   * alone — the same pin the run path applies at its spawn. */
  executablePin: {
    requiredPaths: readonly string[];
    checks: readonly ExecutableCheck[];
  };
}> {
  assertNoProjectScodePolicy(workdir);
  // The launch environment's PATH, the same resolver the run runner
  // uses (resolveScodeExecutableForEnv): the session's scode and the
  // run's are one binary for one launch environment, never two
  // lookups that can disagree (round al14).
  const scode = resolveScodeExecutableForEnv(env, workdir);
  if (!scode) throw new Error("scode is not installed");
  // Captured before the first await (the rule executableCheck's doc
  // states): the probes below await, and a capture after them could
  // read another launch's record for the same path (round 20, minor 7).
  const scodeCheck = executableCheck(scode);
  const scodeVersion = await assertCompatibleScode(scode, workdir, env);
  // The keep-env seam the run runner owns (runSandboxedWithStdin): the
  // session's sandbox options may carry the exemption for the env the
  // CLI injected (an override's credential above all), and the same
  // resolver decides — keep, drop, or refuse with the run path's
  // message — so the two spawn paths cannot drift.
  const effectiveSandboxOptions = await resolveKeepEnvSandboxOptions(
    scode,
    workdir,
    env,
    spawning ? await attachProviderNet(options.sandboxOptions, scodeVersion) : previewProviderNet(options.sandboxOptions, scodeVersion)
  );
  const resolved = resolveTrustedCommand(
    command,
    "sandbox command",
    workdir,
    env.PATH ?? ""
  );
  const executablePin = {
    requiredPaths: [...trustCheckedCommandPaths(resolved), scode],
    checks: [
      ...trustCheckedCommandChecks(resolved),
      ...(scodeCheck === null ? [] : [scodeCheck]),
      // The argv's nested executables (review round 110) join the same
      // pin: the SessionProcess re-stats them beside the command's own
      // positions immediately before the spawn.
      ...(options.extraExecutableChecks ?? []),
    ],
  };
  const scodeCmd = buildScodeCommand(
    resolved,
    workdir,
    options.autonomy,
    withOperatorReadOnlyGrants(effectiveSandboxOptions),
    scode,
    env,
    scodeSupportsAllowRo(scodeVersion),
    scodeSupportsAllowStaged(scodeVersion), scodeSupportsNoLoginStore(scodeVersion),
    undefined, scodeSupportsNoCredentialSync(scodeVersion)
  );
  const sandboxEnv = buildSandboxEnv(env, effectiveSandboxOptions);
  reportSandboxLoginStore(scodeCmd, effectiveSandboxOptions, true, undefined, undefined, env);
  for (const name of options.envOmissions ?? []) delete sandboxEnv[name];
  return { scodeCmd, sandboxEnv, executablePin,
    programIndex: scodeCmd.length - resolved.length + commandProgramIndex(resolved) };
}

/**
 * Spawn the session child — scode-wrapped by default, direct otherwise —
 * returning the streaming process. Every pre-spawn check mirrors
 * `runSandboxedWithStdin` (async because the scode compatibility probe
 * is), minus the capture/timeout machinery a stream must not have. The
 * one deliberate exception: run's scode-accounting checks
 * (`assertScodeSupportsAccounting`, `warnIfSinkInsideWorkdir`) have no
 * counterpart here because the session surface exposes no accounting
 * flags — `sandboxOptions.accountFile` can never be set on this path.
 */
export async function spawnSessionChild(
  command: string[],
  env: Record<string, string>,
  options: SessionSpawnOptions,
  hooks: {
    onLine: (line: string) => void;
    onBytes?: (bytes: Uint8Array) => void;
    onStdoutEnd?: () => void;
    onFatal: (fatal: SessionFatal) => void;
    onStderr?: (added: string) => void;
  }
): Promise<SessionProcess> {
  const workdir = validateWorkingDirectory(options.cwd) ?? process.cwd();
  // The same shape rule `resolveExecutionCommand` holds the run path to:
  // a NUL in any argument can never be a real argv element.
  if (
    command.length === 0 ||
    typeof command[0] !== "string" ||
    command[0].length === 0 ||
    command.some((argument) => typeof argument !== "string" || argument.includes("\0"))
  ) {
    throw new Error("session command produced an invalid command");
  }
  // Every HOME the session child runs under (a fresh or resumed private
  // home, a caller's --harness-home) resolves a default keychain before any
  // probe runs; SessionProcess repeats the check at the spawn itself.
  // The check can add a link to that home, so the two refusals that must
  // come before any change run first: a spawn that was abandoned, and a
  // caller-owned home that fails its integrity check.
  refuseAbandonedSpawn(options);
  options.validateBeforeSpawn?.();
  guardChildKeychainHomes(command, env, workdir);
  if (options.sandboxed) {
    const { scodeCmd, sandboxEnv, executablePin, programIndex } = await resolveSessionSandboxSpawn(
      command,
      env,
      options,
      workdir,
      true
    );
    refuseAbandonedSpawn(options);
    if (!sandboxLoginUnavailable(options.sandboxOptions, env)) {
      reportSandboxLoginStore(scodeCmd, options.sandboxOptions, false, undefined, undefined, env);
    }
    options.validateBeforeSpawn?.();
    // A Claude session child that shares the login never refreshes it
    // (src/claude-refresh-guard.ts).
    const guardedEnv = { ...sandboxEnv, ...await sharedLoginGuardEnv({
      agentId: options.agentId, sandboxed: true, sandboxOptions: options.sandboxOptions, env, platform: options.sharedLogin?.platform },
      options.sharedLogin?.guard) };
    refuseAbandonedSpawn(options);
    options.onResolvedLaunch?.({ command: scodeCmd, env: guardedEnv, executablePin, programIndex });
    return spawnWithKimiState({
      command: scodeCmd,
      cwd: workdir,
      env: guardedEnv,
      graceMs: options.graceMs,
      executableChecks: executablePin,
      ...hooks,
    }, command);
  }
  // The direct half mirrors runDirect in launch.ts: the same trusted
  // resolution, the caller-provided execution environment, no scode. The
  // argv's nested executables (review round 110) join the pin here too.
  const resolved = resolveTrustedCommand(
    command,
    "session command",
    workdir,
    env.PATH ?? ""
  );
  refuseAbandonedSpawn(options);
  options.validateBeforeSpawn?.();
  const executablePin = {
    requiredPaths: trustCheckedCommandPaths(resolved),
    checks: [...trustCheckedCommandChecks(resolved), ...(options.extraExecutableChecks ?? [])],
  };
  const directEnv = { ...env, ...await sharedLoginGuardEnv(
    { agentId: options.agentId, sandboxed: false, env, platform: options.sharedLogin?.platform }, options.sharedLogin?.guard) };
  refuseAbandonedSpawn(options);
  options.onResolvedLaunch?.({ command: resolved, env: directEnv, executablePin, programIndex: commandProgramIndex(resolved) });
  return spawnWithKimiState({
    command: resolved,
    cwd: workdir,
    env: directEnv,
    graceMs: options.graceMs,
    executableChecks: executablePin,
    ...hooks,
  }, command);
}

/** A Kimi child in a private brand home gets the operator's device state
 * before it starts and publishes native-created state once the session
 * tree has settled (src/kimi-auth-state.ts). No lock is held meanwhile:
 * any other child, and a plain Kimi run, starts with no wait. */
function spawnWithKimiState(processOptions: SessionProcessOptions, originalCommand: readonly string[]): SessionProcess {
  const state = beginKimiPrivateState(originalCommand, processOptions.env, processOptions.cwd);
  try {
    const child = new SessionProcess(processOptions);
    child.settled = child.settled.finally(state.end);
    return child;
  } catch (error) { state.end(); throw error; }
}
