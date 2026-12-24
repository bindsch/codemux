import { AnswerCollector, answerBlockFields, completeAnswer, type AnswerTranscript } from "../answer-complete.js";
import type { CodemuxResultBlock, ResultUsageBlock, RunRequest, RunResult } from "../types.js";
import {
  appendDiagnostic,
  boundResultEnvelope,
  emptyUsage,
  reportedTokenCount,
  safeTokenSum,
  verdictFieldsDefect,
} from "./common.js";
import { markOverflowed, overflowedFields, TOKEN_FIELDS } from "../usage-overflow.js";
import { malformedFrameLine, malformedFrameText } from "../stream-frame-lines.js";

/**
 * Parses the stream-json wire every cursor run launches with
 * (`cursor-agent --print --output-format stream-json`, 2026.11.05, read
 * 2026-11-09 against versions/2026.11.05-86047df/1706.index.js):
 *
 * - The format gates are `B="stream-json"===N.outputFormat`,
 *   `q="json"===N.outputFormat`, `W="text"===N.outputFormat` (offsets
 *   570928–570980). All three result-writer branches (≈584026) print
 *   `{type:"result",subtype:"success",duration_ms,duration_api_ms,
 *   is_error:!1,result:K||"",session_id,request_id,...ce?{usage:ce}:{}}`,
 *   where K is the FULL accumulated reply text (every textDelta appends to
 *   it, offset 571017 area) — so a tool-using run's reply, the segments
 *   before the tool calls included, rides `result` verbatim. The text
 *   branch (W) instead prints only `de`, the buffer after the last tool
 *   call: a tool-using run that ended without trailing prose exited 0 with
 *   stdout "\n" — the defect this wire exists to close. A failed run
 *   prints NO result line: the error goes to stderr and the process exits
 *   1.
 * - Per model call, stream-json also prints
 *   `{type:"usage",subtype:"model_call",model_call_id,usage:$(…),session_id,
 *   timestamp_ms}` (modelCallCompleted writer, ≈576275). The mapper `$`
 *   (offset 570487) is `{...e,inputTokens:Math.max(e.inputTokens-
 *   e.cacheReadTokens-e.cacheWriteTokens,0)}` — camelCase keys, and the
 *   inputTokens count is NET of both cache counters. The result line's own
 *   `usage` is `ce`, the LAST call's mapped object (`r&&(ce=r)` at ≈584026
 *   — an overwrite, not a sum), so a multi-call run under-reports through
 *   the result line alone; the honest ledger sums the model_call events
 *   and falls back to the result line only when the stream carried none.
 * - Assistant text arrives as `{type:"assistant",message:{role:"assistant",
 *   content:[{type:"text",text:<text>}]},session_id}` events: one per
 *   segment, flushed (`fe`) when a tool call starts, or one per delta
 *   under partial output. The result line's `result` (K) glues every
 *   segment with no separator, so the parser rebuilds the answer itself
 *   (lane AN1, src/answer-complete.ts): text events append to the open
 *   message, a `tool_call` event closes it, and a `user` event (the
 *   prompt echo, `{type:"user",message:{role:"user",...}}`) restarts the
 *   transcript. The wire names no stop reason, so `truncated` stays
 *   false.
 * - Usage covers the same turn as the answer: a `user` event restarts
 *   the model_call sum with the transcript, so a capture that holds an
 *   earlier turn reports the last turn's answer with the last turn's
 *   usage.
 * - A line that is not a JSON frame fails the answer by the shared rule
 *   (src/stream-frame-lines.ts): a lost frame can be an assistant
 *   segment or a model_call usage event.
 * - No event carries a model id (the model_call usage event and the
 *   result line both omit it; the init frame carries a display name), so
 *   this parser reports none. The adapter reads the served model from the
 *   run's chat record afterwards (src/cursor-chat-record.ts).
 * - Live on 2026-12-13 (2026.12.10) no run printed a model_call event,
 *   and the result line's usage was the whole turn's: a run of four model
 *   requests reported 99919 tokens, the sum of the four counts its chat
 *   record holds (24891, 24958, 25025, 25045).
 */
/** The field cursor's --result-json envelope spells its answer text with;
 * the harness's own result object names it `result`. */
export const CURSOR_ANSWER_FIELD = "result";

export interface CursorEnvelopeInfo {
  /** The complete answer: every assistant segment, a blank line between
   * two (the result line's own text when the stream carried none). */
  answer: string | null;
  /** The result line's own `result`: cursor's glued text. */
  harnessAnswer: string | null;
  transcript: AnswerTranscript;
  usage: ResultUsageBlock;
  sessionId: string | null;
  /** The result line's subtype, when a line arrived. */
  subtype: string | null;
  isError: boolean;
  /** What is wrong with the result's verdict fields, else null (common.ts). */
  verdictDefect: string | null;
  /** The type of the first frame after the result line that is not a
   * `user` frame (which starts the next turn), else null. Such a frame
   * fails the answer: the result line must be the turn's last frame. */
  trailingFrame: string | null;
  /** The 1-based number of the first line that is not a frame, else null. */
  malformedLine: number | null;
}

/** One model_call usage event's wire object: the mapper `$`'s output —
 * camelCase, inputTokens NET of the cache counters. */
function cursorUsageEvent(usage: unknown): ResultUsageBlock {
  return typeof usage !== "object" || usage === null ? emptyUsage() : normalizeCursorUsage(usage as Record<string, unknown>);
}

/** Maps one cursor usage object (result line or model_call event) onto the
 * ledger block: input is the wire's NET inputTokens, cached is the sum of
 * the two cache counters, total folds all three. */
export function normalizeCursorUsage(wire: Record<string, unknown>): ResultUsageBlock {
  const usage = emptyUsage();
  const input = reportedTokenCount(wire.inputTokens);
  const output = reportedTokenCount(wire.outputTokens);
  const read = reportedTokenCount(wire.cacheReadTokens);
  const write = reportedTokenCount(wire.cacheWriteTokens);
  usage.input_tokens = input;
  usage.output_tokens = output;
  usage.cached_input_tokens = read === null || write === null ? null : safeTokenSum(read, write);
  // An overflowed cache sum is not an unreported field: marked, so a
  // session fold never revives it with a later turn's count.
  if (read !== null && write !== null && usage.cached_input_tokens === null) markOverflowed(usage, ["cached_input_tokens"]);
  if (input !== null && output !== null && usage.cached_input_tokens !== null) {
    usage.total_tokens = safeTokenSum(input, output, usage.cached_input_tokens);
  }
  return usage;
}

/** Sums a field across the run's model_call events: the result line's
 * usage is the LAST call's object, so multi-call runs need the event sum. */
function sumUsages(events: ResultUsageBlock[]): ResultUsageBlock {
  const usage = emptyUsage();
  const field = (pick: (block: ResultUsageBlock) => number | null): number | null => {
    const counts = events.map(pick);
    return counts.every((count): count is number => count !== null) ? safeTokenSum(...counts) : null;
  };
  for (const name of TOKEN_FIELDS) {
    usage[name] = field((block) => block[name]);
    // Lost to overflow, in one event or in this sum: marked, never read as unreported.
    const lost = events.some((block) => overflowedFields(block).includes(name)) ||
      (usage[name] === null && events.length > 0 && events.every((block) => block[name] !== null));
    if (lost) { usage[name] = null; markOverflowed(usage, [name]); }
  }
  usage.total_tokens = field((block) => block.total_tokens);
  return usage;
}

export function parseCursorResultEnvelope(stdout: string): CursorEnvelopeInfo | null {
  let last: Record<string, unknown> | null = null;
  let trailingFrame: string | null = null;
  let sessionId: string | null = null;
  let usageEvents: ResultUsageBlock[] = [];
  const collector = new AnswerCollector();
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let parsed: unknown;
    // Not a frame: malformedFrameLine below decides whether it fails the answer.
    try { parsed = JSON.parse(trimmed); } catch { continue; }
    if (typeof parsed !== "object" || parsed === null) continue;
    const event = parsed as Record<string, unknown>;
    if (sessionId === null && typeof event.session_id === "string") {
      sessionId = event.session_id;
    }
    if (last !== null && event.type !== "user") {
      // The result line ends a turn (the writer prints it last, and no
      // fixture carries a frame after it). A later frame is not read: its
      // text and usage are outside the result line's verdict.
      trailingFrame ??= typeof event.type === "string" ? event.type : "untyped";
      continue;
    }
    if (event.type === "user") { collector.userTurn(); last = null; usageEvents = []; }
    // A tool call ends the open message; the text after it (none, when the
    // run ended on the call) is the next message.
    else if (event.type === "tool_call") { collector.close(); collector.text(""); }
    else if (event.type === "assistant") {
      const content = (event.message as { content?: unknown } | undefined)?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block !== null && typeof block === "object" && (block as { type?: unknown }).type === "text" &&
              typeof (block as { text?: unknown }).text === "string") {
            collector.text((block as { text: string }).text);
          }
        }
      }
    }
    if (event.type === "usage" && event.subtype === "model_call") {
      usageEvents.push(cursorUsageEvent(event.usage));
    }
    if (event.type === "result") {
      last = event;
      if (typeof event.session_id === "string") sessionId = event.session_id;
    }
  }
  if (last === null) return null;
  const usage = usageEvents.length > 0
    ? sumUsages(usageEvents)
    : typeof last.usage === "object" && last.usage !== null
      ? normalizeCursorUsage(last.usage as Record<string, unknown>)
      : emptyUsage();
  const harnessAnswer = typeof last.result === "string" ? last.result : null;
  const transcript = collector.transcript();
  return {
    answer: completeAnswer(transcript, harnessAnswer),
    harnessAnswer,
    transcript,
    usage,
    sessionId,
    subtype: typeof last.subtype === "string" ? last.subtype : null,
    isError: last.is_error === true,
    verdictDefect: verdictFieldsDefect(last),
    trailingFrame,
    malformedLine: malformedFrameLine(stdout),
  };
}

/** The failure a parsed result line or the frames after it report, else null. */
export function cursorStreamFailure(parsed: CursorEnvelopeInfo): string | null {
  return parsed.isError ? "an error result (is_error)"
    : parsed.verdictDefect !== null ? parsed.verdictDefect
    : parsed.subtype !== null && parsed.subtype !== "success" ? `a ${parsed.subtype} result`
    : parsed.trailingFrame !== null ? `a ${parsed.trailingFrame} frame after its result line`
    : parsed.malformedLine !== null ? `a malformed stream (${malformedFrameText(parsed.malformedLine)})` : null;
}

/**
 * Finishes a `--result-json` run for cursor: the envelope re-emits the
 * harness's own result object — the answer under its native `result`
 * field, the usage, the session id — plus the codemux block. Stdout with
 * no result line breaks the contract the launch made (it ran with the
 * stream-json wire, and cursor prints no result line exactly when the run
 * failed), so the run fails loudly rather than passing the harness's
 * stderr through as a reply. A result line whose is_error is true or whose
 * subtype is not "success" fails the same way: the structured report is
 * read, not the process exit trusted.
 */
export function cursorResult(result: RunResult, request: RunRequest): RunResult {
  const agent = "cursor" as const;
  const parsed = parseCursorResultEnvelope(result.stdout);
  if (parsed === null) {
    return {
      ...result,
      stderr: appendDiagnostic(
        result.stderr,
        `codemux: ${agent} printed no result line, ` +
          "so this --result-json run carries no codemux block"
      ),
      exitCode: result.exitCode === 0 ? 1 : result.exitCode,
      success: false,
    };
  }
  const failure = cursorStreamFailure(parsed) ??
    (parsed.answer === null || parsed.answer.trim() === "" ? "no result text" : null);
  const block: CodemuxResultBlock = {
    agent,
    labels: request.labels ?? null,
    model_alias: request.modelAlias ?? null,
    model: request.model ?? null,
    served_model: null,
    usage: parsed.usage,
    session_id: parsed.sessionId,
    recording: null,
    failure_code: failure !== null ? "harness-error" : null,
    ...answerBlockFields(parsed.transcript, parsed.harnessAnswer),
  };
  const envelope = `${JSON.stringify({
    [CURSOR_ANSWER_FIELD]: parsed.answer ?? "",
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
      stdout: envelope,
      usage: parsed.usage,
      servedModel: null,
    },
    parsed.usage,
    null
  );
}
