import { binaryChanged, readBinaryIdentity } from "./binary-identity.js";
import type { ProbeEnvironment } from "./environment.js";
import { runOutputProbe, versionAnswer } from "./output-probe.js";
import { internalBoundMs, internalBoundsMs, type BoundsReader } from "./throttle.js";
import { compareVersions, HarnessVersionError } from "./version-compare.js";
import { VersionProbeTimeoutError } from "./version-probe-timeout.js";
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

export { binaryChanged, readBinaryIdentity } from "./binary-identity.js";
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

/** What the launch gate multiplies the bound by for its one retry after a
 * probe that did not finish. */
export const VERSION_PROBE_RETRY_FACTOR = 3;

/** The longest the launch gate's version probes of one launch take: the
 * bound, then the retry under `VERSION_PROBE_RETRY_FACTOR` times the bound.
 * A launch's `--timeout` starts after them, so a caller that bounds a whole
 * `codemux` process adds this. 0 for a harness without a contract, which
 * is not probed. */
export const versionGateAllowanceMs = (agent: AgentId, bounds: BoundsReader = internalBoundsMs): number =>
  versionGateAllowanceWith(agent, bounds).versionGateMs;

/** `versionGateAllowanceMs` together with other bounds, all scaled by the
 * one `bounds` call made here, so by one reading of the throttle factor.
 * For a caller that adds the allowance to bounds of its own (the live
 * gate's row bound). `others` come back scaled, in the order given. */
export const versionGateAllowanceWith = <T extends readonly number[]>(
  agent: AgentId, bounds: BoundsReader, ...others: T
): { versionGateMs: number; others: { [K in keyof T]: number } } => {
  const contract = HARNESS_CONTRACTS[agent];
  const [boundMs, ...rest] = bounds(contract ? contract.versionTimeoutMs ?? DEFAULT_VERSION_PROBE_TIMEOUT_MS : 0, ...others);
  return { versionGateMs: contract ? boundMs * (1 + VERSION_PROBE_RETRY_FACTOR) : 0, others: rest as never };
};

/** The second wait of a version probe outside the launch gate
 * (`probeHarnessVersion`, and a caller that passes `retryTimeoutMs`). A
 * probe killed by its timeout runs once more with this bound, as
 * `scode --version` does (cli-runtime/scode-version-probe.ts). Only a
 * timeout is retried; a harness that exits with an error or prints no
 * version is not. The launch gate does not use it: its one retry runs under
 * `VERSION_PROBE_RETRY_FACTOR` times the first bound, so that the time a
 * launch spends on probes is known (`versionGateAllowanceMs`). */
export const VERSION_PROBE_RETRY_TIMEOUT_MS = 90_000;

export interface VersionProbeResult {
  version: string | null;
  /** True when the probe's own timeout fired, so `version` is null because
   * the binary never answered, not because its output was unparseable. */
  timedOut: boolean;
}

/** The part of a contract the version probe reads. */
export type VersionProbeSpec = Pick<HarnessContract, "versionArgs" | "pattern" | "versionTimeoutMs" | "versionArgsFor">;

export interface BoundedVersionProbeResult extends VersionProbeResult {
  /** The bound this probe ran under, in milliseconds. */
  boundMs: number;
}

export interface VersionProbeOptions {
  /** A bound the caller chose; used as given. Without it the contract's or
   * the default bound applies, scaled for a throttled process. */
  timeoutMs?: number;
  /** A second try under this bound when the first was killed by its
   * timeout. Used as given. Without it the probe is one try. */
  retryTimeoutMs?: number;
  /** Replaces the process spawn; tests only. */
  run?: typeof runOutputProbe;
}

/** The probe with the bound it ran under: what the launch gate reads. Every
 * call starts the binary; no reading is kept between launches. */
export const probeHarnessVersionBounded = async (
  binary: string,
  contract: VersionProbeSpec,
  // Not the probe's directory: it runs outside the sandbox, in PROBE_CWD (output-probe.ts).
  _workdir: string,
  environment: ProbeEnvironment,
  entryName: string,
  options?: VersionProbeOptions
): Promise<BoundedVersionProbeResult> => {
  const firstMs = Math.ceil(
    options?.timeoutMs ?? internalBoundMs(contract.versionTimeoutMs ?? DEFAULT_VERSION_PROBE_TIMEOUT_MS)
  );
  const waits = options?.retryTimeoutMs === undefined ? [firstMs] : [firstMs, options.retryTimeoutMs];
  const read = async (args: readonly string[], pattern: RegExp): Promise<BoundedVersionProbeResult> => {
    let result!: Awaited<ReturnType<typeof runOutputProbe>>;
    let boundMs = firstMs;
    for (const timeoutMs of waits) {
      boundMs = timeoutMs;
      const probeOptions = { env: environment, timeoutMs }, answer = versionAnswer(pattern);
      result = await (options?.run === undefined
        ? runOutputProbe([binary, ...args], probeOptions, answer)
        : options.run([binary, ...args], probeOptions, answer));
      if (result.timedOut !== true) break;
    }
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

/** The same read at the launch timeout, with a second try after a timeout
 * (VERSION_PROBE_RETRY_TIMEOUT_MS), reduced to the version. Null when the
 * binary answered without one. Two timeouts say nothing about the release:
 * they throw the VersionProbeTimeoutError of the launch gate, so a caller
 * cannot take them for an unreadable version. Both waits come from one
 * reading of the throttle factor. */
export const probeHarnessVersion = async (
  binary: string,
  contract: VersionProbeSpec,
  workdir: string,
  environment: ProbeEnvironment,
  entryName: string,
  options?: Pick<VersionProbeOptions, "run">,
  bounds: BoundsReader = internalBoundsMs
): Promise<string | null> => {
  const [timeoutMs, retryTimeoutMs] = bounds(contract.versionTimeoutMs ?? DEFAULT_VERSION_PROBE_TIMEOUT_MS, VERSION_PROBE_RETRY_TIMEOUT_MS);
  const reading = await probeHarnessVersionDetailed(binary, contract, workdir, environment, entryName,
    { ...options, timeoutMs, retryTimeoutMs });
  if (reading.timedOut) throw new VersionProbeTimeoutError(entryName, binary, timeoutMs, retryTimeoutMs);
  return reading.version;
};

/** What a launch learned about the version of the binary it is about to run. */
export interface LaunchVersionReading {
  /** Null when it is unknown: the binary printed none, or was replaced meanwhile. */
  version: string | null;
  /** Set when the probe and its retry both timed out. */
  timeout: VersionProbeTimeoutError | null;
}

/** The version read of every launch: the gate below, and an experiment that
 * pins a harness without a run contract (launch/experiment-version.ts). A
 * probe that did not finish says nothing about the release, so it gets one
 * more attempt under a longer bound. A binary that was replaced while it
 * was probed has no known version. */
export const readLaunchVersion = async (request: {
  agent: AgentId; binary: string; binaryName: string; workdir: string;
  contract: VersionProbeSpec; probeEnvironment: ProbeEnvironment; probe?: Pick<VersionProbeOptions, "run">;
}): Promise<LaunchVersionReading> => {
  const { agent, binary } = request;
  const identityBefore = readBinaryIdentity(binary);
  const probe = (timeoutMs?: number) =>
    probeHarnessVersionBounded(binary, request.contract, request.workdir, request.probeEnvironment, request.binaryName, {
      ...request.probe,
      timeoutMs,
    });
  let reading = await probe();
  // The retry's bound comes from the first one and not from another reading
  // of the throttle factor: a caller that bounds this whole process took
  // both from one reading (versionGateAllowanceMs).
  const firstBoundMs = reading.boundMs;
  if (reading.timedOut) reading = await probe(firstBoundMs * VERSION_PROBE_RETRY_FACTOR);
  if (reading.timedOut) {
    return { version: null, timeout: new VersionProbeTimeoutError(agent, binary, firstBoundMs, reading.boundMs) };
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
 * It was six positional parameters ending in a boolean and two arrays, which is an ordering
 * hazard for no benefit: `sandboxed` and `override` are both booleans and swapping them silently
 * inverts the gate.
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
  /** Replaces the probe's process spawn; tests only. */
  probe?: Pick<VersionProbeOptions, "run">;
}

/**
 * Warns for unaudited versions and refuses known-broken ones.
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

  const { version, timeout } = await readLaunchVersion({
    agent, binary, binaryName, workdir, contract, probeEnvironment: request.probeEnvironment, probe: request.probe,
  });
  if (timeout !== null) {
    // Where an unreadable version is refused, a timeout fails with its own
    // exit code; where it only warns (a plain run), so does a timeout.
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

  const verdict = evaluateHarnessVersion(agent, contract, version, autonomy, sandboxed, minimumOverride);
  if (verdict.kind === "supported") return version;
  if (verdict.kind === "unaudited") {
    console.warn(`Warning: ${verdict.message}`);
    return version;
  }
  if (override) {
    console.warn(`Warning: ${verdict.message} (${ALLOW_UNTESTED_ENV}=1)`);
    return version;
  }
  throw new HarnessVersionError(`${verdict.message} Set ${ALLOW_UNTESTED_ENV}=1 to run anyway.`);
};
