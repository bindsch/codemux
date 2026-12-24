/**
 * The spend limit of a Gemini CLI run on a login that has no endpoint for
 * codemux's provider meter (a Google account login first), from Gemini's
 * own chat record of the run and the statistics of its closing event.
 *
 * A Google account login sends its requests to the Code Assist service
 * with the account's token, so no meter stands in front of it
 * (src/own-route-gemini.ts). Read in Gemini CLI 0.60.0 on 2026-12-24:
 *
 * - The stream-json output carries token counts only in its closing
 *   `result` event (`stats`, per model: `input_tokens` is the whole
 *   prompt, `cached` the cached part of it, `output_tokens` the answer,
 *   `total_tokens` everything, thinking included). It covers every request
 *   of the process, and it comes when the run is over.
 * - The chat record `<home>/.gemini/tmp/<project>/chats/session-<time>-<id>.jsonl`
 *   gains one line per message while the run lives, each written before
 *   Gemini goes on (`appendRecord` uses `appendFileSync`,
 *   chunk-VCAJDPDX.js:286474). The message of a model answer has the type
 *   `gemini` and carries `tokens` (`input`, `output`, `cached`, `thoughts`,
 *   `tool`, `total`) and `model`. Gemini writes it when the answer is
 *   complete and before it runs the answer's tool calls
 *   (`recordMessageTokens`, then `recordMessage`, chunk-VCAJDPDX.js:334649).
 *   A message can be written again under the same id, with its tool calls
 *   added. A run against a stand-in showed the first request's line on
 *   disk while the second request was still waiting for its answer.
 * - Local telemetry (`GEMINI_TELEMETRY_OUTFILE`) holds one event per
 *   request of every kind, and is written in batches every five seconds
 *   (`BatchLogRecordProcessor`), so it is not read for the limit.
 *
 * With --max-budget-usd the run's sink reads the chat records that appear
 * after the launch began, four times a second, prices each recorded answer and
 * stops Gemini once the sum reaches the limit. The limit is checked
 * between model requests: the request that crosses it is already made, and
 * a request sent before the next reading is in flight when Gemini stops.
 *
 * The chat record holds the requests of the conversation only. A request
 * Gemini makes beside it (the model router of an automatic model choice, a
 * subagent, a summary) shows in the closing statistics alone. When the run
 * ends, the tokens the statistics count above the record are priced by
 * model and added, and the limit is judged on that sum: such a request
 * counts toward the limit, and it cannot stop the run before it ends.
 *
 * The limit fails closed (`budget-unpriced`): on a recorded answer without
 * token counts, a model without a price, a record that stays unreadable,
 * a closing event without readable statistics, and a run that answered
 * while its record holds no request.
 *
 * Another Gemini process that starts a chat under the same home meanwhile
 * counts too, so the limit errs toward stopping early. A --result-json
 * run has a home of its own.
 */
import { lstatSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ModelPrice } from "../complete/prices.js";
import { readUtf8FileBounded } from "../file-io.js";
import type { StdoutSink } from "../process-runner.js";
import { reportedTokenCount } from "../result-envelope/common.js";
import { errorText, UnreadableRecord } from "../spend-record-unreadable.js";
import { assertStreamSpendBudget, RecordSpendSink, StreamSpendWatch, type SpendRecordReader } from "../stream-spend.js";
import type { RunRequest } from "../types.js";
import { refusedAsUnproven, unprovenNotice } from "../unproven-carriers.js";

export const GEMINI_RECORD_BUDGET_CELL = "run.max-budget-usd.own-login" as const;
const EVENTS = "the token counts of Gemini's chat record";
const MAX_ENTRIES = 10_000;
export const MAX_GEMINI_CHAT_RECORD_BYTES = 64 * 1024 * 1024;

/** Whether the limit may be tried: the carrier has no live run on a Google account login yet (src/unproven-carriers.ts). */
export function geminiRecordBudgetTried(): boolean {
  return !refusedAsUnproven(GEMINI_RECORD_BUDGET_CELL, "gemini");
}

/** Refuses, before any state is written, a limit the watch cannot keep. */
export function assertGeminiRecordBudget(request: RunRequest, stated: ModelPrice | null): void {
  assertStreamSpendBudget("gemini", EVENTS, request, stated);
}

type Json = Record<string, unknown>;
const record = (value: unknown): Json | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : null;

function entries(path: string, directories: boolean): string[] {
  try {
    return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory() === directories)
      .slice(0, MAX_ENTRIES).map((entry) => entry.name);
  } catch { return []; }
}

/** The chat records under these Gemini temp roots, `<root>/<project>/chats/session-*.jsonl`. A link of that name is listed, and its reading fails. */
export function geminiChatRecords(roots: readonly string[]): string[] {
  const found: string[] = [];
  for (const root of roots) {
    for (const project of entries(root, true)) {
      const chats = join(root, project, "chats");
      for (const name of entries(chats, false)) {
        if (name.startsWith("session-") && name.endsWith(".jsonl")) found.push(join(chats, name));
      }
    }
  }
  return found;
}

interface Counts { input: number; output: number; cached: number }

/** The tokens a count block prices: the whole prompt, its cached part, and
 * as output whatever the total holds above the prompt (thinking and tool
 * tokens) when that is more than the answer. */
function priced(input: number | null, output: number | null, cached: number | null, total: number | null): Counts | null {
  if (input === null || output === null || cached === null || total === null) return null;
  return { input, output: Math.max(output, total - input), cached };
}

/** Reads the chat records of one run for the watch, and its closing event. */
export class GeminiSpendParser implements SpendRecordReader {
  private readonly before: Set<string>;
  private readonly counted = new Set<string>();
  private readonly sizes = new Map<string, number>();
  private readonly byModel = new Map<string, Counts>();
  private readonly unreadable: UnreadableRecord;

  /** `roots` are the temp directories Gemini may write this run's record under. The records there now are not the run's. */
  constructor(private readonly watch: StreamSpendWatch, private readonly roots: readonly string[], graceMs?: number) {
    this.before = new Set(geminiChatRecords(roots));
    this.unreadable = new UnreadableRecord(graceMs);
  }

  /** The records that appeared after the launch began. */
  records(): string[] { return geminiChatRecords(this.roots).filter((path) => !this.before.has(path)); }

  /** One reading of the records that changed. A record that cannot be read
   * is read again on the next reading; one that stays unreadable for the
   * grace time, or is unreadable at the `last` reading, fails the limit
   * (src/spend-record-unreadable.ts). */
  read(last = false): void {
    let reason: string | null = null;
    for (const path of this.records()) {
      const size = statSync(path, { throwIfNoEntry: false })?.size;
      if (size === undefined || (size === this.sizes.get(path) && !this.unreadable.pending)) continue;
      let text: string;
      try { text = readUtf8FileBounded(path, { maxBytes: MAX_GEMINI_CHAT_RECORD_BYTES, label: "Gemini's chat record", noFollow: true }); }
      catch (error) {
        if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) reason ??= errorText(error);
        continue;
      }
      this.sizes.set(path, size);
      for (const line of text.split("\n")) this.recordLine(line);
    }
    if (this.unreadable.note(reason) || (last && reason !== null)) this.watch.fail(`a chat record codemux could not read (${reason})`);
  }

  /** One line of a chat record. A line Gemini has not finished writing is not valid JSON and is left for the next reading. */
  private recordLine(line: string): void {
    if (!line.startsWith('{"id":') || !line.includes('"type":"gemini"')) return;
    let message: Json | null;
    try { message = record(JSON.parse(line)); } catch { return; }
    if (message === null || message.type !== "gemini" || typeof message.id !== "string" || this.counted.has(message.id)) return;
    this.counted.add(message.id);
    const tokens = record(message.tokens);
    if (tokens === null) { this.watch.fail("a model answer whose record carries no token counts"); return; }
    const counts = priced(reportedTokenCount(tokens.input), reportedTokenCount(tokens.output), reportedTokenCount(tokens.cached), reportedTokenCount(tokens.total));
    if (counts === null) { this.watch.fail("a model answer whose record lacks a token count"); return; }
    const model = typeof message.model === "string" && message.model.trim() !== "" ? message.model : null;
    this.watch.count({ model, input: counts.input, output: counts.output, cacheRead: counts.cached, cacheWrite: 0 });
    const sum = this.byModel.get(model ?? "") ?? { input: 0, output: 0, cached: 0 };
    this.byModel.set(model ?? "", { input: sum.input + counts.input, output: sum.output + counts.output, cached: sum.cached + counts.cached });
  }

  wanted(head: string): boolean { return head.startsWith('{"type":"result"'); }

  line(text: string, whole: boolean): void {
    if (!this.wanted(text)) return;
    let event: Json | null = null;
    if (whole) { try { event = record(JSON.parse(text)); } catch { /* reported below */ } }
    this.watch.ended = true;
    this.read(true);
    const models = record(record(event?.stats)?.models);
    if (models === null) { this.watch.fail("a closing event without readable statistics"); return; }
    // What the statistics count above the record was spent beside the conversation: it is priced by model and added.
    // A record line that names no model was counted under "". The statistics name every model, so those counts are
    // taken off the models that have them to spare; before, the statistics counted them a second time (review a34).
    const unnamed = { ...(this.byModel.get("") ?? { input: 0, output: 0, cached: 0 }) };
    const spare = (left: number, field: "input" | "output" | "cached"): number => {
      const taken = Math.min(left, unnamed[field]);
      unnamed[field] -= taken;
      return left - taken;
    };
    for (const [model, value] of Object.entries(models)) {
      const stats = record(value);
      const total = priced(reportedTokenCount(stats?.input_tokens), reportedTokenCount(stats?.output_tokens), reportedTokenCount(stats?.cached), reportedTokenCount(stats?.total_tokens));
      if (total === null) { this.watch.fail("a closing event without readable token counts"); return; }
      const seen = this.byModel.get(model) ?? { input: 0, output: 0, cached: 0 };
      const input = spare(Math.max(0, total.input - seen.input), "input"), output = spare(Math.max(0, total.output - seen.output), "output");
      const cached = spare(Math.max(0, total.cached - seen.cached), "cached");
      if (input === 0 && output === 0) continue;
      this.watch.count({ model, input, output, cacheRead: Math.min(input, cached), cacheWrite: 0 }, false);
    }
  }
}

/** The run's sink with the chat records read beside it (src/stream-spend.ts). */
export class GeminiSpendSink extends RecordSpendSink {}

/** The watch of a run under a limit and the sink that feeds it. A tried launch says on stderr that the carrier has no live proof. */
export function geminiSpendSink(request: RunRequest & { maxBudgetUsd: number }, stated: ModelPrice | null, inner: StdoutSink, roots: readonly string[]): GeminiSpendSink {
  console.error(unprovenNotice(GEMINI_RECORD_BUDGET_CELL, "gemini"));
  const watch = new StreamSpendWatch("gemini", "Gemini CLI", request.maxBudgetUsd, stated);
  return new GeminiSpendSink(inner, request.prompt, watch, new GeminiSpendParser(watch, roots));
}
