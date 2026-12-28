import { THROTTLE_FACTOR_ENV } from "./throttle.js";

/** EX_TEMPFAIL: the version probe did not finish. Distinct from every
 * refusal (1, 64), so a caller can tell a slow machine from an unsupported
 * harness and try again. */
export const VERSION_PROBE_TIMEOUT_EXIT_CODE = 75 as const;

/** A bound in seconds, exact to the millisecond, for a message: the
 * shortest bound, 1 ms, must not read as 0 s. */
export const boundSeconds = (ms: number): string => `${Math.ceil(ms) / 1_000} s`;

/** The version probe ran out of time twice. This says nothing about the
 * harness's release, so it is not a `HarnessVersionError`: no floor was
 * checked and none was failed. */
export class VersionProbeTimeoutError extends Error {
  readonly exitCode = VERSION_PROBE_TIMEOUT_EXIT_CODE;
  /** The first two sentences: what timed out, under which bounds. */
  readonly summary: string;
  constructor(
    readonly agent: string,
    readonly binary: string,
    readonly firstBoundMs: number,
    readonly retryBoundMs: number
  ) {
    const summary =
      `the ${agent} version probe timed out: ${binary} did not answer within ` +
      `${boundSeconds(firstBoundMs)}, nor within ${boundSeconds(retryBoundMs)} on the retry. ` +
      `This is a slow or overloaded machine, not an unsupported ${agent} release.`;
    super(`${summary} Run again when the machine is less loaded; at background priority, ${THROTTLE_FACTOR_ENV}=<n> raises the bounds.`);
    this.summary = summary;
    this.name = "VersionProbeTimeoutError";
  }
}

/** The sentence a codemux child printed when it exited for this reason, or
 * null. The CLI's error handler prints the error as one `Error: ` line on
 * stderr (handleUnexpectedError, src/cli-runtime.ts). */
export function versionProbeTimeoutSentence(stderrLine: string): string | null {
  return /^Error: (the [A-Za-z0-9_-]+ version probe timed out: .+)$/.exec(stderrLine.trim())?.[1] ?? null;
}
