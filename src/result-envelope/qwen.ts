import type { CodemuxResultBlock, RunRequest, RunResult } from "../types.js";
import { answerBlockFields, completeAnswer, type AnswerTranscript } from "../answer-complete.js";
import { qwenMessages, qwenTranscript, qwenUserTurn } from "../qwen-stream-answer.js";
import { malformedFrameLine, malformedFrameText } from "../stream-frame-lines.js";
import {
  appendDiagnostic,
  boundResultEnvelope,
  normalizeClaudeUsage,
  verdictFieldsDefect,
} from "./common.js";

/**
 * Parses qwen's output. Every run launches with `--output-format
 * stream-json` (lane AN1): one message per line, read for the complete
 * answer by src/qwen-stream-answer.ts, closing with the same result
 * message described below. The legacy `--output-format json` wire is still
 * accepted (0.24.0): stdout carries ONE line — `JSON.stringify(messages)`,
 * the whole message array — whose LAST element is the result message the
 * CLI's batch adapter appends before writing
 * (`JsonOutputAdapter.emitResult`: `process.stdout.write(JSON.stringify(
 * this.messages) + "\n")`). That element is
 * `{type:"result",subtype:"success",uuid,session_id,is_error:false,
 * duration_ms,duration_api_ms,num_turns,result:<text>,usage,
 * permission_denials}`; a failed run's element carries `is_error:true`,
 * `subtype:"error_during_execution"` and `error:{message}` instead of
 * `result` — the same array shape, printed even when the failure happens
 * before any turn. Evidence: chunk-ZJBYZN5D.js and buildResultMessage in
 * chunk-6XRR4RYH.js, read 2026-11-09.
 *
 * The usage object is `{input_tokens, output_tokens,
 * cache_read_input_tokens, [total_tokens]}` — the claude-family shape
 * without the cache-creation key, so normalizeClaudeUsage maps it and
 * leaves that one null. The result message carries no model name, but
 * assistant frames carry `message.model: this.config.getModel()`
 * (chunk-6XRR4RYH.js:154, Qwen 0.24.0, read 2026-11-11). That is the
 * configured model, not provider-reported identity: served_model is null.
 */
/** The field qwen's --result-json envelope spells its answer text with;
 * the harness's own result message names it `result`. */
export const QWEN_ANSWER_FIELD = "result";

export interface QwenEnvelopeInfo {
  /** The complete answer (src/qwen-stream-answer.ts), else the result
   * message's own text. */
  answer: string | null;
  /** The result message's own `result`: the last assistant message. */
  harnessAnswer: string | null;
  transcript: AnswerTranscript;
  usage: ReturnType<typeof normalizeClaudeUsage>;
  sessionId: string | null;
  /** The result message's subtype, when one arrived. */
  subtype: string | null;
  isError: boolean;
  /** What is wrong with the result's verdict fields, else null (common.ts). */
  verdictDefect: string | null;
  /** The error message a failed result carries. */
  errorMessage: string | null;
  /** Qwen's wire exposes no provider-reported model identity. */
  servedModel: string | null;
  /** The number of the first stdout line that is not a frame
   * (stream-frame-lines.ts), else null. The answer may lack a message. */
  malformedLine: number | null;
  /** The type of the first message after the result message in the same
   * turn, else null. The result message must be the turn's last one. */
  trailingFrame: string | null;
}

export function parseQwenResultEnvelope(stdout: string): QwenEnvelopeInfo | null {
  // The stream-json wire (one message per line) or the json format's one
  // array line: either way the result message is the last one printed.
  const messages = qwenMessages(stdout);
  const turn = messages.slice(messages.findLastIndex(qwenUserTurn) + 1);
  // The result message ends the turn: the batch adapter appends it last,
  // and no fixture carries a message after it. The FIRST one is the
  // terminal result; a message after it is not read and fails the answer.
  const end = turn.findIndex((message) => message.type === "result");
  if (end < 0) return null;
  const resultMessage = turn[end]!;
  const last = turn.slice(0, end + 1);
  const after = turn[end + 1];
  const error = resultMessage.error;
  const harnessAnswer = typeof resultMessage.result === "string" ? resultMessage.result : null;
  const transcript = qwenTranscript(last);
  return {
    answer: completeAnswer(transcript, harnessAnswer),
    harnessAnswer,
    transcript,
    usage: normalizeClaudeUsage(resultMessage.usage, undefined),
    sessionId: typeof resultMessage.session_id === "string" ? resultMessage.session_id : null,
    subtype: typeof resultMessage.subtype === "string" ? resultMessage.subtype : null,
    isError: resultMessage.is_error === true,
    verdictDefect: verdictFieldsDefect(resultMessage),
    errorMessage:
      typeof error === "object" && error !== null && !Array.isArray(error) &&
      "message" in error && typeof error.message === "string" ? error.message : null,
    servedModel: null,
    malformedLine: malformedFrameLine(stdout),
    trailingFrame: after === undefined ? null : typeof after.type === "string" ? after.type : "untyped",
  };
}

/** The failure text for a message after the result message, else null. */
export function qwenTrailingFailure(parsed: QwenEnvelopeInfo): string | null {
  return parsed.trailingFrame === null ? null : `a ${parsed.trailingFrame} message after its result message`;
}

/**
 * Finishes a `--result-json` run for qwen: the envelope re-emits the
 * answer under its native `result` field with the usage and the codemux
 * block. Stdout with no result message breaks the contract the launch
 * made (it ran with `--output-format stream-json`, and qwen prints the
 * result message even for a failure that happens before the first turn), so the
 * run fails loudly rather than passing the harness's stderr through as a
 * reply. An is_error result message fails the same way — its error
 * message rides the diagnostic — and so does a success message whose
 * result text is empty: the structured report is read, not the process
 * exit trusted.
 */
export function qwenResult(result: RunResult, request: RunRequest): RunResult {
  const agent = "qwen" as const;
  const parsed = parseQwenResultEnvelope(result.stdout);
  if (parsed === null) {
    return {
      ...result,
      stderr: appendDiagnostic(
        result.stderr,
        `codemux: ${agent} printed no result message, ` +
          "so this --result-json run carries no codemux block"
      ),
      exitCode: result.exitCode === 0 ? 1 : result.exitCode,
      success: false,
    };
  }
  const failure =
    parsed.isError
      ? parsed.errorMessage !== null
        ? `an error result (${parsed.errorMessage})`
        : "an error result (is_error)"
      : parsed.verdictDefect !== null ? parsed.verdictDefect
      : parsed.subtype !== null && parsed.subtype !== "success"
        ? `a ${parsed.subtype} result`
        : parsed.trailingFrame !== null ? qwenTrailingFailure(parsed)
        : parsed.malformedLine !== null
          ? `a malformed stream (${malformedFrameText(parsed.malformedLine)})`
        : parsed.answer === null || parsed.answer.trim() === ""
          ? "no result text"
          : null;
  const block: CodemuxResultBlock = {
    agent,
    labels: request.labels ?? null,
    model_alias: request.modelAlias ?? null,
    model: request.model ?? null,
    served_model: parsed.servedModel,
    usage: parsed.usage,
    session_id: parsed.sessionId,
    recording: null,
    failure_code: failure !== null ? "harness-error" : null,
    ...answerBlockFields(parsed.transcript, parsed.harnessAnswer),
  };
  const envelope = `${JSON.stringify({
    [QWEN_ANSWER_FIELD]: parsed.answer ?? "",
    usage: parsed.usage,
    codemux: block,
  })}\n`;
  if (failure !== null) {
    return boundResultEnvelope(
      agent,
      {
        ...result,
        stdout: envelope,
        stderr: appendDiagnostic(
          result.stderr,
          `codemux: ${agent} reported ${failure}, ` +
            `so this --result-json run fails even though the harness exited ${result.exitCode}`
        ),
        exitCode: result.exitCode === 0 ? 1 : result.exitCode,
        success: false,
        usage: parsed.usage,
        servedModel: parsed.servedModel,
      },
      parsed.usage,
      parsed.servedModel
    );
  }
  return boundResultEnvelope(
    agent,
    {
      ...result,
      stdout: envelope,
      usage: parsed.usage,
      servedModel: parsed.servedModel,
    },
    parsed.usage,
    parsed.servedModel
  );
}

/** A plain qwen run: the same stream, printed as the complete answer with
 * the usage recorded. Stdout with no terminal result fails; a result message
 * that reports a failure fails the run with qwen's own error text. */
export function qwenPlainResult(result: RunResult): RunResult {
  const parsed = parseQwenResultEnvelope(result.stdout);
  if (parsed === null) return {
    ...result, stdout: "", success: false, exitCode: result.exitCode || 1,
    stderr: appendDiagnostic(result.stderr, "codemux: qwen printed no terminal result message"),
  };
  const base = { usage: parsed.usage, servedModel: parsed.servedModel };
  if (parsed.isError || parsed.verdictDefect !== null || (parsed.subtype !== null && parsed.subtype !== "success")) {
    return {
      ...result, ...base,
      stdout: "",
      stderr: appendDiagnostic(result.stderr,
        `codemux: qwen reported ${parsed.errorMessage ?? parsed.verdictDefect ?? parsed.subtype ?? "an error result"}, ` +
          `so this run fails even though the harness exited ${result.exitCode}`),
      exitCode: result.exitCode === 0 ? 1 : result.exitCode,
      success: false,
    };
  }
  if (parsed.malformedLine !== null || parsed.trailingFrame !== null) {
    return {
      ...result, ...base,
      stdout: "",
      stderr: appendDiagnostic(result.stderr,
        `codemux: qwen: ${qwenTrailingFailure(parsed) ?? malformedFrameText(parsed.malformedLine!)}, so this run fails even though the harness exited ${result.exitCode}`),
      exitCode: result.exitCode === 0 ? 1 : result.exitCode,
      success: false,
    };
  }
  const answer = parsed.answer ?? "";
  return { ...result, ...base, stdout: answer === "" || answer.endsWith("\n") ? answer : `${answer}\n` };
}
