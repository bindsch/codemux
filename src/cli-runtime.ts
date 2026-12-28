import { attachProviderNet, previewProviderNet } from "./provider-net.js";
import { isAbsolute } from "node:path";
import { guardedWait, type StdoutSink } from "./process-runner.js";
import { runWithStderrStopRetry } from "./process-stderr-retry.js";
import { withKimiPrivateState } from "./kimi-auth-state.js";
import { assertExecutablesUnchanged, executableCheck, resolveTrustedCommand, resolveTrustedExecutable, trustCheckedCommandChecks, trustCheckedCommandPaths, type ExecutableCheck } from "./executable-security.js";
import { activeRedirects, probeEnvironment } from "./environment.js";
import { ALLOW_UNTESTED_ENV, assertSupportedHarnessVersion, VersionProbeTimeoutError } from "./harness-compatibility.js";
import { buildSandboxEnv, buildScodeCommand, sandboxIsStrict, type SandboxOptions } from "./sandbox.js";
import { assertStrictTuiScode } from "./cli-runtime/strict-tui-scode-floor.js";
import { sharedLoginGraceMs, withSharedClaudeLogin } from "./claude-shared-login.js";
import type { AgentId, AutonomyLevel, RunResult } from "./types.js";
import { UsageRefusalError, validateWorkingDirectory } from "./validation.js";
import { escapeArgvForPrint } from "./usage-protocol.js";
import { assertCompatibleScode, assertNoProjectScodePolicy, assertScodeSupportsAccounting, resolveKeepEnvSandboxOptions, resolveScodeExecutable, resolveScodeExecutableForEnv, warnIfSinkInsideWorkdir } from "./cli-runtime/scode.js";
import { scodeSupportsAllowRo, scodeSupportsAllowStaged, scodeSupportsNoCredentialSync, scodeSupportsNoLoginStore } from "./cli-runtime/scode.js";
import { reportSandboxLoginStore } from "./sandbox-login-notice.js";
import { withOperatorReadOnlyGrants } from "./sandbox-operator-grants.js";
import { spawnGuarded } from "./guarded-spawn.js";
import { guardChildKeychainHomes, precheckChildKeychainHomes } from "./darwin-keychain-home.js";
import { assertEarlyScodeFloor } from "./launch/scode-floor.js";
import { SCODE_FLOORS } from "./harness-contracts.js";

export {
  SCODE_MINIMUM_VERSION,
  getScodeCompatibilityIssue,
  getScodeCompatibilityStatus,
  parseVersion,
  isVersionAtLeast,
  resolveKeepEnvSandboxOptions,
  resolveScodeExecutable,
  resolveScodeExecutableForEnv,
  assertCompatibleScode,
  scodeLaunchFloor,
  assertScodeKeepEnvSupport,
  assertNoProjectScodePolicy,
} from "./cli-runtime/scode.js";
export type {
  ScodeCompatibilityStatus,
  ScodeKeepEnvSupport,
} from "./cli-runtime/scode.js";
export {
  parseAutonomyOption,
  parseEffortOption,
  parseToolsOption,
  parseTimeoutOption,
  parseBudgetUsdOption,
  parsePassthroughEnvOption,
  parseSandboxPolicyOverrides,
  resolveAutonomyForAdapter,
  resolveEffortForAdapter,
} from "./cli-runtime/options.js";
export type { SandboxCliOptions } from "./cli-runtime/options.js";

/** False only when no scode is on PATH: a scode that resolves but fails
 * the trust check (world-writable, foreign owner) throws its refusal
 * instead — the unconditional catch folded that refusal into false, the
 * callers printed "scode is not installed", and the operator was sent to
 * reinstall a binary that was present (review round 381). Every caller
 * sits in a catch that reports the refusal (exit 1, the launch's own
 * verdict for the same binary). */
export function isScodeAvailable(): boolean {
  return resolveScodeExecutable() !== null;
}

/** The exit code a failed launch rejects with: a usage refusal is EX_USAGE
 * (64), everything else 1 (review D10, security). One rule for the CLI's
 * error handler and the ledger's failure receipt, so the record's
 * exit_code is the code the process actually exits with (review ul8).
 * A launch whose cleanup also failed throws an AggregateError whose `cause`
 * is the launch's own error: the code is that error's. */
export function unexpectedErrorExitCode(error: unknown): 64 | 75 | 1 {
  const primary = error instanceof AggregateError && error.cause !== undefined ? error.cause : error;
  // 75: the version probe timed out twice (a slow machine, not a refusal).
  if (primary instanceof VersionProbeTimeoutError) return primary.exitCode;
  return primary instanceof UsageRefusalError ? 64 : 1;
}

export function handleUnexpectedError(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message.startsWith("Error:") ? message : `Error: ${message}`);
  process.exit(unexpectedErrorExitCode(error));
}

/**
 * Resolves an active redirect's value to the trusted executable the launch
 * will run, or null when it cannot: the value must be an absolute path (a
 * relative one resolves against whatever working directory resolves it --
 * the launcher's for the launch, codemux's own cwd for a realpath here --
 * and those can differ, so codemux cannot name the file it would validate)
 * and must pass the same trust check the PATH-resolved binary does, because
 * the probe runs it before scode exists. Null is never a throw; the
 * callers refuse on it (the gate with a usage refusal, the launch paths
 * by never seeing one -- the gate has already refused).
 */
function resolveRedirectedBinary(
  name: string,
  environment: Record<string, string>,
  workdir: string
): string | null {
  const value = environment[name] ?? "";
  if (!isAbsolute(value)) return null;
  try {
    return resolveTrustedExecutable(value, name, workdir);
  } catch {
    return null;
  }
}

/** The refusal the gate and the launch paths share for a redirect that
 * does not name one trusted absolute executable. */
function redirectRefusal(agent: AgentId, redirects: readonly string[]): UsageRefusalError {
  return new UsageRefusalError(
    `${redirects.join(", ")} is set but does not name one trusted absolute executable for ` +
      `${agent}: point it at an absolute path to an existing executable owned by you or ` +
      `root that is not group- or world-writable and outside the working directory, or ` +
      `unset it`
  );
}

/** The pre-spawn identity check for the executable an active redirect
 * selected (review round 331, item 5): every launch path pins it beside
 * the command's own positions -- the way the Playwright binary is pinned
 * -- so replacing the redirect target after its version probe but before
 * the spawn fails the re-stat. Null only when no redirect is active. An
 * active redirect that no longer resolves to one trusted executable --
 * replaced, removed, or made writable in the seconds between the gate
 * and this capture -- is REFUSED here, never treated as absent (review
 * round 337): a null for it would spawn with no pin and, on a direct
 * run, exec the new bytes outside any sandbox. */
export function launchRedirectCheck(
  agent: AgentId,
  environment: Record<string, string>,
  workdir: string
): ExecutableCheck | null {
  const redirects = activeRedirects(agent, environment);
  if (redirects.length === 0) return null;
  const resolved = redirects.length === 1 ? resolveRedirectedBinary(redirects[0]!, environment, workdir) : null;
  if (resolved === null) throw redirectRefusal(agent, redirects);
  return executableCheck(resolved);
}

/**
 * Refuses to launch a harness whose version Codemux has not audited.
 *
 * Runs for sandboxed and direct launches alike: the sandbox bounds what a
 * harness can reach, but it cannot restore an autonomy level whose meaning
 * changed upstream. A harness that is not installed is left to the existing
 * "not found" handling rather than reported as a version problem.
 * Returns the probed version, or null when it is unknown.
 */
export async function assertHarnessSupported(
  agent: AgentId,
  binaryName: string,
  cwd?: string,
  extraEnv?: Record<string, string>,
  autonomy?: AutonomyLevel,
  sandboxed = false,
  explicitPassthrough: readonly string[] = [],
  /** Replaces the per-agent below-min refusal point (session floors,
   * design §4.3); `run` and `tui` never set it. */
  minimumOverride?: string,
  /** Receives the executables the verdict covers (the PATH entry and the
   * binary probed), so a caller can tell later whether they changed. */
  checked?: string[],
  versionRequired = false
): Promise<string | null> {
  const workdir = validateWorkingDirectory(cwd) ?? process.cwd();
  const environment = extraEnv ?? process.env as Record<string, string>;
  // A sandboxed launch checks scode's floor before the harness is probed,
  // on every path that reaches this gate (run, tui, session): an scode
  // that would be refused must be refused before any harness process starts.
  if (sandboxed) await assertEarlyScodeFloor(agent, SCODE_FLOORS[agent], environment, workdir);
  const binary = Bun.which(binaryName, { PATH: environment.PATH ?? "" });
  if (!binary) return null;
  // The one place that decides what the version probe runs with, chosen because it is the only
  // scope where the launch environment is also visible. Every regression in this path came from
  // the decision being made somewhere the launch could not be compared against: the probe runs
  // before any sandbox exists, so it must carry nothing that redirects code loading and nothing
  // that selects an executable, even one the launch keeps. Carrying the selector in the probe
  // environment was tried and withdrawn (see EXECUTABLE_SELECTORS in environment.ts): honoring
  // OpenCode's OPENCODE_BIN_PATH there runs whatever the variable names, unvalidated, outside
  // the sandbox.
  //
  // A redirect is answered here instead of inside the probe environment. When exactly one is
  // active and its value resolves to a trusted executable, THAT binary is what the launch runs
  // (OpenCode's launcher execs it), so the verdict is read from it: a gate that measured the
  // PATH binary approved a below-floor redirect behind a supported launcher and blocked a
  // supported redirect behind an old one. resolveTrustedExecutable holds the redirect to the
  // PATH binary's own rule -- real file, not group/world-writable, owned by the user or root --
  // which is what makes probing it outside the sandbox acceptable. A redirect that cannot be
  // so resolved -- not absolute, missing, failing the trust check, or more than one active --
  // REFUSES the run instead of warning (review round 331, item 4): on a direct run the
  // launcher would exec exactly that value outside any sandbox, and the operator's untested
  // override never covered a trust refusal, so it does not downgrade this one.
  const redirects = activeRedirects(agent, environment);
  let gateBinary = resolveTrustedExecutable(binary, binaryName, workdir);
  if (redirects.length > 0) {
    const redirected =
      redirects.length === 1 ? resolveRedirectedBinary(redirects[0]!, environment, workdir) : null;
    if (redirected !== null) {
      gateBinary = redirected;
    } else {
      throw redirectRefusal(agent, redirects);
    }
  }
  // The redirect's own path too: a symlink retargeted during a slot wait
  // leaves both the PATH entry and the old target unchanged.
  checked?.push(binary, gateBinary, ...redirects.map((name) => environment[name]!));
  return assertSupportedHarnessVersion({
    agent,
    binary: gateBinary,
    // The entry identity that resolved `gateBinary`, preserved for
    // per-entry contracts: the cursor selector keys on it rather than on
    // the canonical path's basename, which a symlink can change (the
    // Homebrew `cursor` resolves inside the app bundle as `code`).
    binaryName,
    workdir,
    probeEnvironment: probeEnvironment(
      environment,
      explicitPassthrough,
      // The adapter's own names: whatever it injects for the launch also selects what runs.
      Object.keys(extraEnv ?? {})
    ),
    // Read from the operator's own environment, not the probe's: the probe drops it, and the
    // override is a decision the operator made rather than something the harness should see.
    override: process.env[ALLOW_UNTESTED_ENV] === "1",
    autonomy,
    sandboxed,
    minimumOverride, versionRequired,
  });
}

export async function runSandboxed(
  command: string[],
  cwd?: string,
  extraEnv?: Record<string, string>,
  interactive = false,
  autonomy?: AutonomyLevel,
  sandboxOptions?: SandboxOptions,
  envOmissions: readonly string[] = [],
  // --print-sandbox, the same contract runSandboxedWithStdin carries: print
  // this runner's own scode argv (one argument per line, escaped per
  // argument) and return 0 without spawning. Everything before this point
  // has already run — the probes, trust checks, and option resolution — so
  // the printed argv is the one a real launch would exec.
  printSandbox?: boolean,
  /** An executable the command embeds inside an argument (the Playwright
   * MCP binary inside --mcp-config JSON, review round 110): trust-checked
   * where the argument was built, invisible to the command re-check, and
   * revalidated here immediately before the spawn. Null when the command
   * embeds none. */
  nestedExecutable?: ExecutableCheck | null,
  /** The executable an active redirect selected (launchRedirectCheck,
   * review round 331, item 5): the tui's sandboxed launch pins it the way
   * runSandboxedWithStdin does. Null when no redirect is active. */
  redirectCheck?: ExecutableCheck | null
): Promise<number> {
  const workdir = validateWorkingDirectory(cwd) ?? process.cwd();
  assertNoProjectScodePolicy(workdir);
  const scode = resolveScodeExecutableForEnv(extraEnv, workdir);
  if (!scode) throw new Error("scode is not installed");
  // This launch's own scode identity, captured in the resolution's own
  // synchronous block (round 20, minor 7): the probes below await, and a
  // capture after them could read another launch's record for the same
  // path — a replaced scode only that launch probed — so the check is
  // carried to the spawn, not re-derived there.
  const carriedScodeCheck = executableCheck(scode);
  const scodeVersion = await assertCompatibleScode(scode, workdir, extraEnv);
  if (interactive && sandboxIsStrict(sandboxOptions)) assertStrictTuiScode(scodeVersion);
  if (sandboxOptions?.accountFile || sandboxOptions?.accountId) {
    await assertScodeSupportsAccounting(scode, workdir, extraEnv);
    if (sandboxOptions.accountFile) {
      warnIfSinkInsideWorkdir(sandboxOptions.accountFile, workdir);
    }
  }
  // The keep-env seam the run runner owns (runSandboxedWithStdin): this
  // path's callers (the tui launch) attach the exemption to the options
  // the same way launch.ts does — withKeepEnvExemption over the names the
  // adapter injected — and the shared resolver keeps, drops, or refuses it
  // exactly as the run and session spawn paths do.
  const effectiveSandboxOptions = await resolveKeepEnvSandboxOptions(
    scode,
    workdir,
    extraEnv,
    printSandbox ? previewProviderNet(sandboxOptions, scodeVersion) : await attachProviderNet(sandboxOptions, scodeVersion)
  );
  const resolvedCommand = resolveTrustedCommand(
    command,
    "sandbox command",
    workdir,
    (extraEnv ?? process.env).PATH ?? ""
  );
  const scodeCmd = buildScodeCommand(
    resolvedCommand,
    workdir,
    autonomy,
    withOperatorReadOnlyGrants(effectiveSandboxOptions),
    scode,
    extraEnv ?? process.env,
    scodeSupportsAllowRo(scodeVersion),
    scodeSupportsAllowStaged(scodeVersion), scodeSupportsNoLoginStore(scodeVersion),
    undefined, scodeSupportsNoCredentialSync(scodeVersion)
  );
  const env = buildSandboxEnv(extraEnv, effectiveSandboxOptions);
  reportSandboxLoginStore(scodeCmd, effectiveSandboxOptions, printSandbox, undefined, undefined, extraEnv ?? process.env);
  for (const name of envOmissions) delete env[name];
  if (printSandbox) {
    process.stdout.write(`${scodeCmd.map(escapeArgvForPrint).join("\n")}\n`);
    return 0;
  }
  // The harness command by its own argv, whatever the scode executable is named.
  guardChildKeychainHomes(resolvedCommand, extraEnv ?? process.env, workdir);

  // The resolved command's own trust-checked positions are required, so
  // a recording gap refuses the spawn instead of skipping the re-check
  // (edges 2: the env prefix's returned path once had no identity), and
  // each re-stat compares this launch's own resolution, never another
  // launch's recorded identity for the same path (round 13, edges 2).
  // scodeCmd[0] — this launch's own resolveScodeExecutableForEnv result —
  // is pinned by the check carried from that resolution (round 19, edges
  // 2; round 20, minor 7): without its check the re-stat falls back to
  // the process-wide identity list, where another launch's probe of a
  // replaced scode would let this one exec bytes it never probed. The
  // nested executable joins the same pin (review round 110).
  return withKimiPrivateState(command, env, workdir, async () => {
  // The keychain-home check runs before the executable re-check, so no file
  // work sits between that re-check and the spawn (the spawn repeats it at no cost).
  precheckChildKeychainHomes(scodeCmd, env, workdir);
  assertExecutablesUnchanged(scodeCmd, "sandbox command", [
    ...trustCheckedCommandPaths(resolvedCommand),
    scode,
  ], [...trustCheckedCommandChecks(resolvedCommand), ...(carriedScodeCheck === null ? [] : [carriedScodeCheck]),
    ...(nestedExecutable == null ? [] : [nestedExecutable]),
    ...(redirectCheck == null ? [] : [redirectCheck])]);
  // The interactive branch's spawn rides the guarded wait (review round
  // 223): the wait installs its signal handlers before running it, so a
  // SIGTERM or SIGHUP cannot land between the spawn and the handlers and
  // orphan the sandbox child. The non-interactive branch keeps its plain
  // wait and never installs handlers, as before.
  const spawnSandboxChild = (): ReturnType<typeof Bun.spawn> =>
    spawnGuarded(scodeCmd, {
      cwd: workdir,
      stdout: "inherit",
      stderr: "inherit",
      stdin: "inherit",
      env,
    });
  return interactive ? await guardedWait(spawnSandboxChild, undefined, sharedLoginGraceMs({ agentId: effectiveSandboxOptions?.agentId,
    sandboxed: true, sandboxOptions: effectiveSandboxOptions, env: extraEnv ?? process.env })) : await spawnSandboxChild().exited;
  });
}

export async function runSandboxedWithStdin(
  command: string[],
  stdinData: string | null,
  cwd?: string,
  extraEnv?: Record<string, string>,
  autonomy?: AutonomyLevel,
  sandboxOptions?: SandboxOptions,
  timeoutMs?: number,
  envOmissions: readonly string[] = [],
  stdoutSink?: StdoutSink,
  // The launch's receipt hook for a signal interrupt (runCapturedCommand's
  // onSignaled): the sandboxed run stops the same way, and the receipt
  // must be written before the runner's exit 143 (review ul6).
  onSignaled?: () => void | Promise<void>,
  // --print-sandbox: print the scode argv (this function's own scodeCmd,
  // one argument per line, executable included) and return a synthetic
  // zero exit without spawning anything. Everything before this point has
  // already run — the probes, validation, and option resolution — so the
  // printed argv is exactly the one a real launch would exec.
  printSandbox?: boolean,
  /** An executable the command embeds inside an argument (the Playwright
   * MCP binary inside --mcp-config JSON, review round 110): trust-checked
   * where the argument was built, invisible to the command re-check, and
   * revalidated here immediately before the spawn. Null when the command
   * embeds none. */
  nestedExecutable?: ExecutableCheck | null,
  /** The adapter's `stdinRepeats`: feed the block for the child's whole
   * lifetime instead of one write plus the half-close (review round 153;
   * src/process-stdin-repeat.ts). "file" is the adapter's `stdinFromFile`:
   * stdin is an unnamed regular file (src/process-stdin-file.ts). */
  stdinRepeats?: boolean | "file",
  /** The executable an active redirect selected (launchRedirectCheck,
   * review round 331, item 5): pinned beside the command's own positions
   * so a replacement between the version probe and the spawn fails the
   * pre-spawn re-stat. Null when no redirect is active. */
  redirectCheck?: ExecutableCheck | null,
  /** Carries this run's exact resolved command/pins to a read-only metadata follow-up. */
  onResolvedCommand?: (command: string[], checks: readonly ExecutableCheck[], options: SandboxOptions | undefined, scodeCommand: readonly string[]) => void,
  /** The adapter's `stdinNeedsPipe`: the child's stdin is a FIFO, not a
   * socket (src/process-stdin-fifo.ts). scode and bwrap pass descriptor 0
   * through unchanged. */
  stdinFifo?: boolean,
  /** The adapter's stderr stop rule (process-stderr-stop.ts). */
  stderrStop?: import("./process-stderr-stop.js").StderrStopRule
): Promise<RunResult> {
  const workdir = validateWorkingDirectory(cwd) ?? process.cwd();
  assertNoProjectScodePolicy(workdir);
  const scode = resolveScodeExecutableForEnv(extraEnv, workdir);
  if (!scode) throw new Error("scode is not installed");
  // This launch's own scode identity, captured in the resolution's own
  // synchronous block (round 20, minor 7): the probes below await, and a
  // capture after them could read another launch's record for the same
  // path, so the check is carried to the spawn, not re-derived there.
  const carriedScodeCheck = executableCheck(scode);
  const scodeVersion = await assertCompatibleScode(scode, workdir, extraEnv);
  if (sandboxOptions?.accountFile || sandboxOptions?.accountId) {
    await assertScodeSupportsAccounting(scode, workdir, extraEnv);
    if (sandboxOptions.accountFile) {
      warnIfSinkInsideWorkdir(sandboxOptions.accountFile, workdir);
    }
  }
  // The launch path names the variables that must survive --scrub-env
  // (launch.ts, withKeepEnvExemption); the shared resolver keeps, drops,
  // or refuses the exemption exactly as the session spawn path does
  // (resolveKeepEnvSandboxOptions).
  const effectiveSandboxOptions = await resolveKeepEnvSandboxOptions(
    scode,
    workdir,
    extraEnv,
    printSandbox ? previewProviderNet(sandboxOptions, scodeVersion) : await attachProviderNet(sandboxOptions, scodeVersion)
  );
  const resolvedCommand = resolveTrustedCommand(
    command,
    "sandbox command",
    workdir,
    (extraEnv ?? process.env).PATH ?? ""
  );
  const scodeCmd = buildScodeCommand(
    resolvedCommand,
    workdir,
    autonomy,
    withOperatorReadOnlyGrants(effectiveSandboxOptions),
    scode,
    extraEnv ?? process.env,
    scodeSupportsAllowRo(scodeVersion),
    scodeSupportsAllowStaged(scodeVersion), scodeSupportsNoLoginStore(scodeVersion),
    undefined, scodeSupportsNoCredentialSync(scodeVersion)
  );
  const env = buildSandboxEnv(extraEnv, effectiveSandboxOptions);
  reportSandboxLoginStore(scodeCmd, effectiveSandboxOptions, printSandbox, undefined, undefined, extraEnv ?? process.env);
  for (const name of envOmissions) delete env[name];
  if (printSandbox) {
    // One argument per line, control characters escaped per argument
    // (escapeArgvForPrint), so a multi-line prompt argument cannot read as
    // several arguments.
    process.stdout.write(`${scodeCmd.map(escapeArgvForPrint).join("\n")}\n`);
    return { stdout: "", stderr: "", exitCode: 0, success: true };
  }
  // The harness command by its own argv, whatever the scode executable is named.
  guardChildKeychainHomes(resolvedCommand, extraEnv ?? process.env, workdir);
  onResolvedCommand?.(resolvedCommand,
    [...trustCheckedCommandChecks(resolvedCommand), ...(carriedScodeCheck === null ? [] : [carriedScodeCheck])],
    effectiveSandboxOptions, scodeCmd);
  // The resolved command's own trust-checked positions are required, so
  // a recording gap refuses the spawn instead of skipping the re-check
  // (edges 2: the env prefix's returned path once had no identity), and
  // each re-stat compares this launch's own resolution, never another
  // launch's recorded identity for the same path (round 13, edges 2).
  // scodeCmd[0] is pinned by the check carried from that resolution
  // (round 19, edges 2; round 20, minor 7): the same rule the
  // inherited-stdio runner above applies. The nested executable joins
  // the same pin (review round 110), and so does the redirect target
  // (review round 331, item 5).
  assertExecutablesUnchanged(scodeCmd, "sandbox command", [
    ...trustCheckedCommandPaths(resolvedCommand),
    scode,
  ], [...trustCheckedCommandChecks(resolvedCommand), ...(carriedScodeCheck === null ? [] : [carriedScodeCheck]),
    ...(nestedExecutable == null ? [] : [nestedExecutable]),
    ...(redirectCheck == null ? [] : [redirectCheck])]);
  // A Claude launch with the login-store grant takes a shared-login slot
  // first; the wait counts against the timeout (src/claude-shared-login.ts).
  return withSharedClaudeLogin({ agentId: effectiveSandboxOptions?.agentId, sandboxed: true,
    sandboxOptions: effectiveSandboxOptions, env: extraEnv ?? process.env }, timeoutMs,
  ({ guardEnv, ...budget }) => withKimiPrivateState(command, env, workdir, (publishState) => runWithStderrStopRetry(scodeCmd, {
    cwd: workdir,
    // The refresh guard's proxy variables, when this launch shares the login.
    env: guardEnv === undefined ? env : { ...env, ...guardEnv },
    stdinInput: stdinData,
    stdinRepeats: stdinRepeats === true,
    stdinFile: stdinRepeats === "file",
    stdinFifo,
    ...budget,
    stdoutSink,
    stderrStop,
    onSignaled: async () => { try { publishState(); } finally { await onSignaled?.(); } },
    // The same pin the assert above applied: the runner's own pre-spawn
    // re-stat compares this launch's resolutions, never the process-wide
    // identity list another launch's probe may have widened (round 23,
    // edges 1).
    requiredPaths: [...trustCheckedCommandPaths(resolvedCommand), scode],
    checks: [...trustCheckedCommandChecks(resolvedCommand), ...(carriedScodeCheck === null ? [] : [carriedScodeCheck]),
      ...(nestedExecutable == null ? [] : [nestedExecutable]),
      ...(redirectCheck == null ? [] : [redirectCheck])],
  })));
}
