/**
 * The spend limit of a Droid run on a login that has no endpoint for
 * codemux's provider meter (a Factory login with a Factory model first),
 * from the token totals Droid keeps for the run's session.
 *
 * A Factory model's requests go to Factory's service with the login's
 * token, so no meter stands in front of them (src/own-route-droid.ts).
 * Read in Droid 0.221.0 on 2026-12-24:
 *
 * - The stream-json output carries token counts only in its closing
 *   `completion` event (`usage`), when the run is over. Its first line
 *   names the session (`session_id`).
 * - The session record `<home>/.factory/sessions/<directory>/<session>.jsonl`
 *   holds the messages without token counts.
 * - The session's settings file beside it, `<session>.settings.json`,
 *   holds `model` and the totals of the session so far: `tokenUsage`
 *   (`inputTokens`, `outputTokens`, `cacheCreationTokens`,
 *   `cacheReadTokens`, `thinkingTokens`, `factoryCredits`) and
 *   `inclusiveTokenUsage`, which adds the sessions of subagents. Droid
 *   rewrites the file after each model answer: a run against a stand-in
 *   showed the first request's totals on disk while the second request
 *   was still waiting for its answer.
 *
 * With --max-budget-usd the sink below reads that file every POLL_MS,
 * prices what the totals gained since the last reading and stops Droid
 * once the sum reaches the limit. The limit is checked between model
 * requests: the request that crosses it is already made, and a request
 * sent before the next reading is in flight when Droid stops. When the run
 * ends, tokens the closing event counts above the file are priced and
 * added.
 *
 * The totals are sums, not requests. `requests` in the result counts the
 * readings that showed new tokens, which is at most the number of model
 * requests. A request whose answer carried no usage adds nothing to the
 * totals, so the file cannot show it; only a run whose totals stay at zero
 * is caught. Every token is priced at the price of the session's model:
 * a subagent on another model is priced at the wrong rate without a stated
 * price. The five counts are priced as separate amounts (input, output and
 * thinking as output, cache read, cache creation); where Droid's
 * `outputTokens` already holds the thinking tokens, the sum errs high.
 *
 * The limit fails closed (`budget-unpriced`): on a settings file without
 * readable totals, a model without a price, a file that stays unreadable,
 * a closing event without readable counts, and a run that answered while
 * its totals show no token.
 */
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { ModelPrice } from "../complete/prices.js";
import { readUtf8FileBounded } from "../file-io.js";
import type { StdoutSink } from "../process-runner.js";
import { reportedTokenCount } from "../result-envelope/common.js";
import { errorText, UnreadableRecord } from "../spend-record-unreadable.js";
import { assertStreamSpendBudget, RecordSpendSink, StreamSpendWatch, type SpendRecordReader } from "../stream-spend.js";
import type { RunRequest } from "../types.js";
import { refusedAsUnproven, unprovenNotice } from "../unproven-carriers.js";

export const DROID_RECORD_BUDGET_CELL = "run.max-budget-usd.own-login" as const;
const EVENTS = "the token totals of Droid's session";
const MAX_SETTINGS_BYTES = 1024 * 1024;
const MAX_ENTRIES = 10_000;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Whether the limit may be tried: the carrier has no live run on a Factory login yet (src/unproven-carriers.ts). */
export function droidRecordBudgetTried(): boolean {
  return !refusedAsUnproven(DROID_RECORD_BUDGET_CELL, "droid");
}

/** Refuses, before any state is written, a limit the watch cannot keep. */
export function assertDroidRecordBudget(request: RunRequest, stated: ModelPrice | null): void {
  assertStreamSpendBudget("droid", EVENTS, request, stated);
}

type Json = Record<string, unknown>;
const record = (value: unknown): Json | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : null;

interface Totals { input: number; output: number; read: number; write: number; thinking: number }
const ZERO: Totals = { input: 0, output: 0, read: 0, write: 0, thinking: 0 };
const FIELDS = ["input", "output", "read", "write", "thinking"] as const;

/** The totals of one block of a session settings file; null when the block is not readable counts. */
function blockTotals(block: unknown): Totals | null {
  const counts = record(block);
  const read = (key: string): number | null => counts?.[key] === undefined ? 0 : reportedTokenCount(counts[key]);
  const input = reportedTokenCount(counts?.inputTokens), output = reportedTokenCount(counts?.outputTokens);
  const cacheRead = read("cacheReadTokens"), write = read("cacheCreationTokens"), thinking = read("thinkingTokens");
  return input === null || output === null || cacheRead === null || write === null || thinking === null ? null
    : { input, output, read: cacheRead, write, thinking };
}

const larger = (a: Totals, b: Totals): Totals =>
  ({ input: Math.max(a.input, b.input), output: Math.max(a.output, b.output), read: Math.max(a.read, b.read), write: Math.max(a.write, b.write), thinking: Math.max(a.thinking, b.thinking) });

/** Reads the session settings file of one run for the watch, and the run's stream for the session and the closing event. */
export class DroidSpendParser implements SpendRecordReader {
  private session: string | null = null;
  private path: string | null = null;
  private model: string | null = null;
  private counted: Totals = ZERO;
  private readonly unreadable: UnreadableRecord;

  /** `roots` are the session directories Droid may write this run's session under. */
  constructor(private readonly watch: StreamSpendWatch, private readonly roots: readonly string[], graceMs?: number) {
    this.unreadable = new UnreadableRecord(graceMs);
  }

  /** The settings file of the run's session, once the stream named the session and Droid wrote the file. */
  private settingsPath(): string | null {
    if (this.path !== null || this.session === null) return this.path;
    const name = `${this.session}.settings.json`;
    for (const root of this.roots) {
      let directories: string[];
      try { directories = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).slice(0, MAX_ENTRIES).map((entry) => entry.name); }
      catch { continue; }
      for (const directory of directories) {
        const path = join(root, directory, name);
        if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) return this.path = path;
      }
    }
    return null;
  }

  /** Prices what `totals` hold above the counted ones. */
  private gain(totals: Totals, listed: boolean): void {
    const gained = { ...ZERO };
    for (const field of FIELDS) gained[field] = Math.max(0, totals[field] - this.counted[field]);
    this.counted = larger(this.counted, totals);
    if (FIELDS.every((field) => gained[field] === 0)) return;
    this.watch.count({ model: this.model, input: gained.input + gained.read + gained.write, output: gained.output + gained.thinking, cacheRead: gained.read, cacheWrite: gained.write }, listed);
  }

  /** One reading of the settings file. Droid rewrites the file, so a
   * reading can find it half written: it is read again on the next
   * reading. A file that stays unreadable for the grace time, or is
   * unreadable at the `last` reading, fails the limit
   * (src/spend-record-unreadable.ts). */
  read(last = false): void {
    const path = this.settingsPath();
    if (path === null) return;
    let reason: string | null = null, settings: Json | null = null;
    try { settings = record(JSON.parse(readUtf8FileBounded(path, { maxBytes: MAX_SETTINGS_BYTES, label: "Droid's session settings file", noFollow: true }))); }
    catch (error) { reason = errorText(error); }
    if (reason === null && settings === null) reason = "it is not a JSON object";
    if (this.unreadable.note(reason) || (last && reason !== null)) this.watch.fail(`a session settings file codemux could not read (${reason})`);
    if (settings === null) return;
    const own = blockTotals(settings.tokenUsage), inclusive = settings.inclusiveTokenUsage === undefined ? own : blockTotals(settings.inclusiveTokenUsage);
    if (own === null || inclusive === null) { this.watch.fail("a session settings file without readable token totals"); return; }
    if (typeof settings.model === "string" && settings.model.trim() !== "") this.model = settings.model;
    this.gain(larger(own, inclusive), true);
  }

  wanted(head: string): boolean { return head.startsWith('{"type":"system"') || head.startsWith('{"type":"completion"'); }

  line(text: string, whole: boolean): void {
    if (!this.wanted(text)) return;
    let event: Json | null = null;
    if (whole) { try { event = record(JSON.parse(text)); } catch { /* reported below */ } }
    if (event?.type === "system") {
      if (this.session === null && typeof event.session_id === "string" && SESSION_ID.test(event.session_id)) this.session = event.session_id;
      return;
    }
    if (text.startsWith('{"type":"system"')) return;
    this.watch.ended = true;
    this.read(true);
    const usage = record(event?.usage);
    const closing = usage === null ? null : blockTotals({ inputTokens: usage.input_tokens, outputTokens: usage.output_tokens,
      cacheReadTokens: usage.cache_read_input_tokens, cacheCreationTokens: usage.cache_creation_input_tokens });
    if (closing === null) { this.watch.fail("a closing event without readable token counts"); return; }
    // What the closing event counts above the file is priced and added. The event holds no thinking count.
    this.gain({ ...closing, thinking: this.counted.thinking }, false);
  }
}

/** The session directories of a run: the login's, and the private home's of a hermetic run. */
export function droidSessionRoots(brandHome: string, privateHome?: string): string[] {
  return [join(brandHome, "sessions"), ...(privateHome === undefined ? [] : [join(privateHome, ".factory", "sessions")])];
}

/** The watch of a run under a limit and the sink that feeds it. A tried launch says on stderr that the carrier has no live proof. */
export function droidSpendSink(request: RunRequest & { maxBudgetUsd: number }, stated: ModelPrice | null, inner: StdoutSink, roots: readonly string[]): RecordSpendSink {
  console.error(unprovenNotice(DROID_RECORD_BUDGET_CELL, "droid"));
  const watch = new StreamSpendWatch("droid", "Droid", request.maxBudgetUsd, stated);
  return new RecordSpendSink(inner, request.prompt, watch, new DroidSpendParser(watch, roots));
}
