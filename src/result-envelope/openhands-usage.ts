/**
 * Token usage of an openhands run, read from the conversation's saved
 * state.
 *
 * OpenHands 1.16.0 (SDK 1.21.0) prints no usage on the `--json` event
 * stream. It keeps the counts in the conversation state and saves that
 * state as `<conversations dir>/<conversation id>/base_state.json`. The
 * file's `stats.usage_to_metrics` maps each LLM usage id (`agent`,
 * `condenser`) to its metrics, whose `accumulated_token_usage` holds
 * `prompt_tokens`, `completion_tokens`, `cache_read_tokens` and
 * `cache_write_tokens` (read live, 2026-12-11). The run names its
 * conversation on the last lines of stdout: `Conversation ID: <32 hex>`
 * (`openhands_cli/entrypoint.py:230-233`).
 *
 * `prompt_tokens` is the provider's whole prompt count, cache included
 * (the SDK copies LiteLLM's normalized usage), so uncached input is the
 * prompt count minus both cache counts. The saved state also holds the
 * run's LLM settings; only the `stats` block is read here.
 */

import { join } from "node:path";
import type { ResultUsageBlock } from "../types.js";
import { readUtf8FileBounded } from "../file-io.js";
import { emptyUsage } from "./common.js";

/** `BASE_STATE` in openhands/sdk/conversation/persistence_const.py. */
export const OPENHANDS_BASE_STATE = "base_state.json";
/** A long conversation's state holds its whole agent, system prompt included. */
const MAX_STATE_BYTES = 64 * 1024 * 1024;
const CONVERSATION_ID_LINE = /^Conversation ID: ([0-9a-f]{32})$/;
const ANSI_SGR = /\u001b\[[0-9;]*m/g;

/** The conversation id the run printed after its events, or null. */
export function openhandsConversationId(stdout: string): string | null {
  const lines = stdout.trimEnd().split("\n").slice(-8);
  for (const line of lines.reverse()) {
    const match = CONVERSATION_ID_LINE.exec(line.replace(ANSI_SGR, "").trim());
    if (match) return match[1]!;
  }
  return null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** The usage block of a saved state's text; every field null when the
 * state reports no complete count. */
export function openhandsUsageFromState(text: string): ResultUsageBlock {
  const usage = emptyUsage();
  let state: unknown;
  try { state = JSON.parse(text); } catch { return usage; }
  const metrics = (state as { stats?: { usage_to_metrics?: unknown } } | null)?.stats?.usage_to_metrics;
  if (typeof metrics !== "object" || metrics === null || Array.isArray(metrics)) return usage;
  let prompt = 0, completion = 0, cached = 0, seen = false;
  for (const entry of Object.values(metrics as Record<string, unknown>)) {
    const tokens = (entry as { accumulated_token_usage?: Record<string, unknown> } | null)?.accumulated_token_usage;
    if (typeof tokens !== "object" || tokens === null) continue;
    const counts = [tokens["prompt_tokens"], tokens["completion_tokens"], tokens["cache_read_tokens"], tokens["cache_write_tokens"]].map(count);
    // One unreadable count leaves the whole block unreported: a sum
    // with a guessed zero would be a fabricated number.
    if (counts.some((value) => value === null)) return emptyUsage();
    prompt += counts[0]!; completion += counts[1]!; cached += counts[2]! + counts[3]!;
    seen = true;
  }
  if (!seen || !Number.isSafeInteger(prompt + completion) || cached > prompt) return usage;
  return { ...usage, input_tokens: prompt - cached, output_tokens: completion, cached_input_tokens: cached, total_tokens: prompt + completion };
}

/** The accumulated usage in the saved state of conversation `id` (dashed
 * or plain hex); null when the state cannot be read or reports no count. */
export function readOpenhandsConversationUsage(id: string, conversationsDir: string): ResultUsageBlock | null {
  const name = id.replaceAll("-", "");
  if (!/^[0-9a-f]{32}$/.test(name)) return null;
  const path = join(conversationsDir, name, OPENHANDS_BASE_STATE);
  try {
    const usage = openhandsUsageFromState(readUtf8FileBounded(path, { maxBytes: MAX_STATE_BYTES, label: path }));
    return usage.total_tokens === null ? null : usage;
  } catch { return null; }
}

/** One turn's usage: the difference between the conversation's
 * accumulated counts after and before the turn. A first turn starts from
 * zero; a resumed turn whose earlier state cannot be read reports nothing,
 * since the accumulated count would overstate the turn. */
export function openhandsTurnUsage(before: ResultUsageBlock | null, after: ResultUsageBlock | null): ResultUsageBlock {
  const usage = emptyUsage();
  if (before === null || after === null) return usage;
  for (const field of ["input_tokens", "output_tokens", "cached_input_tokens", "total_tokens"] as const) {
    const prior = before[field], current = after[field];
    if (prior === null || current === null || current < prior) return emptyUsage();
    usage[field] = current - prior;
  }
  return usage;
}

/** The run's usage: the conversation named on stdout, read from
 * `conversationsDir`. All null when the run named no conversation or the
 * state cannot be read. */
export function readOpenhandsUsage(stdout: string, conversationsDir: string | undefined): ResultUsageBlock {
  const id = conversationsDir === undefined ? null : openhandsConversationId(stdout);
  if (id === null) return emptyUsage();
  const path = join(conversationsDir!, id, OPENHANDS_BASE_STATE);
  try { return openhandsUsageFromState(readUtf8FileBounded(path, { maxBytes: MAX_STATE_BYTES, label: path })); }
  catch { return emptyUsage(); }
}
