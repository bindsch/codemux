import { answerBlockFields, type AnswerTranscript } from "../answer-complete.js";
import type { CodemuxResultBlock, ResultUsageBlock, RunRequest, RunResult } from "../types.js";
import { nativeRunId,
  appendDiagnostic,
  boundResultEnvelope,
  emptyUsage,
  reportedTokenCount,
  safeTokenSum,
} from "./common.js";

export interface AgyEnvelopeInfo {
  envelope: Record<string, unknown>;
  usage: ResultUsageBlock;
  /** The envelope's `status` string; "SUCCESS" on success. */
  status: string;
  /** The envelope's `error` text when it names one as a string. */
  errorText: string | null;
  /**
   * True when the envelope reports its own failure: any status other than
   * "SUCCESS" (ERROR, CANCELED, INTERRUPTED, INVALID, WAITING, RUNNING) or
   * a non-null `error`. The harness can fail while exiting 0, and a
   * wrapper can mask the exit code, so the verdict reads the envelope
   * rather than trusting the exit.
   */
  isError: boolean;
}

/**
 * Parses the single JSON result object Antigravity CLI prints for print
 * mode launched with `--output-format=json` (the `=` form the pinned
 * 1.2.14 requires). The shape is pinned against
 * 1.2.14 by the official headless documentation and the binary's own JSON
 * tags (no login was available to record a live envelope; the pin is
 * documented, not live-verified): `status`, `response`, `error`,
 * `usage{input_tokens, output_tokens, thinking_tokens, cache_read_tokens,
 * total_tokens}`. Returns null when stdout is not that object, and the
 * caller treats that as the contract violation it is.
 *
 * Usage arithmetic: agy's `input_tokens` LEAVES OUT the cache reads, and
 * its `total_tokens` is `input_tokens + output_tokens`, so it leaves them
 * out too. `thinking_tokens` sits outside the total. Observed live on
 * 2026-12-12 (agy 1.5.29, own login): a run of two model requests
 * reported 12193 input tokens and 7981 cache reads, and agy's own record
 * of the second request holds 2163 input tokens beside those 7981 cache
 * reads. A count that included the reads could not be smaller than them.
 * The documented examples (10415 input, 8113 cache reads, total 11072)
 * fit the same rule.
 *
 * The normalized block therefore reports `input_tokens` as reported (it
 * is the uncached input), keeps `cache_read_tokens` as
 * `cached_input_tokens`, and computes `total_tokens` as the sum of input,
 * cache reads, and output -- the cross-harness rule (README: "only when
 * every component was reported"). That total is larger than the one agy
 * reports by the cache reads. A reported total over missing components is
 * not echoed: it would publish a number whose own addends are null.
 * `thinking_tokens` has no normalized counterpart and stays unmapped, and
 * `cost_usd` is null because the envelope carries no cost.
 *
 * This is the one rule for every agy surface: `run`, `check`, session
 * turns (src/session/agy-session.ts), provider-override runs, and the
 * counts read from agy's request record (src/adapters/agy-spend-monitor.ts),
 * which follow the same field meaning.
 */
/** The field agy's --result-json envelope spells its answer text with;
 * the envelope is the harness's own, re-emitted verbatim with the codemux
 * block. The release gate's probe C verifies this exact field per agent,
 * so the parser and the gate share one name (review round 16, edges 3). */
export const AGY_ANSWER_FIELD = "response";

export function parseAgyResultEnvelope(
  stdout: string
): AgyEnvelopeInfo | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const envelope = parsed as Record<string, unknown>;
  // `status` is the envelope's discriminator: `{}` and every other JSON
  // object parse cleanly yet carry no outcome, so accepting them would
  // report unrelated stdout as a successful run.
  if (typeof envelope.status !== "string" || envelope.status === "") {
    return null;
  }
  const errorText =
    typeof envelope.error === "string" ? envelope.error : null;
  const isError = envelope.status !== "SUCCESS" || envelope.error != null;
  // The discriminator alone is not a result either: an envelope owes its
  // `response` text, and only a failing one -- a non-SUCCESS status or a
  // named error -- may omit it, because that names the outcome (a
  // failure) and fails the run downstream. `{"status":"SUCCESS"}` says
  // nothing at all.
  if (typeof envelope[AGY_ANSWER_FIELD] !== "string" && !isError) {
    return null;
  }

  const usage = emptyUsage();
  if (typeof envelope.usage === "object" && envelope.usage !== null) {
    const reported = envelope.usage as Record<string, unknown>;
    const input = reportedTokenCount(reported.input_tokens);
    const output = reportedTokenCount(reported.output_tokens);
    // A reported zero stays zero: the harness did report the count, and
    // null would drop a known number. Each count is published as reported:
    // the input already leaves out the cache reads, so nothing is
    // subtracted, and cache reads above the input are an ordinary report
    // (a request that read most of its prompt from the cache).
    usage.input_tokens = input;
    usage.output_tokens = output;
    usage.cached_input_tokens = reportedTokenCount(reported.cache_read_tokens);
    // The total is computed, never echoed: the sum of the three normalized
    // components, and only when all are known. agy's own total leaves out
    // the cache reads, and a reported total over missing components would
    // publish a number whose own addends are null (the claude and codex
    // parsers' rule, round 5).
    if (
      usage.input_tokens !== null &&
      usage.cached_input_tokens !== null &&
      usage.output_tokens !== null
    ) {
      usage.total_tokens = safeTokenSum(usage.input_tokens, usage.cached_input_tokens, usage.output_tokens);
    }
  }

  return { envelope, usage, status: envelope.status, errorText, isError };
}

/**
 * Finishes a `--result-json` run for Antigravity: the envelope is re-emitted
 * with every original field untouched plus the codemux block. Stdout that is
 * not the envelope breaks the contract the launch made (it ran with
 * `--output-format=json`), so the run fails loudly -- the raw stdout stays,
 * stderr says what is missing, and the exit is non-zero. An envelope with a
 * non-SUCCESS status or an `error` fails the run the same way: the harness
 * can fail while exiting 0, and the structured report is read rather than
 * the exit trusted. An envelope whose response text is empty or
 * whitespace-only fails too: a reply of spaces and newlines is no reply.
 */
export function agyResult(result: RunResult, request: RunRequest, transcript: AnswerTranscript | null = null): RunResult {
  const agent = "agy" as const;
  const parsed = parseAgyResultEnvelope(result.stdout);
  if (parsed === null) {
    return {
      ...result,
      stderr: appendDiagnostic(
        result.stderr,
        `codemux: ${agent} printed no result envelope, ` +
          "so this --result-json run carries no codemux block"
      ),
      exitCode: result.exitCode === 0 ? 1 : result.exitCode,
      success: false,
    };
  }
  // The envelope carries no model field, so the codemux block reports the
  // model codemux selected, else null: the harness default, which nothing
  // reported. `conversation_id` is agy's own name for the run; no codemux
  // run can resume it, so session_id identifies the run and nothing more.
  const block = (): CodemuxResultBlock => ({
    agent,
    labels: request.labels ?? null,
    model_alias: request.modelAlias ?? null,
    model: request.model ?? null,
    // agy's envelope carries no served-model report, so `model` above is
    // codemux's own selection.
    served_model: null,
    usage: parsed.usage,
    session_id: nativeRunId(parsed.envelope.conversation_id),
    recording: null,
    failure_code: null,
    // Lane AN1: the transcript is the stream's agent text (agy 1.5.25,
    // src/agy-answer.ts); its last message is the final message. A stream
    // without text has none, and the response stands for both.
    ...answerBlockFields(transcript, typeof parsed.envelope[AGY_ANSWER_FIELD] === "string"
      ? parsed.envelope[AGY_ANSWER_FIELD] as string : null),
  });
  // The envelope this path re-emits: every original field plus the codemux
  // block, serialized once with its newline — the exact stdout a caller
  // would hold, so the bound check on each arm below measures the bytes
  // that are written (review round 127).
  const serialized = `${JSON.stringify({ ...parsed.envelope, codemux: block() })}\n`;
  if (parsed.isError) {
    const reason =
      parsed.errorText !== null
        ? `status "${parsed.status}": ${parsed.errorText}`
        : `status "${parsed.status}"`;
    return boundResultEnvelope(
      agent,
      {
        ...result,
        stdout: serialized,
        stderr: appendDiagnostic(
          result.stderr,
          `codemux: ${agent} reported an error result (${reason}), ` +
            `so this run fails even though the harness exited ${result.exitCode}`
        ),
        exitCode: result.exitCode === 0 ? 1 : result.exitCode,
        success: false,
        usage: parsed.usage,
        servedModel: null,
      },
      parsed.usage,
      null
    );
  }
  // The parser guarantees a string response on a non-error envelope; the
  // belt check keeps the guarantee local rather than trusting the caller's
  // reading of it.
  const response =
    typeof parsed.envelope[AGY_ANSWER_FIELD] === "string"
      ? parsed.envelope[AGY_ANSWER_FIELD]
      : "";
  if (response.trim() === "") {
    return boundResultEnvelope(
      agent,
      {
        ...result,
        stdout: serialized,
        stderr: appendDiagnostic(
          result.stderr,
          `codemux: ${agent} printed an envelope with no ` +
            "result text, so this --result-json run reports no result"
        ),
        exitCode: result.exitCode === 0 ? 1 : result.exitCode,
        success: false,
        usage: parsed.usage,
        servedModel: null,
      },
      parsed.usage,
      null
    );
  }
  return boundResultEnvelope(
    agent,
    {
      ...result,
      stdout: serialized,
      usage: parsed.usage,
      servedModel: null,
    },
    parsed.usage,
    null
  );
}
