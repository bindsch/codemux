import { runBeside } from "./beside.js";
import { isProgramVersion, storedVersion, storeVersion, versionStorePath } from "./harness-version-store.js";
import type { BesideAnswer } from "./launch/version-check.js";
import { statSync } from "node:fs";
import type { ProbeEnvironment } from "./environment.js";
import { completeLines, runOutputProbe, versionAnswer } from "./output-probe.js";
import { limitEndedBeforeStart, startBound } from "./startup-timing.js";
import { compareVersions, HarnessVersionError } from "./version-compare.js";
import { LimitBeforeStartError, VersionProbeTimeoutError } from "./version-probe-timeout.js";
import type { AgentId, AutonomyLevel } from "./types.js";

import {
  ALLOW_UNTESTED_ENV,
  HARNESS_CONTRACTS,
  type HarnessBreak,
  type HarnessContract,
} from "./harness-contracts.js";

export {
  ALLOW_UNTESTED_ENV,
  HARNESS_CONTRACTS,
  type HarnessBreak,
  type HarnessContract,
} from "./harness-contracts.js";

export { compareVersions, HarnessVersionError, parseVersionParts } from "./version-compare.js";
export { VERSION_PROBE_TIMEOUT_EXIT_CODE, VersionProbeTimeoutError } from "./version-probe-timeout.js";

export const extractHarnessVersion = (
  contract: HarnessContract,
  output: string
): string | null => contract.pattern.exec(output.trim())?.[1] ?? null;

export type HarnessVerdictKind = "supported" | "unaudited" | "refuse";

/** Which rule produced the verdict. Two refusals share `kind: "refuse"`
 * (the launch gate treats them the same) and mean different things: a
 * release below `min`, and a `breaks` entry scoped to some autonomy
 * levels. Report surfaces (doctor, the live gate) label them differently,
 * so they read this field, never the message text. */
export type HarnessVerdictReason =
  | "supported"
  | "unaudited"
  | "below-minimum"
  | "breakage";

export interface HarnessVerdict {
  kind: HarnessVerdictKind;
  reason: HarnessVerdictReason;
  version: string;
  message: string | null;
  /** Set when `reason === "breakage"`: the contract entry that fired, so
   * report surfaces can name the affected levels and the mitigation. */
  breakage?: HarnessBreak;
}

/** The one-line breakage label every reporting surface prints, so doctor
 * and the live gate agree without reusing the launch gate's message. */
export const describeHarnessBreakage = (breakage: HarnessBreak): string =>
  `known break at ${breakage.affects.join(" and ")} autonomy from ${breakage.from} ` +
  `(${breakage.mitigatedBySandbox ? "sandbox mitigates" : "no mitigation"}): ${breakage.note}`;

/**
 * Decides whether this version may run at the requested autonomy.
 *
 * `autonomy` and `sandboxed` matter because breaks are scoped: a change that
 * costs `low` its gate leaves `read-only` and `high` alone, and a sandboxed run
 * still has scode underneath it.
 */
export const evaluateHarnessVersion = (
  agent: AgentId,
  contract: HarnessContract,
  version: string,
  autonomy?: AutonomyLevel,
  sandboxed = false,
  minimumOverride?: string
): HarnessVerdict => {
  // Sessions carry floors above the run contracts (design §4.3), and a
  // floor is itself an audited build — 2.1.280 is the
  // `--permission-prompt-tool stdio` build the session wire was recorded
  // on, 0.159.3 the app-server method table, 1.2.14 agy's audited
  // release — so the override raises BOTH the below-min refusal point
  // and the audited ceiling (review live10: a session at exactly its
  // floor warned "unaudited" on every launch). It can never lower
  // either: an override below the contract's own min is ignored.
  const minimum =
    minimumOverride !== undefined && compareVersions(minimumOverride, contract.min) > 0
      ? minimumOverride
      : contract.min;
  if (compareVersions(version, minimum) < 0) {
    return {
      kind: "refuse",
      reason: "below-minimum",
      version,
      message:
        `${agent} ${version} is older than the ${minimum} this Codemux enforces. ` +
        `Update ${agent}, or install a Codemux release that supports ${version}.`,
    };
  }

  for (const breakage of contract.breaks ?? []) {
    if (compareVersions(version, breakage.from) < 0) continue;
    if (autonomy && !breakage.affects.includes(autonomy)) continue;
    if (breakage.mitigatedBySandbox && sandboxed) continue;
    const levels = breakage.affects.join(" and ");
    return {
      kind: "refuse",
      reason: "breakage",
      breakage,
      version,
      message:
        `${agent} ${version} cannot enforce ${levels} autonomy: ${breakage.note}. ` +
        (breakage.mitigatedBySandbox
          ? `Re-run with --sandbox so scode supplies the boundary, or use a different autonomy level.`
          : `Use a different autonomy level, or pin ${agent} below ${breakage.from}.`),
    };
  }

  // The audited ceiling rises with the floor for the same reason: the
  // floor build is the one the session wire was audited against, so a
  // version between the run contract's maxAudited and the floor is
  // inside the session's audited band, not above it.
  const auditedCeiling =
    compareVersions(minimum, contract.maxAudited) > 0 ? minimum : contract.maxAudited;
  if (compareVersions(version, auditedCeiling) > 0) {
    return {
      kind: "unaudited",
      reason: "unaudited",
      version,
      message:
        `${agent} ${version} is newer than the ${auditedCeiling} this Codemux audited. ` +
        `No breaking change is known for it, so this run continues. If autonomy stops behaving ` +
        `as documented, that is the first thing to suspect.`,
    };
  }

  return { kind: "supported", reason: "supported", version, message: null };
};

/**
 * Identity of the binary we measured, so we can tell whether it was replaced.
 *
 * Reading a version means running the binary, which is a separate exec from the
 * launch that follows: an auto-updater can swap the file in between, and we
 * observed exactly that (identical commands reporting 1.18.11 and 1.18.18
 * minutes apart). Comparing inode, size, and mtime closes the case we have
 * actually seen. It does not make the check atomic, which is fine: scode is the
 * boundary, so a stale reading costs an inaccurate warning, not enforcement.
 */
export interface BinaryIdentity {
  inode: number;
  size: number;
  modifiedMs: number;
}

export const readBinaryIdentity = (binary: string): BinaryIdentity | null => {
  try {
    const stats = statSync(binary);
    return { inode: stats.ino, size: stats.size, modifiedMs: stats.mtimeMs };
  } catch {
    return null;
  }
};

export const binaryChanged = (
  before: BinaryIdentity | null,
  after: BinaryIdentity | null
): boolean => {
  if (!before || !after) return false;
  return (
    before.inode !== after.inode ||
    before.size !== after.size ||
    before.modifiedMs !== after.modifiedMs
  );
};

/** Run the harness's version command and return what it reports, or null.
 *
 * `environment` is used as given. Deciding what belongs in it is the caller's job and is done in
 * one place, `cli-runtime.assertHarnessSupported`, where the launch environment is also in scope.
 * That separation is deliberate: every regression this function has had came from it trying to
 * decide the environment itself while the launch decided differently -- a dropped
 * `OPENCODE_BIN_PATH` made the gate read one executable while the launch ran another, and a
 * case-insensitive allowlist let `https_proxy` reach the probe but not the launch.
 */
export const DEFAULT_VERSION_PROBE_TIMEOUT_MS = 30_000;

/** The longest the version check of one launch takes before the agent
 * starts. A caller that bounds a whole `codemux check` or `session` process
 * adds this. 0 for a harness without a contract, which is not probed. */
export const versionGateAllowanceMs = (agent: AgentId): number => {
  const contract = HARNESS_CONTRACTS[agent];
  return contract ? contract.versionTimeoutMs ?? DEFAULT_VERSION_PROBE_TIMEOUT_MS : 0;
};

export interface VersionProbeResult {
  version: string | null;
  /** True when the probe's own timeout fired, so `version` is null because
   * the binary never answered, not because its output was unparseable. */
  timedOut: boolean;
}

export interface BoundedVersionProbeResult extends VersionProbeResult {
  /** The bound this probe ran under, in milliseconds. */
  boundMs: number;
}

export interface VersionProbeOptions {
  /** A bound the caller chose; used as given. Without it the contract's or
   * the default bound applies. */
  timeoutMs?: number;
  /** Replaces the process spawn; tests only. */
  run?: typeof runOutputProbe;
}

/** The part of a contract the version probe reads. */
export type VersionProbeSpec = Pick<HarnessContract, "versionArgs" | "pattern" | "versionTimeoutMs" | "versionArgsFor">;

/** The probe with the bound it ran under: what the launch gate reads. Every
 * call starts the binary. */
export const probeHarnessVersionBounded = async (
  binary: string,
  contract: VersionProbeSpec,
  workdir: string,
  environment: ProbeEnvironment,
  entryName: string,
  options?: VersionProbeOptions
): Promise<BoundedVersionProbeResult> => {
  const boundMs = startBound(Math.ceil(options?.timeoutMs ?? contract.versionTimeoutMs ?? DEFAULT_VERSION_PROBE_TIMEOUT_MS));
  const read = async (args: readonly string[], pattern: RegExp): Promise<BoundedVersionProbeResult> => {
    const result = await (options?.run ?? runOutputProbe)([binary, ...args], {
      cwd: workdir,
      env: environment,
      timeoutMs: boundMs,
    }, versionAnswer(pattern));
    if (result.timedOut) return { version: null, timedOut: true, boundMs };
    if (result.exitCode !== 0) return { version: null, timedOut: false, boundMs };
    pattern.lastIndex = 0;
    const version = pattern.exec(`${result.stdout}\n${result.stderr}`.trim())?.[1] ?? null;
    return { version, timedOut: false, boundMs };
  };

  // One flag, no fallback: a release whose version this cannot read warns
  // and runs rather than being probed a second way. A fallback to a flag
  // that launches the harness was tried and withdrawn (see the copilot
  // entry in HARNESS_CONTRACTS); the test suite fails if one returns.
  // `versionArgsFor` is not a fallback either: it selects which entry
  // point's args to run, keyed on the entry name rather than the resolved
  // path's basename (see the cursor contract), never a second probe of the
  // same entry.
  return read(
    contract.versionArgsFor?.(entryName) ?? contract.versionArgs,
    contract.pattern
  );
};

/** The same probe reduced to the version and whether it timed out. */
export const probeHarnessVersionDetailed = async (
  binary: string,
  contract: VersionProbeSpec,
  workdir: string,
  environment: ProbeEnvironment,
  entryName: string,
  options?: VersionProbeOptions
): Promise<VersionProbeResult> => {
  const { version, timedOut } =
    await probeHarnessVersionBounded(binary, contract, workdir, environment, entryName, options);
  return { version, timedOut };
};

/** The same read at the launch timeout, reduced to the version (a timeout
 * and an unparseable answer are both null there). */
export const probeHarnessVersion = async (
  binary: string,
  contract: VersionProbeSpec,
  workdir: string,
  environment: ProbeEnvironment,
  entryName: string
): Promise<string | null> =>
  (await probeHarnessVersionDetailed(binary, contract, workdir, environment, entryName))
    .version;

/** What a launch learned about the version of the binary it is about to run. */
export interface LaunchVersionReading {
  /** Null when it is unknown: the binary printed none, or was replaced meanwhile. */
  version: string | null;
  /** Set when the probe timed out. */
  timeout: VersionProbeTimeoutError | null;
}

/** The version read of every launch: the gate below, and an experiment that
 * pins a harness without a run contract (launch/experiment-version.ts). A
 * probe that did not finish says nothing about the release. A binary that was replaced while it
 * was probed has no known version. */
export const readLaunchVersion = async (request: {
  agent: AgentId; binary: string; binaryName: string; workdir: string;
  contract: VersionProbeSpec; probeEnvironment: ProbeEnvironment; probe?: Pick<VersionProbeOptions, "run">;
}): Promise<LaunchVersionReading> => {
  const { agent, binary } = request;
  const identityBefore = readBinaryIdentity(binary);
  const reading = await probeHarnessVersionBounded(
    binary, request.contract, request.workdir, request.probeEnvironment, request.binaryName, request.probe);
  if (reading.timedOut) {
    return { version: null, timeout: limitEndedBeforeStart() ? new LimitBeforeStartError() : new VersionProbeTimeoutError(agent, binary, reading.boundMs) };
  }
  if (binaryChanged(identityBefore, readBinaryIdentity(binary))) {
    console.warn(
      `Warning: the ${agent} binary changed while Codemux was reading its version, ` +
        `so ${reading.version ?? "the reported version"} may not be what runs. scode still ` +
        `supplies the boundary for autonomy below high.`
    );
    return { version: null, timeout: null };
  }
  return { version: reading.version, timeout: null };
};

/** Everything the version gate needs, named rather than positional.
 *
 * Named, because swapping the booleans `sandboxed` and `override` inverts the gate.
 */
export interface VersionGateRequest {
  agent: AgentId;
  /** The resolved executable that is about to run. */
  binary: string;
  /**
   * The entry-point name that resolved `binary` (the adapter's
   * `binaryName`). Per-entry contracts select their version arguments by
   * this identity, because the resolved path's basename can differ from
   * it: the standard Homebrew `cursor` symlink resolves into the
   * Cursor.app bundle as `code`.
   */
  binaryName: string;
  workdir: string;
  /** Exactly what the probe should run with; only `probeEnvironment` can produce one. */
  probeEnvironment: ProbeEnvironment;
  /** Whether the operator set CODEMUX_ALLOW_UNTESTED_HARNESS, read from their own environment. */
  override: boolean;
  autonomy?: AutonomyLevel;
  sandboxed?: boolean;
  /** Replaces the contract's below-min refusal point. The session path
   * (design §4.3) enforces floors above the run contracts; `run` never
   * sets this. */
  minimumOverride?: string;
  /** The launch refuses an unknown version by a rule of its own, after the
   * gate (launch/version-required.ts). A timeout then fails here with its
   * own error, whatever `override` says: the later refusal would call the
   * harness unverified when the machine was only slow. */
  versionRequired?: boolean;
  /** Replaces the probe's spawn and the version store; tests only. */
  probe?: Pick<VersionProbeOptions, "run">;
  /** Takes a check that needs no answer before the agent starts. Without it
   * every check is awaited. */
  beside?: (answer: Promise<BesideAnswer>) => void;
  /** A preview: the version that is read is not stored. */
  printOnly?: boolean;
}

/** Whether the answer decides if this launch is safe or can work at all, so
 * that the agent must not start before it. The minimum version alone does
 * not when scode holds the boundary, or at `--auto high`, which restricts
 * nothing: a run on an older release ends as soon as the check beside it says
 * so. Without scode the harness's own rules hold the level. */
const mustKnowVersion = (contract: HarnessContract, request: VersionGateRequest): boolean =>
  contract.unknownVersion === "refuse" || request.minimumOverride !== undefined ||
  request.versionRequired === true || (request.sandboxed !== true && request.autonomy !== "high") ||
  (contract.breaks ?? []).some((breakage) =>
    (request.autonomy === undefined || breakage.affects.includes(request.autonomy)) &&
    !(breakage.mitigatedBySandbox && request.sandboxed === true));

/**
 * Refuses a version below the minimum and a known-broken one.
 *
 * CODEMUX_ALLOW_UNTESTED_HARNESS=1 downgrades a refusal to a warning. It exists
 * for the case where the operator has checked upstream themselves and accepts
 * that an autonomy level may no longer mean what Codemux documents.
 * Returns the probed version, or null when it is unknown.
 */
export const assertSupportedHarnessVersion = async (
  request: VersionGateRequest
): Promise<string | null> => {
  const { agent, binary, binaryName, workdir, override, autonomy, sandboxed = false, minimumOverride } = request;
  const contract = HARNESS_CONTRACTS[agent];
  if (!contract) return null;

  const args = contract.versionArgsFor?.(binaryName) ?? contract.versionArgs;
  const path = request.probe !== undefined ? null
    : versionStorePath({ binary, binaryName, args, workdir, environment: request.probeEnvironment });
  const stored = storedVersion(path);
  if (stored !== null) {
    // A stored answer may start the agent, never refuse it: the program behind a wrapper can have been upgraded since.
    if (evaluateHarnessVersion(agent, contract, stored.version, autonomy, sandboxed, minimumOverride).kind === "refuse") request.beside = undefined;
    else if (stored.fresh && (isProgramVersion(path) || (request.beside !== undefined && !mustKnowVersion(contract, request)))) return stored.version;
  }
  if (request.beside !== undefined && !mustKnowVersion(contract, request)) {
    request.beside(checkBeside(request, contract, args, path));
    return stored?.version ?? null;
  }
  const { version, timeout } = await readLaunchVersion({
    agent, binary, binaryName, workdir, contract, probeEnvironment: request.probeEnvironment, probe: request.probe,
  });
  if (version !== null && request.printOnly !== true) storeVersion(path, version);
  if (timeout !== null) {
    if (timeout instanceof LimitBeforeStartError) throw timeout;
    // Where an unreadable version is refused, a timeout has its own exit code; elsewhere it warns too.
    const refused = contract.unknownVersion === "refuse" || minimumOverride !== undefined;
    if ((refused && !override) || request.versionRequired === true) throw timeout;
    console.warn(
      `Warning: ${timeout.summary} Codemux cannot confirm its autonomy ` +
        `contract${refused ? ` (${ALLOW_UNTESTED_ENV}=1)` : ""}. Autonomy may not behave as documented.`
    );
    return null;
  }

  if (version === null) {
    if (contract.unknownVersion === "refuse") {
      // The contract pins null to mean below-floor rather than unknown:
      // every release it supports can answer the probe it names, so a null
      // reading is a release below `min` (or a probe that cannot vouch for
      // itself), and the tier table's below-min rule -- refuse -- applies.
      // The override covers it, like every refusal.
      const refusal =
        `could not determine the ${agent} version, so Codemux cannot confirm its ` +
        `autonomy contract: this harness is gated so that every release at or above ` +
        `${contract.min} answers the version probe, which makes an unreadable version ` +
        `a release below that floor or a probe that cannot vouch for itself -- refused ` +
        `either way`;
      if (override) {
        console.warn(`Warning: ${refusal} (${ALLOW_UNTESTED_ENV}=1).`);
        return null;
      }
      throw new HarnessVersionError(`${refusal}. Set ${ALLOW_UNTESTED_ENV}=1 to run anyway.`);
    }
    if (minimumOverride !== undefined) {
      // Review live9: the session path (the only caller that sets
      // `minimumOverride`) cannot read an unreadable version the way
      // `run` tolerates. `run` exits with the harness, so an
      // unconfirmed contract is a bounded bet; a session holds a
      // resumable, interactive process open behind a floor the design
      // (§4.3) treats as the pre-hardening boundary — a wrapper that
      // hides its version could be anything. Refused, like every
      // below-floor session, with the operator's override.
      const refusal =
        `could not determine the ${agent} version, so Codemux cannot confirm ` +
        `the session floor ${minimumOverride}: this harness may be a release ` +
        `below the floor or a wrapper the version probe cannot read`;
      if (override) {
        console.warn(`Warning: ${refusal} (${ALLOW_UNTESTED_ENV}=1).`);
        return null;
      }
      throw new HarnessVersionError(`${refusal}. Set ${ALLOW_UNTESTED_ENV}=1 to run anyway.`);
    }
    // Warn rather than refuse. Codemux refuses only what it has determined to
    // be broken, and an unreadable version is not that: wrapper scripts, shims,
    // and vendored builds legitimately fail to report one, and bricking them
    // would make Codemux unusable. The autonomy contract is unconfirmed here,
    // so say so and continue.
    console.warn(
      `Warning: could not determine the ${agent} version, so Codemux cannot confirm ` +
        `its autonomy contract. Autonomy may not behave as documented.`
    );
    return null;
  }

  return judgeVersion(request, contract, version);
};

/** The verdict on a version that was read: returned, warned about under the
 * override, or refused. */
const judgeVersion = (request: VersionGateRequest, contract: HarnessContract, version: string): string => {
  const verdict = evaluateHarnessVersion(
    request.agent, contract, version, request.autonomy, request.sandboxed ?? false, request.minimumOverride);
  // A release newer than the audited one needs no action from the user at a
  // launch: no breaking change is known. `codemux doctor` reports it.
  if (verdict.kind !== "refuse") return version;
  if (request.override) {
    console.warn(`Warning: ${verdict.message} (${ALLOW_UNTESTED_ENV}=1)`);
    return version;
  }
  throw new HarnessVersionError(`${verdict.message} Set ${ALLOW_UNTESTED_ENV}=1 to run anyway.`);
};

/** The check beside the agent. An answer that does not come in time, or
 * names no version, changes nothing; the next launch asks again. */
const checkBeside = async (request: VersionGateRequest, contract: HarnessContract, args: readonly string[], path: string | null): Promise<BesideAnswer> => {
  // Both streams share one file, so a line on stderr can come first.
  const read = (output: string): string | null =>
    [output, ...output.split("\n")].flatMap((text) => text.trim().match(contract.pattern)?.[1] ?? [])[0] ?? null;
  const answer = await runBeside([request.binary, ...args], {
    cwd: request.workdir, env: request.probeEnvironment,
    timeoutMs: contract.versionTimeoutMs ?? DEFAULT_VERSION_PROBE_TIMEOUT_MS, stderr: true,
    answered: (output) => read(completeLines(output)) !== null,
  });
  const version = answer?.code === 0 ? read(answer.output) : null;
  if (version === null) return { version, refusal: null };
  storeVersion(path, version);
  try { return { version: judgeVersion(request, contract, version), refusal: null }; }
  catch (error) { return { version, refusal: `Error: ${error instanceof Error ? error.message : String(error)}` }; }
};
