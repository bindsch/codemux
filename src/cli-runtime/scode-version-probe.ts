import { runOutputProbe, type ProbeAnswer } from "../output-probe.js";

/** The first wait for `scode --version`, the same as a harness version
 * probe: 5 s refused launches on a loaded machine. */
export const SCODE_VERSION_TIMEOUT_MS = 30_000;

/** The waits for `scode --version`, in order. A probe that was killed by its
 * timeout is run once more with the longer bound: on a loaded Mac the 30 s
 * probe timed out in three review runs (2026-12-12) and each failed the whole
 * run. Only a timeout is retried; a scode that exits with an error is not.
 * The total wait is bounded by the sum, two minutes. */
export const SCODE_VERSION_TIMEOUTS_MS: readonly number[] = [SCODE_VERSION_TIMEOUT_MS, 90_000];

/** The error text after every try timed out: it names each wait that was made. */
export function scodeVersionTimeoutText(timeoutsMs: readonly number[]): string {
  const [first, ...retries] = timeoutsMs;
  return "`scode --version` did not answer within " + `${first}ms` +
    retries.map((ms, index) => ` or, on ${index === 0 ? "a second" : "another"} try, within ${ms}ms`).join("");
}

export type ScodeVersionProbeResult = Awaited<ReturnType<typeof runOutputProbe>>;

/** The probe runs in the probe directory (output-probe.ts PROBE_CWD), not
 * in the launch's directory, which the callers still name.
 * Run `scode --version` under each bound in turn until one try is not a
 * timeout. `output` is stdout and stderr together; when every try timed
 * out, the runner's "agent timed out" line is replaced by one that names
 * scode and every wait. */
export async function runScodeVersionProbe(
  scode: string, _launchDirectory: string, env: Record<string, string>, answer: ProbeAnswer,
  timeoutsMs: readonly number[] = SCODE_VERSION_TIMEOUTS_MS
): Promise<{ result: ScodeVersionProbeResult; output: string }> {
  if (timeoutsMs.length === 0) throw new Error("the scode version probe needs at least one timeout");
  let result!: ScodeVersionProbeResult;
  for (const timeoutMs of timeoutsMs) {
    result = await runOutputProbe([scode, "--version"], { env, timeoutMs, scodeProbe: true }, answer);
    if (result.timedOut !== true) break;
  }
  const output = `${result.stdout}\n${result.stderr}`.trim()
    .replace(/Error: agent timed out after \d+ms/, scodeVersionTimeoutText(timeoutsMs));
  return { result, output };
}
