/**
 * The spend limit of a Qwen Code run on a Qwen OAuth login, from the usage
 * Qwen prints on its stream-json output (src/stream-spend.ts).
 *
 * A Qwen OAuth login names no base URL (the endpoint comes with the
 * token), so no provider meter stands in front of it
 * (src/own-route-qwen.ts). The watch does not depend on the endpoint: it
 * serves every Qwen login that has no route for a meter (a login type
 * other than openai, settings that name more than one endpoint), which is
 * how it was run against a stand-in. Read in Qwen Code 0.24.0 on
 * 2026-12-24:
 *
 * - `~/.qwen/usage_record.jsonl` holds one line per session, written when
 *   the session ends (its `timestamp` is `startTime + durationMs`), so it
 *   cannot stop a run.
 * - `~/.qwen/usage/token-usage-<month>.jsonl` holds one line per model
 *   response, written without waiting for the write and only with usage
 *   statistics on; a request with an internal prompt id is left out
 *   (`recordTokenUsageFromApiResponseBestEffort`, chunk-G3PBYAGM.js). It
 *   is not complete, so the limit does not read it.
 * - The stream: an assistant message of the main agent carries `usage`
 *   (`input_tokens`, which includes the cached input, `output_tokens`,
 *   `cache_read_input_tokens`, `total_tokens`), set when the request
 *   finishes (`createUsage`, chunk-6XRR4RYH.js). A request whose answer has
 *   more than one block type prints one message per type, and only the
 *   last one carries the counts; the earlier ones carry zeros. A
 *   subagent's messages always carry zeros. The closing result message
 *   carries the sum over every request of the session, the subagents' and
 *   the internal ones included (`computeUsageFromMetrics`).
 *
 * So the watch counts each main-agent message with counts as one request,
 * and fails closed (`budget-unpriced`) where the stream does not show a
 * request's tokens: a subagent's message, a request whose messages all
 * carry zeros (seen at the next tool result or at the result message), an
 * assistant line that cannot be read, and a result message whose sum is
 * above what the messages count.
 *
 * `message.model` is the model Qwen is configured with, not a field of the
 * provider's response, so it prices a request and is not a served model.
 */
import type { ModelPrice } from "../complete/prices.js";
import type { StdoutSink } from "../process-runner.js";
import { reportedTokenCount } from "../result-envelope/common.js";
import { assertStreamSpendBudget, StreamSpendSink, StreamSpendWatch, type StreamSpendParser } from "../stream-spend.js";
import type { RunRequest } from "../types.js";
import { refusedAsUnproven, unprovenNotice } from "../unproven-carriers.js";

export const QWEN_RECORD_BUDGET_CELL = "run.max-budget-usd.own-login" as const;
const EVENTS = "the usage of Qwen's stream-json messages";

/** Whether the OAuth-login limit may be tried: the carrier has no live run on a Qwen OAuth login yet (src/unproven-carriers.ts). */
export function qwenRecordBudgetTried(): boolean {
  return !refusedAsUnproven(QWEN_RECORD_BUDGET_CELL, "qwen");
}

/** Refuses, before any state is written, a limit the watch cannot keep. */
export function assertQwenRecordBudget(request: RunRequest, stated: ModelPrice | null): void {
  assertStreamSpendBudget("qwen", EVENTS, request, stated);
}

type Json = Record<string, unknown>;
const record = (value: unknown): Json | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : null;

/** Reads Qwen's stream-json lines for the watch. */
export class QwenSpendParser implements StreamSpendParser {
  /** The main agent's assistant messages since the last tool result, and whether one of them carried counts. */
  private open = 0;
  private counted = false;
  private input = 0;
  private output = 0;

  constructor(private readonly watch: StreamSpendWatch) {}

  wanted(head: string): boolean {
    return head.startsWith('{"type":"assistant"') || head.startsWith('{"type":"result"');
  }

  line(text: string, whole: boolean): void {
    if (text.startsWith('{"type":"user"')) {
      // A tool result of the main agent ends the request before it. The line is given by its first bytes, which hold this field.
      if (text.includes('"parent_tool_use_id":null')) this.endRequest();
      return;
    }
    if (!this.wanted(text)) return;
    let message: Json | null = null;
    if (whole) { try { message = record(JSON.parse(text)); } catch { /* reported below */ } }
    if (message === null) { this.watch.fail("a message line codemux could not read"); return; }
    if (message.type === "result") { this.result(message); return; }
    if (message.parent_tool_use_id !== null && message.parent_tool_use_id !== undefined) {
      this.watch.fail("a subagent's model request, which Qwen's stream carries without token counts");
      return;
    }
    const inner = record(message.message), usage = record(inner?.usage);
    const input = reportedTokenCount(usage?.input_tokens), output = reportedTokenCount(usage?.output_tokens);
    const cached = usage?.cache_read_input_tokens === undefined ? 0 : reportedTokenCount(usage.cache_read_input_tokens);
    const total = usage?.total_tokens === undefined ? null : reportedTokenCount(usage.total_tokens);
    if (input === null || output === null || cached === null || (usage?.total_tokens !== undefined && total === null)) {
      this.watch.fail("an assistant message without readable token counts");
      return;
    }
    this.open++;
    if (input === 0 && output === 0) return; // an earlier message of a request, or a request without counts: endRequest tells them apart
    this.counted = true;
    this.input += input; this.output += output;
    const model = typeof inner?.model === "string" && inner.model.trim() !== "" ? inner.model : null;
    // The total counts tokens the output count may leave out (thinking): the larger figure is priced.
    this.watch.count({ model, input, output: total !== null && total - input > output ? total - input : output, cacheRead: cached, cacheWrite: 0 });
  }

  private endRequest(): void {
    if (this.open > 0 && !this.counted) this.watch.fail("a model request whose messages carry no token count");
    this.open = 0; this.counted = false;
  }

  private result(message: Json): void {
    this.endRequest();
    const usage = record(message.usage);
    const input = reportedTokenCount(usage?.input_tokens), output = reportedTokenCount(usage?.output_tokens);
    if (input === null || output === null) { this.watch.fail("a result message without readable token counts"); return; }
    if (input > this.input || output > this.output) {
      this.watch.fail(`${input} input and ${output} output tokens in its result message where its assistant messages count ${this.input} and ${this.output} ` +
        "(a subagent's or an internal request)");
    }
  }
}

/** The watch of an OAuth-login run under a limit and the sink that feeds it. A tried launch says on stderr that the carrier has no live proof. */
export function qwenSpendSink(request: RunRequest & { maxBudgetUsd: number }, stated: ModelPrice | null, inner: StdoutSink): StreamSpendSink {
  console.error(unprovenNotice(QWEN_RECORD_BUDGET_CELL, "qwen"));
  const watch = new StreamSpendWatch("qwen", "Qwen Code", request.maxBudgetUsd, stated);
  return new StreamSpendSink(inner, request.prompt, watch, new QwenSpendParser(watch));
}
