// The launch's two steps for `--events-out` (src/events-out.ts): hand the
// runner a stdout sink that also feeds the recorder, and, when the run has
// ended, close the files and say what they hold.
import type { BaseAdapter } from "../adapters/base.js";
import { withEnvelopeCostEstimate } from "../cost-estimate.js";
import { DEFAULT_SANDBOX_REFUSAL, EventsRecorder, runSecrets, scodeCommandIsStrict, writableGrantOver, type EventsReport } from "../events-out.js";
import type { ByteTap } from "../process-capture.js";
import type { StdoutSink } from "../process-runner.js";
import { COMMON_ANSWER_FIELD } from "../result-envelope/common-answer.js";
import { envelopePastCaptureBound } from "../result-envelope/common.js";
import type { RunContext } from "../run-context.js";
import { runSecretRedactor } from "../run-secrets.js";
import { UsageRefusalError } from "../validation.js";
import type { RunRequest, RunResult } from "../types.js";

/** A whole-stream capture as a sink, for a run whose adapter set none:
 * the runner then keeps stdout exactly as it does without a sink. */
function captureSink(): StdoutSink {
  const chunks: string[] = [];
  let bytes = 0;
  return {
    push(chunk) { chunks.push(chunk); bytes += Buffer.byteLength(chunk, "utf8"); },
    finish: () => chunks.join(""),
    keptBytes: () => bytes,
  };
}

/**
 * The stdout sink the runner gets. Without `--events-out`, or on a launch
 * that only prints its sandbox command, it is the adapter's own sink,
 * unchanged. With it, the files are created here, right before the spawn,
 * and the returned sink passes every call to the adapter's sink and every
 * chunk of stdout, as bytes, to the recorder. The adapter's sink stays on
 * the context, where processRunResult reads it.
 */
export function eventsSink(adapter: BaseAdapter, request: RunRequest, context: RunContext, printOnly = false): StdoutSink | undefined {
  if (printOnly) return context.stdoutSink;
  // The secrets known now (the override's key, codemux's own credential variables) and every
  // secret codemux registers for this launch, before or after this line (src/run-secrets.ts).
  // One redactor serves the events files and the `--result-json` envelope (settleEnvelope).
  const redact = runSecretRedactor(runSecrets(adapter.providerOverride(), process.env));
  context.envelopeRedactor = redact;
  if (request.eventsOut === undefined) return context.stdoutSink;
  const recorder = new EventsRecorder(request.eventsOut, request.agent, redact);
  context.eventsRecorder = recorder;
  const inner = context.stdoutSink ?? captureSink();
  const sink: StdoutSink & ByteTap = {
    push: (chunk) => inner.push(chunk),
    finish: (options) => inner.finish(options),
    keptBytes: () => inner.keptBytes(),
    tapBytes: (bytes) => recorder.tapBytes(bytes),
    get completeAfterEndMs() { return inner.completeAfterEndMs; },
    get failedAfterEndMs() { return inner.failedAfterEndMs; },
  };
  if (inner.start) sink.start = (...args) => inner.start!(...args);
  if (inner.closeProtocol) sink.closeProtocol = () => inner.closeProtocol!();
  if (inner.terminateProtocol) sink.terminateProtocol = (options) => inner.terminateProtocol!(options);
  return sink;
}

/**
 * Refuses a sandboxed launch whose events files the harness could write.
 * Called with the scode command of the launch, before the spawn: the
 * command must run the strict sandbox, and the path is checked against
 * the writable grants in that command. The two empty
 * files created for the launch are removed.
 */
export function refuseEventsInsideGrants(context: RunContext, scodeCommand: readonly string[]): void {
  const recorder = context.eventsRecorder;
  if (recorder === undefined) return;
  // The command is what runs: a launch built without the strict sandbox is refused here whatever the caller checked.
  const strict = scodeCommandIsStrict(scodeCommand);
  const grant = strict ? writableGrantOver(recorder.path, scodeCommand) : null;
  if (strict && grant === null) return;
  context.eventsRecorder = undefined;
  recorder.discard();
  if (!strict) throw new UsageRefusalError(DEFAULT_SANDBOX_REFUSAL);
  throw new UsageRefusalError(`--events-out: ${recorder.path} is inside ${grant}, which this launch's sandbox lets the harness write; name a path outside it`);
}

/** The `--result-json` envelope without the run's known secrets: the
 * provider override's key, the credentials of its URL query, and the
 * values of the credential variables, in every spelling the redactor
 * reads (secret-redaction.ts). The same on every harness: the envelope is
 * redacted as text, after its last field is set, so no field is left out.
 * The replacement holds no character JSON escapes, so the text stays the
 * same JSON document. Without `--result-json` stdout is the harness's own
 * output and is not changed. */
export function redactedEnvelope(result: RunResult, request: RunRequest, context?: RunContext): RunResult {
  if (request.resultJson !== true) return result;
  const redact = context?.envelopeRedactor ?? runSecretRedactor(runSecrets(null, process.env));
  if (!redact.active) return result;
  const stdout = redact.text(result.stdout);
  return stdout === result.stdout ? result : { ...result, stdout };
}

/** The answer an envelope names, for the final `message` of a harness whose stream has none. */
function envelopeAnswer(result: RunResult, request: RunRequest): string | null {
  if (request.resultJson !== true) return result.reply ?? (result.exitCode === 0 ? result.stdout : null);
  try {
    const value = (JSON.parse(result.stdout) as Record<string, unknown>)[COMMON_ANSWER_FIELD];
    return typeof value === "string" ? value : null;
  } catch { return null; }
}

function withEventsReport(result: RunResult, request: RunRequest, report: EventsReport): RunResult {
  const line = `codemux: events written to ${report.path} and ${report.native_path} (${report.contents})` +
    `${report.write_error === undefined ? "" : `; writing stopped early: ${report.write_error}`}\n`;
  const stderr = `${result.stderr}${result.stderr !== "" && !result.stderr.endsWith("\n") ? "\n" : ""}${line}`;
  if (request.resultJson !== true) return { ...result, stderr };
  let parsed: unknown;
  try { parsed = JSON.parse(result.stdout); } catch { return { ...result, stderr }; }
  const codemux = (parsed as { codemux?: unknown } | null)?.codemux;
  if (typeof codemux !== "object" || codemux === null || Array.isArray(codemux)) return { ...result, stderr };
  (codemux as Record<string, unknown>)["events"] = report;
  const stdout = `${JSON.stringify(parsed)}\n`;
  return envelopePastCaptureBound(stdout) ? { ...result, stderr } : { ...result, stdout, stderr };
}

/**
 * The last envelope step of a launch: the usage and answer steps every
 * launch runs (withEnvelopeCostEstimate), the removal of the run's known
 * secrets (redactedEnvelope), then the events report. A
 * `--result-json` envelope gets `codemux.events`; every run gets one line
 * on stderr. A launch that throws instead ends in abandonEvents.
 */
export function settleEnvelope(result: RunResult, provider: string, request: RunRequest, startedAt: number, context?: RunContext): RunResult {
  const settled = redactedEnvelope(withEnvelopeCostEstimate(result, provider, request, startedAt), request, context);
  const recorder = context?.eventsRecorder;
  if (recorder === undefined) return settled;
  context!.eventsRecorder = undefined;
  // Redacted again: the report names the events path, which the caller chose.
  try { return redactedEnvelope(withEventsReport(settled, request, recorder.finish(settled, envelopeAnswer(settled, request))), request, context); }
  finally { recorder.close(); }
}

/**
 * The end of a launch that throws: the unfinished last line is written,
 * both files are closed, and the failure is returned for the caller to
 * throw. Every line read before the failure is on disk. A failure of the
 * recorder here never replaces the launch's own.
 */
export function abandonEvents<T>(context: RunContext | undefined, failure: T): T {
  const recorder = context?.eventsRecorder;
  if (recorder === undefined) return failure;
  context!.eventsRecorder = undefined;
  try { recorder.finish(); } catch { /* the launch's failure is the one reported */ }
  finally { recorder.close(); }
  return failure;
}
