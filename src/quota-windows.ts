// Which usage windows the quota gate (src/quota-gate.ts) reads, and which
// of them count as weekly. Split from quota-gate.ts at the 500-line cap.
import type { UsageWindow } from "./usage-protocol.js";

// Windows whose kind matches this do not bound model calls (per-window
// MCP budgets); they never gate or warn. Whole words only: "unscoped" is
// a binding kind and must not match (review round 7, edges). `scoped`
// windows are pools like any other (Claude's Fable allowance,
// `claude-weekly-scoped-fable`, is a real budget): they warn below the
// ceiling (audit round 2, B7).
export const NON_BINDING_WINDOW_KIND = /\bmcp\b/i;
const WEEKLY_WINDOW_MINUTES = 10_080;
// A provider reporting a week may round or drift (a 10_079-minute window
// is still a week), so the weekly floor carries an hour of tolerance
// (review round 14, edges 8).
const WEEKLY_WINDOW_TOLERANCE_MINUTES = 60;

// Weekly means a span of one week within an hour of provider rounding, or
// a kind that names a week. A longer span (a monthly cap) is not weekly:
// the weekly warning is about the weekly budget only (review round 14,
// contracts 5). The kind test is word-bounded: "biweekly" and "weekday"
// name other cadences (round 20, minor 12). Exported for the doctor row's
// usage summary, which renders its "week N% used" line with this same
// predicate (round 381: a weekly-by-span pool such as cursor-grok-bot
// never matched the name test alone).
export const isWeekly = (window: UsageWindow): boolean =>
  (window.windowMinutes === null || window.windowMinutes <= WEEKLY_WINDOW_MINUTES + WEEKLY_WINDOW_TOLERANCE_MINUTES) &&
  ((window.windowMinutes !== null &&
    Math.abs(window.windowMinutes - WEEKLY_WINDOW_MINUTES) <= WEEKLY_WINDOW_TOLERANCE_MINUTES) ||
  /\bweek(ly)?\b/i.test(window.kind));

// Weekly by span alone, without reading the name: the refusal rule trusts
// the measurement, not the provider's wording. agy's weekly pool is
// kind-named (`antigravity-quota-summary-3p-weekly`) and cursor's Grok
// pool is `cursor-grok-bot`; neither is `secondary`, so neither refuses a
// launch on its own (audit round 2, B1).
export const weeklyBySpan = (window: UsageWindow): boolean =>
  window.windowMinutes !== null &&
  Math.abs(window.windowMinutes - WEEKLY_WINDOW_MINUTES) <= WEEKLY_WINDOW_TOLERANCE_MINUTES;
