// scode resolution and compatibility: executable lookup, version and capability
// probes, keep-env sandbox option resolution, and the accounting-sink checks.
// src/cli-runtime.ts owns the run paths that call these.
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { limitEndedBeforeStart, startBound } from "../startup-timing.js";
import { LimitBeforeStartError } from "../version-probe-timeout.js";
import { helpAnswer, runOutputProbe, versionAnswer } from "../output-probe.js";
import { resolveTrustedExecutable } from "../executable-security.js";
import { statEntryPresent } from "../file-io.js";
import { UsageRefusalError } from "../validation.js";
import { buildSandboxEnv, type SandboxOptions } from "../sandbox.js";
import { compareVersions } from "../harness-compatibility.js";
import { askScodeOnce, readScodeSelf } from "./scode-self.js";
import { claudeTokenFilePresent, claudeTokenPath } from "../claude-token.js";

export const SCODE_MINIMUM_VERSION = "0.2.0";
export const SCODE_NO_CREDENTIAL_SYNC_MINIMUM_VERSION = "0.4.0";
export const SCODE_ALLOW_RO_MINIMUM_VERSION = "0.6.7";
export const SCODE_ALLOW_STAGED_MINIMUM_VERSION = "0.6.8";
export const SCODE_NO_LOGIN_STORE_MINIMUM_VERSION = "0.6.8";
/** macOS only. Without the login-store grant, scode 0.6.11 denies the
 * services a keychain dialog is requested through (com.apple.authd, the
 * security agents, com.apple.securityd.xpc); through 0.6.8 a keychain store
 * from the sandbox showed 'A keychain cannot be found to store ...'. 0.6.9
 * is refused too: it also denied com.apple.SecurityServer, and Codex could
 * not load the root certificates (every HTTPS request failed). */
export const SCODE_DARWIN_KEYCHAIN_SERVICES_MINIMUM_VERSION = "0.6.11";
/** macOS only, for a launch while a Claude token file exists. An older scode
 * denies the file by its path alone: an agent that may write to the home
 * directory could rename a directory above it and read the file. */
export const SCODE_DARWIN_TOKEN_FILE_MINIMUM_VERSION = "0.8.1";
export const SCODE_VERSION_TIMEOUT_MS = 30_000; // as a harness version probe: 5 s refused launches on a loaded machine

/** The one comparison every scode capability gate uses. Build metadata
 * (`+build.1`) does not order versions (semver §10), so it is dropped
 * before the comparison: each gate reads the same string the same way,
 * and no build of one release can pass one gate and fail another. */
function scodeAtLeast(version: string, minimum: string): boolean {
  return compareVersions(version.split("+")[0]!, minimum) >= 0;
}

/** scode before 0.4.0 synchronizes no credential and refuses `--no-credential-sync`. */
export function scodeSupportsNoCredentialSync(version: string): boolean {
  return scodeAtLeast(version, SCODE_NO_CREDENTIAL_SYNC_MINIMUM_VERSION);
}

export function scodeSupportsAllowRo(version: string): boolean {
  return scodeAtLeast(version, SCODE_ALLOW_RO_MINIMUM_VERSION);
}

export function scodeSupportsAllowStaged(version: string): boolean {
  return scodeAtLeast(version, SCODE_ALLOW_STAGED_MINIMUM_VERSION);
}

export function scodeSupportsNoLoginStore(version: string): boolean {
  return scodeAtLeast(version, SCODE_NO_LOGIN_STORE_MINIMUM_VERSION);
}

export function scodeDeniesKeychainServices(version: string): boolean {
  return scodeAtLeast(version, SCODE_DARWIN_KEYCHAIN_SERVICES_MINIMUM_VERSION);
}

/** The platform whose floor the gate enforces: this host's. A test in this
 * process may set it to exercise another platform's floors; no option,
 * environment variable, or file reaches it. */
export const scodeGatePlatform: { value: NodeJS.Platform } = { value: process.platform };

/** The floor a sandboxed launch enforces: the caller's floor, raised on
 * macOS to the release that denies the keychain services, and to the one
 * that keeps the Claude token file closed when there is one. Never lower
 * than the floor it was given. */
export function scodeLaunchFloor(minimum = SCODE_MINIMUM_VERSION, platform: NodeJS.Platform = scodeGatePlatform.value): string {
  const darwin = platform === "darwin" && claudeTokenFilePresent(claudeTokenPath(process.env))
    ? SCODE_DARWIN_TOKEN_FILE_MINIMUM_VERSION : SCODE_DARWIN_KEYCHAIN_SERVICES_MINIMUM_VERSION;
  return platform === "darwin" && compareVersions(minimum, darwin) < 0 ? darwin : minimum;
}

export interface ScodeCompatibilityStatus {
  available: boolean;
  issue: string | null;
}

export async function getScodeCompatibilityStatus(
  workdir = process.cwd()
): Promise<ScodeCompatibilityStatus> {
  const binary = Bun.which("scode", { PATH: process.env.PATH });
  if (!binary) return { available: false, issue: null };
  try {
    const scode = resolveTrustedExecutable(binary, "scode", workdir);
    await assertCompatibleScode(scode, workdir, process.env as Record<string, string>);
    return { available: true, issue: null };
  } catch (error) {
    return { available: true, issue: error instanceof Error ? error.message : String(error) };
  }
}

export async function getScodeCompatibilityIssue(
  workdir = process.cwd()
): Promise<string | null> {
  return (await getScodeCompatibilityStatus(workdir)).issue;
}

/** Resolves the scode binary through the PATH of the environment the
 * child will be spawned with — the same PATH the trusted-command
 * resolution reads (the supplied environment, or the default shell) — so the run
 * runner, the session spawn, and the session start preflight (round
 * al14) all decide on the ONE scode the launch will use. The ambient
 * PATH alone can disagree with the launch environment's (a custom
 * adapter environment view carries its own), and a probe that found one
 * scode while the spawn runs another answers for the wrong binary. */
export function resolveScodeExecutableForEnv(
  env: Record<string, string> | undefined,
  workdir?: string
): string | null {
  const binary = Bun.which("scode", { PATH: (env ?? process.env).PATH ?? "" });
  if (!binary) return null;
  return resolveTrustedExecutable(binary, "scode", workdir);
}

export function resolveScodeExecutable(workdir?: string): string | null {
  return resolveScodeExecutableForEnv(undefined, workdir);
}

export function parseVersion(value: string): readonly [number, number, number] | null {
  const match = value.match(/\b(\d+)\.(\d+)\.(\d+)\b/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** The version token a `--version` line carries, prerelease suffix included
 * (`0.6.0-rc1`), or null when the output holds none. The floor comparison
 * below orders a prerelease below its own release (the rule
 * src/harness-compatibility.ts states for harness versions), so the suffix
 * must reach the comparison instead of being stripped to the numeric core —
 * a `0.6.0-rc1` used to pass the agy floor `0.6.0` (review round 341,
 * item 3). Build metadata past a `+` is not captured: semver ignores it for
 * precedence, and the comparison below drops it the same way. */
const SCODE_VERSION_TOKEN = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)\b/;

/** The version token of a `scode --version` line, prerelease suffix
 * included, or null when the output carries none. The closing boundary
 * keeps a glued suffix (`1.2.3dev`) from reading as its numeric core
 * (review round 344); doctor reads the same token so its floors agree
 * with the launch gate's. */
export function extractScodeVersion(output: string): string | null {
  return SCODE_VERSION_TOKEN.exec(output)?.[1] ?? null;
}

export function isVersionAtLeast(
  actual: readonly [number, number, number],
  minimum: readonly [number, number, number]
): boolean {
  for (let index = 0; index < actual.length; index++) {
    const actualPart = actual[index]!;
    const minimumPart = minimum[index]!;
    if (actualPart !== minimumPart) return actualPart > minimumPart;
  }
  return true;
}

/** Appended to a refusal when the macOS floor, not the caller's, decided it. */
export const SCODE_DARWIN_FLOOR_REASON = " on macOS: versions through 0.6.8 leave the authorization services reachable from the sandbox, " +
  "where a harness that stores a keychain item shows a keychain dialog on the screen, 0.6.9 blocks the root certificates some harnesses load, and 0.6.10 declines the Keychain login of a private home";

/** Why the macOS floor `minimum` applies. */
export function scodeDarwinFloorReason(minimum: string): string {
  return minimum === SCODE_DARWIN_TOKEN_FILE_MINIMUM_VERSION
    ? " on macOS while a Claude token file exists: an older version lets a sandboxed agent read the file after renaming a directory above it"
    : SCODE_DARWIN_FLOOR_REASON;
}

/** A question to scode that the run's own time limit cut off is a timeout of
 * the run, not a fault of scode. */
function failOnEndedLimit(result: { timedOut?: boolean }): void {
  if (result.timedOut === true && limitEndedBeforeStart()) throw new LimitBeforeStartError();
}

/** Validate the version floor and return the version. A launch needs it: an
 * older scode leaves keychain services reachable or refuses the options
 * codemux passes. It is read from scode's own script (scode-self.ts). */
export async function assertCompatibleScode(
  scode: string,
  workdir: string,
  extraEnv?: Record<string, string>,
  callerMinimum = SCODE_MINIMUM_VERSION,
  platform: NodeJS.Platform = scodeGatePlatform.value, timeoutMs = startBound(SCODE_VERSION_TIMEOUT_MS)
): Promise<string> {
  const minimumVersion = scodeLaunchFloor(callerMinimum, platform);
  const self = readScodeSelf(scode);
  const env = buildSandboxEnv(extraEnv);
  const result = self !== null
    ? { stdout: `scode ${self.version}`, stderr: "", success: true, timedOut: false }
    : await askScodeOnce("--version", scode, workdir, env, () => runOutputProbe([scode, "--version"], {
        cwd: workdir,
        env,
        timeoutMs, scodeProbe: true,
      }, versionAnswer(SCODE_VERSION_TOKEN)), (answer) => answer.success);
  failOnEndedLimit(result);
  const output = `${result.stdout}\n${result.stderr}`.trim().replace("Error: agent timed out after", "`scode --version` did not answer within");
  if (!result.success) {
    throw new Error(`could not verify scode version (requires ${minimumVersion} or newer)${output ? `: ${output}` : ""}`);
  }
  // The floor comparison runs on the version string, never the numeric
  // triple alone: a prerelease of the minimum is below the minimum (the
  // rule src/harness-compatibility.ts states for harness versions), and a
  // token this cannot compare is refused rather than read as its numeric
  // core. The plain triple parse above stays for the report surfaces
  // (doctor), which print the numeric core of whatever they found.
  const actual = extractScodeVersion(output);
  let order: number | null = null;
  if (actual !== null) {
    try {
      order = compareVersions(actual, minimumVersion);
    } catch {
      order = null;
    }
  }
  if (actual === null || order === null) {
    throw new Error(`could not parse scode version '${output}' (requires ${minimumVersion} or newer)`);
  }
  if (order < 0) {
    throw new Error(`scode ${actual} is too old; ${minimumVersion} or newer is required` +
      (minimumVersion !== callerMinimum ? scodeDarwinFloorReason(minimumVersion) : ""));
  }
  return actual;
}

/** Whether scode's help text documents `token`, or null when scode could
 * not be asked. */
async function scodeDocuments(scode: string, workdir: string, extraEnv: Record<string, string> | undefined, token: string): Promise<boolean | null> {
  const self = readScodeSelf(scode);
  if (self !== null) return self.documents(token);
  const env = buildSandboxEnv(extraEnv);
  try {
    const result = await askScodeOnce(`--help ${token}`, scode, workdir, env, () => runOutputProbe([scode, "--help"], {
      cwd: workdir,
      env,
      timeoutMs: startBound(SCODE_VERSION_TIMEOUT_MS), scodeProbe: true,
    }, helpAnswer([token])), (answer) => answer.success);
    failOnEndedLimit(result);
    return result.success ? `${result.stdout}\n${result.stderr}`.includes(token) : null;
  } catch (error) {
    if (error instanceof LimitBeforeStartError) throw error;
    return null;
  }
}

// scode reports a version number for features it does not have (accounting
// is opt-in and ships independently), so capability is read from its help
// text: a scode with scratch accounting documents SCODE_ACCOUNT_FILE there.
// Asked only when accounting is requested.
export async function assertScodeSupportsAccounting(
  scode: string,
  workdir: string,
  extraEnv?: Record<string, string>
): Promise<void> {
  const documented = await scodeDocuments(scode, workdir, extraEnv, "SCODE_ACCOUNT_FILE");
  if (documented === null) {
    // A probe that cannot run proves nothing either way; launching would
    // mean guessing about the one capability this run asked for.
    throw new Error(
      `could not probe the installed scode (--help did not exit cleanly); refusing to guess whether it supports scratch accounting`
    );
  }
  if (!documented) {
    throw new Error("the installed scode has no scratch accounting; --sandbox-account and --sandbox-account-id need a scode whose --help documents SCODE_ACCOUNT_FILE");
  }
}

// scode 0.6.0 grew --scrub-env into pattern-based scrubbing and paired it
// with a --keep-env exemption for named variables; codemux's injected
// environment must ride that exemption or the scrub strips it. The same
// rule as accounting above: capability is read from the help text, never
// guessed from a version, and only when something asked to be kept.
// "unprobeable" proves nothing about the binary, so it is never reused.
export type ScodeKeepEnvSupport = "supported" | "unsupported" | "unprobeable";

async function probeScodeKeepEnvSupport(scode: string, workdir: string, extraEnv?: Record<string, string>): Promise<ScodeKeepEnvSupport> {
  const documented = await scodeDocuments(scode, workdir, extraEnv, "--keep-env");
  return documented === null ? "unprobeable" : documented ? "supported" : "unsupported";
}

/** The refusal message both keep-env gates share — the run runner's
 * (runSandboxedWithStdin) and the session's (spawnSessionChild and the
 * session CLI's start gate) — so a session whose credential rides the
 * exemption (an override's key, zai's gateway token) plus
 * --sandbox-scrub-env refuses with the run path's words verbatim. Both
 * arms name the release that carries the flag (0.6.0): the probe judges
 * the capability, the message names the upgrade (round al12). The cause
 * names the spelling that turns the scrub on — the explicit flag, the
 * untrusted trust preset that implies it, or both (round al21) — so the
 * remedy names a flag the operator actually passed; and when BOTH
 * spellings are active the remedy names both (round al23): each alone
 * keeps the scrub on, so dropping either one alone repeats the
 * refusal. */
function keepEnvRefusalMessage(
  support: Exclude<ScodeKeepEnvSupport, "supported">,
  cause: { scrubEnv: boolean; untrusted: boolean }
): string {
  const strip =
    cause.scrubEnv && cause.untrusted
      ? "--sandbox-scrub-env under --sandbox-trust untrusted"
      : cause.untrusted
        ? "--sandbox-trust untrusted (scode's untrusted preset scrubs the environment)"
        : "--sandbox-scrub-env";
  const drop =
    cause.scrubEnv && cause.untrusted
      ? "both --sandbox-scrub-env and --sandbox-trust untrusted"
      : cause.untrusted
        ? "--sandbox-trust untrusted"
        : "--sandbox-scrub-env";
  const remedy =
    `upgrade scode to 0.6.0 or newer, whose --help documents --keep-env, ` +
    `or drop ${drop} for this run`;
  return support === "unsupported"
    ? `the installed scode has no --keep-env, so ${strip} would strip the credentials codemux injected (a provider override's key, or zai's gateway token) from the child; ${remedy}`
    : `could not probe the installed scode (--help did not exit cleanly); refusing to guess whether it can exempt the credentials codemux injected from ${strip}; ${remedy}`;
}

/** Resolves the --keep-env exemption against the installed scode: kept on
 * a scode whose --help documents the flag, dropped on one without it (an
 * unknown flag is a scode error, so a non-required exemption is dropped
 * and the launch keeps exactly its pre-0.6.0 behavior), and REFUSED when
 * required — a provider override's key is the run's only credential, the
 * operator's own having been omitted on purpose. The one resolver behind
 * run, tui, and session spawns (spawnSessionChild). */
export async function resolveKeepEnvSandboxOptions(
  scode: string,
  workdir: string,
  extraEnv: Record<string, string> | undefined,
  sandboxOptions: SandboxOptions | undefined
): Promise<SandboxOptions | undefined> {
  if (
    sandboxOptions === undefined ||
    !sandboxOptions.keepEnv ||
    sandboxOptions.keepEnv.length === 0
  ) {
    return sandboxOptions;
  }
  const support = await probeScodeKeepEnvSupport(scode, workdir, extraEnv);
  if (support === "supported") {
    return sandboxOptions;
  }
  if (sandboxOptions.keepEnvRequired) {
    throw new Error(
      keepEnvRefusalMessage(support, {
        scrubEnv: sandboxOptions.scrubEnv === true,
        untrusted: sandboxOptions.trust === "untrusted",
      })
    );
  }
  return { ...sandboxOptions, keepEnv: undefined };
}

/** The session start gate: a session under a provider override plus
 * --sandbox-scrub-env needs the exemption for whatever names its turns
 * will carry, so it refuses to START on a scode that cannot give it —
 * with the run path's message verbatim — rather than ack a caller input
 * first and die at the first turn spawn with its only credential
 * scrubbed. The probe runs with the LAUNCH environment (`extraEnv`), the
 * same environment the session's children spawn with — never an empty
 * one: the installed scode refuses to run without HOME, so an empty-env
 * probe answered "unprobeable" and refused valid sessions before launch
 * (round al14's blocker). Unconditional by design — the caller has
 * already established the need — so anything but "supported" throws
 * (round al20: the pass-through sentence that sat here described the
 * resolver above, which takes the options; this gate takes none). The
 * cause is the session caller's to state: sessions refuse untrusted
 * trust at their own gate (harness state a session must write), so the
 * scrub a session gate names is always the explicit flag. */
export async function assertScodeKeepEnvSupport(
  scode: string,
  workdir: string,
  extraEnv: Record<string, string> | undefined,
  cause: { scrubEnv: boolean; untrusted: boolean }
): Promise<void> {
  const support = await probeScodeKeepEnvSupport(scode, workdir, extraEnv);
  if (support !== "supported") {
    throw new Error(keepEnvRefusalMessage(support, cause));
  }
}

// The sink is only ever confidentiality. A sink the sandbox can write is a
// sink the sandbox can forge, and crew's documented placement lives inside
// the project, so this warns instead of refusing -- the caller may have
// meant exactly that.
export function warnIfSinkInsideWorkdir(accountFile: string, workdir: string): void {
  // Only a complete ".." segment escapes; a name that merely begins with two
  // dots ("..acct.jsonl") is a real file inside the workdir, not traversal.
  const isInside = (dir: string, candidate: string): boolean => {
    const rel = relative(dir, candidate);
    return rel.length > 0 && !isAbsolute(rel) && !rel.split(sep).includes("..");
  };
  // A purely lexical comparison misses alias paths -- on macOS /var/folders is
  // a symlink to /private/var/folders, so a sink spelled inside the workdir
  // looks outside. The sink usually does not exist yet (scode creates it at
  // exit), and its parent directories may be missing too, so walk up to the
  // nearest existing ancestor, resolve it, and keep the unresolved tail;
  // fall back to the lexical form when nothing can be resolved.
  const resolveBestEffort = (path: string): string => {
    const tail: string[] = [];
    let current = path;
    for (;;) {
      try {
        return join(realpathSync(current), ...tail);
      } catch {
        const parent = dirname(current);
        if (parent === current) {
          return path;
        }
        tail.unshift(basename(current));
        current = parent;
      }
    }
  };
  // Either spelling counts: the lexical check catches a sink that sits in
  // the workdir but is itself a symlink pointing outside (the sandboxed
  // command can replace such a link with a regular file), and the resolved
  // check catches the alias case the lexical check cannot see.
  if (isInside(workdir, accountFile) ||
      isInside(resolveBestEffort(workdir), resolveBestEffort(accountFile))) {
    // This warns rather than refuses on purpose: scode re-validates the sink
    // when it writes, after the sandbox has exited and the command can no
    // longer swap it, so the residual risk is forged records -- which is
    // exactly what the warning discloses. The operator opted in explicitly;
    // codemux surfaces the trade-off instead of second-guessing it.
    console.warn(
      `Warning: the accounting sink ${accountFile} is inside the sandbox working directory ${workdir}; the sandboxed command can write it, so treat its records as confidentiality, not integrity -- prefer a sink outside that area`
    );
  }
}

export function assertNoProjectScodePolicy(workdir: string): void {
  const projectPolicy = join(workdir, ".scode.yaml");
  // An uninspectable path is the same refusal as a present one: a stat
  // error folded into "absent" would silently pass this security check
  // (review round 169).
  const present = statEntryPresent(projectPolicy, (code) => {
    throw new UsageRefusalError(
      `refusing sandbox execution because ${projectPolicy} could not be inspected (${code})`
    );
  });
  if (present) {
    // A usage refusal (exit 64), the contract every caller-triggered
    // pre-launch refusal follows — project-execution configuration
    // included (review round 17, contracts-2 2: this used to be a plain
    // Error, exit 1).
    throw new UsageRefusalError(
      `refusing sandbox execution because ${projectPolicy} can alter scode policy`
    );
  }
}

