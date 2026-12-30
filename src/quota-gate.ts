/**
 * The quota rule: what one usage reading means for a launch. The launch
 * itself reads a stored one (src/launch-quota.ts), the live gate and doctor
 * their own. See docs/quota.md#quota-gate for the decision table. Batch
 * callers get strict behavior from cmx (codemux-workflows).
 */

import { readProviderOverride } from "./provider-override.js";
import type { AgentId, QuotaPolicy } from "./types.js";
import { escapeForTerminal, formatResetTime } from "./usage-protocol.js";
import type { UsageSnapshot, UsageWindow } from "./usage-protocol.js";
import { formatUsagePercent } from "./usage-protocol.js";
import { UsageRefusalError } from "./validation.js";
import { timestampMs } from "./calendar.js";

/** A snapshot older than this is treated as unreadable: the gate warns and
 * proceeds rather than refuse a launch on numbers that predate it. */
const STALE_SNAPSHOT_MS = 10 * 60_000;
/** A snapshot dated more than this far in the FUTURE is unreadable the
 * same way: usagemux stamps the operator's own host clock, so a future
 * date means a skewed or lying clock, and a negative age must not pass
 * the staleness check as fresh (review round 15, edges 5). */
const FUTURE_SNAPSHOT_TOLERANCE_MS = 60_000;
// Windows whose kind matches this do not bound model calls (per-window
// MCP budgets); they never gate or warn. Whole words only: "unscoped" is
// a binding kind and must not match (review round 7, edges). `scoped`
// windows are pools like any other (Claude's Fable allowance,
// `claude-weekly-scoped-fable`, is a real budget): they warn below the
// ceiling (audit round 2, B7).
const NON_BINDING_WINDOW_KIND = /\bmcp\b/i;
const WEEKLY_WINDOW_MINUTES = 10_080;
// A provider reporting a week may round or drift (a 10_079-minute window
// is still a week), so the weekly floor carries an hour of tolerance
// (review round 14, edges 8).
const WEEKLY_WINDOW_TOLERANCE_MINUTES = 60;

// The in-process TEST hermeticity seam's answer: the variable counts only
// when its value is the nonce the test preload generated and mirrored on
// globalThis (tests/setup.ts). A variable without the marker — exported
// by an operator, or a leaked copy in another process — disables nothing
// (round 20, minor 15).
export const testNoQuotaGate = (environment: Record<string, string>): boolean => {
  const nonce = (globalThis as { __codemuxTestNoQuotaGate?: unknown })
    .__codemuxTestNoQuotaGate;
  return typeof nonce === "string" && environment.CODEMUX_TEST_NO_QUOTA_GATE === nonce;
};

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
const weeklyBySpan = (window: UsageWindow): boolean =>
  window.windowMinutes !== null &&
  Math.abs(window.windowMinutes - WEEKLY_WINDOW_MINUTES) <= WEEKLY_WINDOW_TOLERANCE_MINUTES;

/** `--quota-ceiling <percent>`: a number from 0 to 100, else a usage
 * refusal (exit 64) like every other option validator. The empty string
 * is refused explicitly: `Number("")` is 0, which is in range. */
export const parseQuotaCeilingOption = (value: string): number => {
  const percent = Number(value);
  if (
    value.trim() === "" ||
    !Number.isFinite(percent) ||
    percent < 0 ||
    percent > 100
  ) {
    throw new UsageRefusalError(
      "--quota-ceiling must be a number from 0 to 100"
    );
  }
  return percent;
};

export interface QuotaGateRequest {
  config: QuotaPolicy | false;
  /** The raw `--quota-ceiling` value, when the flag was given. */
  ceiling?: string;
  /** `--no-quota-gate`. */
  disabled?: boolean;
}

/** The effective policy for one invocation: null means the gate is off
 * (disabled by flag or by `quota: false`); a ceiling flag overrides
 * minRemainingPercent only. A ceiling value is validated whenever it is
 * given, even under a disabled gate — a bad option value is the caller's
 * mistake whatever the switch says — and a valid one under a disabled
 * gate is ignored with one stderr note saying it has no effect (review
 * round 11, contracts 3). Throws the option's UsageRefusalError on a bad
 * ceiling value. */
export const resolveQuotaGate = (request: QuotaGateRequest): QuotaPolicy | null => {
  if (request.ceiling !== undefined) {
    const minRemainingPercent = parseQuotaCeilingOption(request.ceiling);
    if (request.disabled || request.config === false) {
      console.error("Warning: --quota-ceiling has no effect: the quota gate is disabled");
      return null;
    }
    return { ...request.config, minRemainingPercent };
  }
  if (request.disabled || request.config === false) return null;
  return { ...request.config };
};

/** What one usagemux result decides: the refusal message when a bounding
 * window is below the ceiling (null otherwise), and the warning lines in
 * the order the gate prints them — the notes that preceded the refusal
 * print before it throws. Pure: nothing prints and nothing throws here, so
 * a caller that decides without printing (the live gate's per-harness
 * pre-spawn decisions, scripts/live-gate/quota.ts) applies the exact rule
 * a launch applies. The message strings are the gate's stderr contract
 * (pinned by tests/launch-quota.test.ts). */
export interface QuotaGateOutcome {
  refusal: string | null;
  notes: readonly string[];
}

/** The note about a reading that bounds nothing; an ordinary launch drops it. */
export const NO_BOUNDING_WINDOW = "no window that bounds model calls reports a remaining percent";

/** The decision on one usagemux result. */
export const gateOutcomeOnResult = (
  agent: AgentId,
  result: UsageSnapshot["results"][number],
  policy: QuotaPolicy
): QuotaGateOutcome => {
  const client = policy.spendsFrom?.[agent] ?? agent;
  const label = client === agent ? agent : `${agent} (usagemux client ${escapeForTerminal(client)})`;
  const notes: string[] = [];
  if (result.status === "not-applicable") {
    // Silent here meant "the gate is off for this harness," which is not
    // what not-applicable says: usagemux has no client for the account the
    // run spends from, so the launch proceeds unmeasured. One line, once
    // per launch, names that (audit round 2, B4).
    return {
      refusal: null,
      notes: [
        `quota gate: ${label}: usage not measured; spends from its configured provider`,
      ],
    };
  }
  if (result.status === "error" || result.status === "unavailable") {
    // An unreadable provider is not an exhausted one: the gate refuses on
    // evidence of spent quota, and an error carries none. The live gate of
    // 2026-11-02 showed what a refusal here does: a usage backend that took
    // 30 s to answer for claude, and an opencode whose usage needs browser
    // cookies the machine does not have, blocked every launch of both
    // harnesses. The provider's own remedy text is still printed.
    return {
      refusal: null,
      notes: [
        `Warning: quota gate: ${label}: usage unreadable (${escapeForTerminal(result.message ?? result.status)}); proceeding`,
      ],
    };
  }
  const binding = result.windows.filter(
    (window) =>
      !NON_BINDING_WINDOW_KIND.test(window.kind) &&
      typeof window.remainingPercent === "number"
  );
  // The weekly warning runs over every binding-kind window with a used
  // percent, not over the ceiling's remaining-percent set: a weekly window
  // may report only usedPercent, and docs promise the warning above the
  // weekly used threshold for exactly that shape (review round 9, edges
  // finding 2). That shape also empties the binding set, whose early
  // return below once skipped this loop — a weekly window reporting only
  // usedPercent gets this warning before the no-binding note (round 23,
  // edges 8).
  const weeklyOverUseNotes = (): string[] => {
    const warnings: string[] = [];
    for (const window of result.windows) {
      if (NON_BINDING_WINDOW_KIND.test(window.kind)) continue;
      if (!isWeekly(window) || typeof window.usedPercent !== "number") continue;
      if (window.usedPercent > policy.weeklyWarnUsedPercent) {
        warnings.push(
          `Warning: quota gate: ${label} ${escapeForTerminal(window.kind)} window is ${formatUsagePercent(window.usedPercent)}% used ` +
            `(above ${formatUsagePercent(policy.weeklyWarnUsedPercent)}%); proceeding`
        );
      }
    }
    return warnings;
  };
  // Credits are a prepaid meter the windows do not carry (codex reports
  // them beside its weekly window): zero means every API-key call fails,
  // so it warns before any window logic can return early (audit round 2,
  // B10). The remaining value prints as reported (review round 391, item
  // 11): the parser accepts any finite number, and an overdrawn account
  // answers -2.5, not a hardcoded 0.
  if (result.credits !== null && result.credits.remaining <= 0) {
    notes.push(
      `Warning: quota gate: ${label}: credits exhausted (${escapeForTerminal(String(result.credits.remaining))} ${escapeForTerminal(result.credits.unit)} left); proceeding`
    );
  }
  if (binding.length === 0) {
    // The same rule: a snapshot with no bounding window reports nothing
    // about spend, so it cannot justify a refusal. What it did report —
    // the weekly used percent — still warns.
    notes.push(...weeklyOverUseNotes());
    notes.push(
      `Warning: quota gate: ${label}: ${NO_BOUNDING_WINDOW}; proceeding`
    );
    return { refusal: null, notes };
  }
  for (const window of binding) {
    if (window.remainingPercent! >= policy.minRemainingPercent) continue;
    const reset = formatResetTime(window.resetsAt) ?? "unknown";
    const shortfall =
      `${escapeForTerminal(window.kind)} window has ${formatUsagePercent(window.remainingPercent!)}% left` +
      ` (resets ${reset}), below the ${formatUsagePercent(policy.minRemainingPercent)}% ceiling`;
    // The refusal set is the provider's primary window and a weekly span
    // on a named tier (secondary, tertiary); everything else is a pool a
    // single launch may never touch, and warns instead (audit round 2,
    // B1: a kind merely containing "weekly" — agy's
    // antigravity-quota-summary-3p-weekly, cursor's cursor-grok-bot
    // weekly span — used to refuse while the same pool named "-5h" only
    // warned).
    const bindingTier =
      window.kind === "secondary" || window.kind === "tertiary";
    if (window.kind === "primary" || (bindingTier && weeklyBySpan(window))) {
      return { refusal: `quota gate: ${label}: ${shortfall}`, notes };
    }
    // A pool that is neither the provider's primary window nor a weekly
    // tier does not bound every call: usagemux's third window for cursor
    // is the third-party model pool and for gemini the Flash Lite tier,
    // and a launch that never touches that pool is not blocked by its
    // exhaustion (live gate of 2026-11-02: cursor refused on an empty
    // third-party pool while its plan had 42% left). It warns instead.
    notes.push(`Warning: quota gate: ${label}: ${shortfall}; proceeding (not the primary window)`);
  }
  notes.push(...weeklyOverUseNotes());
  return { refusal: null, notes };
};

/** Why a snapshot is unreadable by age, or null when it is current: the
 * gate warns and proceeds on it, and the machine check reports the same
 * (review round 54). generatedAt is usagemux's own string and is escaped. */
export const snapshotFreshnessIssue = (snapshot: { generatedAt: string }): string | null => {
  const generatedAt = timestampMs(snapshot.generatedAt);
  const age = Date.now() - generatedAt;
  if (!Number.isFinite(generatedAt) || age > STALE_SNAPSHOT_MS) {
    return `usagemux snapshot is stale (generated at ${escapeForTerminal(snapshot.generatedAt)})`;
  }
  if (age < -FUTURE_SNAPSHOT_TOLERANCE_MS) {
    return (
      `usagemux snapshot is dated in the future (generated at ${escapeForTerminal(snapshot.generatedAt)}); ` +
      "the host clock and the snapshot disagree, so it is treated as unreadable"
    );
  }
  return null;
};

/** Whether a provider override moves this launch's spend off the native
 * account, so its quota says nothing; prints one stderr line saying so. The
 * override is read with the adapter's own validation (`readProviderOverride`),
 * so a malformed one refuses here with the adapter's message (exit 64). A
 * harness that cannot carry an override, and an override with no base URL
 * (caps or a model name alone do not move the endpoint), stay on the native
 * account. */
export const quotaGateSkipped = (
  adapter: { id: AgentId; capabilities(): { supportsProviderOverride?: boolean } },
  environment: Record<string, string>
): boolean => {
  const override = readProviderOverride(adapter.id, environment as NodeJS.ProcessEnv);
  if (override?.baseUrl === undefined || !adapter.capabilities().supportsProviderOverride) return false;
  // readProviderOverride validated an absolute http(s) URL, so this cannot throw.
  console.error(`Warning: quota gate: skipped, ${adapter.id} runs through the provider override at ${new URL(override.baseUrl).host}`);
  return true;
};
