// A captured run whose stderr stop rule allows another start
// (src/process-stderr-stop.ts, `retry`). Both launch paths call this in
// place of runCapturedCommand; a rule without `retry`, or no rule, is one
// plain call.
//
// A stopped attempt is started again only when all of these hold:
// - this attempt's own rule call returned the reason, and the run ended
//   with the stop's exit code (a timeout or a capture failure that came
//   first keeps its own result);
// - the attempt's stdout shows no model output and no tool call
//   (`retry.outputSeen`), so nothing the model did is run twice;
// - attempts remain, and time remains under the run's timeout.
//
// The timeout bounds all attempts together: each later attempt runs on
// what is left of it, and a timeout there reports the whole bound. The
// last attempt's result is returned as it is, so the run fails with the
// rule's reason and exit code.
//
// Only that last result reaches the caller, so before each retry the
// stopped attempt's own stderr is written to codemux's stderr (what the
// harness wrote, without the rule's reason, which belongs to a run that
// failed), followed by the retry's one notice line. Nothing a stopped
// attempt wrote to stderr is dropped. Its stdout held no model output or
// tool call (that is the retry's condition) and is not printed.
//
// A run with a stdout sink is never retried: the sink has already
// consumed the first attempt's stream.

import {
  DEFAULT_RUN_TIMEOUT_MS,
  runCapturedCommand,
  type CapturedCommandOptions,
} from "./process-runner.js";
import { timeoutDiagnostic } from "./process-runner-exit.js";
import { STDERR_STOP_EXIT_CODE } from "./process-stderr-stop.js";
import type { RunResult } from "./types.js";

export async function runWithStderrStopRetry(
  command: string[],
  options: CapturedCommandOptions,
  run: (command: string[], options: CapturedCommandOptions) => Promise<RunResult> = runCapturedCommand,
  /** Receives a stopped attempt's stderr; tests replace it. */
  passThrough: (stderr: string) => void = (stderr) => { process.stderr.write(stderr); }
): Promise<RunResult> {
  const rule = options.stderrStop;
  const retry = rule?.retry;
  if (rule === undefined || retry === undefined || options.stdoutSink !== undefined) return run(command, options);
  const totalMs = options.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  const deadline = performance.now() + totalMs;
  const attempts = retry.retries + 1;
  let timeoutMs = totalMs;
  for (let attempt = 1; ; attempt++) {
    let stopReason: string | null = null;
    const result = await run(command, {
      ...options,
      timeoutMs,
      stderrStop: (stderr) => {
        const reason = rule(stderr);
        stopReason ??= reason;
        return reason;
      },
    });
    const stopped = stopReason !== null;
    if (result.timedOut && timeoutMs !== totalMs) {
      // The last occurrence is the runner's own line: only its notes follow
      // it (process-runner.ts). An earlier one is the harness's output.
      const line = timeoutDiagnostic(timeoutMs);
      const at = result.stderr.lastIndexOf(line);
      if (at !== -1) result.stderr = result.stderr.slice(0, at) + timeoutDiagnostic(totalMs) + result.stderr.slice(at + line.length);
    }
    if (!stopped || result.exitCode !== STDERR_STOP_EXIT_CODE || attempt >= attempts) return result;
    if (retry.outputSeen(result.stdout)) return result;
    timeoutMs = Math.floor(deadline - performance.now());
    if (timeoutMs < 1) return result;
    // The runner appended the reason as the last line (process-runner.ts).
    const reasonLine = `${stopReason}\n`;
    const harnessStderr = result.stderr.endsWith(reasonLine) ? result.stderr.slice(0, -reasonLine.length) : result.stderr;
    if (harnessStderr !== "") passThrough(harnessStderr);
    console.error(retry.notice(attempt + 1, attempts));
  }
}
