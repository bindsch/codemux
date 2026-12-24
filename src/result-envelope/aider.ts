import { answerBlockFields } from "../answer-complete.js";
import type { CodemuxResultBlock, ResultUsageBlock, RunRequest, RunResult } from "../types.js";
import { appendDiagnostic, boundResultEnvelope, emptyUsage, markOverflowed, reportedCount, reportedTokenCount, safeTokenSum } from "./common.js";

/** Aider 0.86.2 analytics.py writes local JSONL even with --no-analytics.
 * message_send carries native output counts under --no-stream and a running
 * total_cost. Cache counts and the provider response model are omitted.
 * A zero cost can mean absent pricing in base_coder.py, so it stays unknown.
 * If a provider omits usage, Aider estimates counts without marking them. */
export function parseAiderAnalytics(text: string): {
  usage: ResultUsageBlock;
  servedModel: null;
} {
  const usage = emptyUsage();
  let output: number | null = 0;
  let sawMessage = false;
  let previousCost = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let event: unknown;
    try { event = JSON.parse(line); } catch { return { usage: emptyUsage(), servedModel: null }; }
    if (typeof event !== "object" || event === null || Array.isArray(event)) continue;
    const frame = event as Record<string, unknown>;
    if (frame.event !== "message_send") continue;
    if (typeof frame.properties !== "object" || frame.properties === null || Array.isArray(frame.properties)) {
      return { usage: emptyUsage(), servedModel: null };
    }
    sawMessage = true;
    const values = frame.properties as Record<string, unknown>;
    const count = reportedTokenCount(values.completion_tokens);
    if (output === null || count === null) output = null;
    else {
      output = safeTokenSum(output, count);
      if (output === null) markOverflowed(usage, ["output_tokens"]);
    }
    const cost = reportedCount(values.total_cost);
    if (cost === null || cost < previousCost) return { usage: emptyUsage(), servedModel: null };
    previousCost = cost;
    usage.cost_usd = cost > 0 ? cost : null;
  }
  if (sawMessage) usage.output_tokens = output;
  return { usage, servedModel: null };
}

/** Whether aider reported an output-length stop (lane AN1). Aider 0.86.2
 * has no structured stream: its plain stdout is the whole transcript, every
 * assistant response in order, which already is the complete answer. A
 * length stop raises FinishReasonLength (base_coder.py:1898, 1911); without
 * prefill support the run ends in show_exhausted_error, whose report line
 * is `Model <name> has hit a token limit!` (base_coder.py:1654). */
export function aiderReportedLengthStop(text: string): boolean {
  return /^Model .+ has hit a token limit!$/mu.test(text);
}

/** The answer field of an Aider result envelope. */
export const AIDER_ANSWER_FIELD = "reply";

/**
 * The result envelope of an Aider run. Aider 0.86.2 has no JSON output
 * mode, so codemux builds the envelope itself, as it does for Codex and
 * OpenCode: the answer is the reply read from the run's private chat
 * history (never the terminal transcript, which carries Aider's banner
 * and token summary), and the usage is what Aider's own analytics file
 * reported. Aider names no served model; on an override run the provider
 * meter supplies it. An empty or unreadable reply fails the run: a
 * transcript is not an answer.
 */
export function aiderResult(result: RunResult, request: RunRequest, reply: string, truncated: boolean, recording: string | null = null): RunResult {
  const agent = "aider" as const;
  const usage = result.usage ?? emptyUsage();
  const failure = !result.success || result.exitCode !== 0 || reply.trim() === "" ? "harness-error" : null;
  const block: CodemuxResultBlock = {
    agent,
    labels: request.labels ?? null,
    model_alias: request.modelAlias ?? null,
    model: request.model ?? null,
    served_model: result.servedModel ?? null,
    usage,
    session_id: null,
    recording,
    failure_code: failure,
    ...answerBlockFields({ messages: reply === "" ? [] : [reply], truncated }, reply === "" ? null : reply),
  };
  const envelope = `${JSON.stringify({ [AIDER_ANSWER_FIELD]: reply, usage, codemux: block })}\n`;
  const silent = failure !== null && result.success && result.exitCode === 0;
  return boundResultEnvelope(agent, {
    ...result,
    stdout: envelope,
    usage,
    ...(silent ? {
      success: false,
      exitCode: 1,
      stderr: appendDiagnostic(result.stderr, "codemux: aider wrote no reply to its chat history, so this --result-json run fails even though the harness exited 0"),
    } : {}),
  }, usage, result.servedModel ?? null);
}
