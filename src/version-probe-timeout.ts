/** EX_TEMPFAIL: the version probe did not finish. Distinct from every
 * refusal (1, 64), so a caller can tell a slow machine from an unsupported
 * harness and try again. */
export const VERSION_PROBE_TIMEOUT_EXIT_CODE = 75 as const;

/** A bound in seconds, exact to the millisecond, for a message: the
 * shortest bound, 1 ms, must not read as 0 s. */
export const boundSeconds = (ms: number): string => `${Math.ceil(ms) / 1_000} s`;

/** The version probe ran out of time. This says nothing about the
 * harness's release, so it is not a `HarnessVersionError`: no floor was
 * checked and none was failed. */
export class VersionProbeTimeoutError extends Error {
  readonly exitCode: 75 | 124 = VERSION_PROBE_TIMEOUT_EXIT_CODE;
  /** The first two sentences: what timed out, under which bound. */
  readonly summary: string;
  constructor(
    readonly agent: string,
    readonly binary: string,
    readonly boundMs: number
  ) {
    const summary =
      `the ${agent} version probe timed out: ${binary} did not answer within ` +
      `${boundSeconds(boundMs)}. ` +
      `This is a slow or overloaded machine, not an unsupported ${agent} release.`;
    super(`${summary} Run again when the machine is less loaded.`);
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

/** The run's own `--timeout` ended during the version checks: a timeout of
 * the run (exit 124), and the agent did not start. Like a probe timeout it is
 * thrown to the caller, never turned into an experiment's own failure. */
export class LimitBeforeStartError extends VersionProbeTimeoutError {
  override readonly exitCode = 124;
  constructor() {
    super("the agent", "", 0);
    this.message = "agent timed out: --timeout ended during the checks before the start, so the agent did not start";
  }
}
