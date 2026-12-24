/**
 * What the ledger claims about a record's `usage.cost_usd`
 * (docs/results-and-usage.md). The writer (call-log.ts, appendCallRecord)
 * computes the claim; nothing a caller passes as `cost_source` on a
 * harness record is kept.
 */
import type { AgentId, ResultUsageBlock } from "./types.js";

/** A figure the provider bills per call, an estimate the harness itself
 * computed or folded (claude and zai report a session-lifetime number, not
 * a per-call bill; goose marks a figure it priced itself), a zero the
 * subscription covers (opencode reports 0 on a Claude subscription), or on
 * a `complete` record codemux's own price-table estimate (docs/complete.md).
 * Null when no cost was reported. */
export type CostSource = "billed" | "harness-estimate" | "subscription-zero" | "price-table";

/** The classifier by agent and figure, for records without a statement
 * from the harness and for ledger lines older than the field: claude and
 * zai report an estimate whatever the figure; on every other harness a
 * zero means the subscription covered the call; anything else with a
 * figure was billed. No figure, no claim. */
export function costSourceFor(
  agent: AgentId | null,
  costUsd: number | null
): CostSource | null {
  if (costUsd === null) return null;
  // Only `complete` records carry no agent, and codemux priced them.
  if (agent === null) return "price-table";
  if (agent === "claude" || agent === "zai") return "harness-estimate";
  if (costUsd === 0) return "subscription-zero";
  return "billed";
}

/** A usage block with the harness's own statement that `cost_usd` is its
 * estimate, not a charge the provider reported. The property is carried
 * on the block object, so it reaches the envelope (serialized with the
 * block) and the ledger writer (which reads it and stores the claim as the
 * record's `cost_source`). */
export type StatedUsageBlock = ResultUsageBlock & { cost_source?: "harness-estimate" };

/** Whether the harness called the block's cost its own estimate. */
export function costIsHarnessEstimate(usage: ResultUsageBlock): boolean {
  return (usage as StatedUsageBlock).cost_source === "harness-estimate";
}

/** Marks the block's cost as the harness's own estimate. */
export function markHarnessEstimate(usage: ResultUsageBlock): void {
  (usage as StatedUsageBlock).cost_source = "harness-estimate";
}

/** What the classifier reads of a record. */
export interface CostClaimRecord {
  kind: string;
  agent: AgentId | null;
  session_id: string | null;
  cost_source?: CostSource | null;
  usage: ResultUsageBlock;
}

/** Sessions of this process with a turn whose cost the harness marked as
 * its own estimate. A session's closing record carries a usage block the
 * drivers fold from the turns, and the fold keeps numbers only, so the
 * writer remembers the statement from the turn records it wrote. */
const estimatedSessions = new Set<string>();
const MAX_ESTIMATED_SESSIONS = 4096;
const sessionKey = (record: CostClaimRecord): string => `${record.agent ?? ""}\u0000${record.session_id ?? ""}`;

/** The `cost_source` the ledger stores for a record:
 * - a `complete` record: "billed" only when src/complete/ stated the
 *   provider reported the charge, else "price-table";
 * - a harness record whose usage block says the figure is the harness's
 *   estimate (`usage.cost_source: "harness-estimate"`, Goose's
 *   `costSource: "estimated"`): "harness-estimate", and the same for the
 *   closing record of a session that had such a turn;
 * - every other record: the rule by agent and figure (costSourceFor). */
export function ledgerCostSource(record: CostClaimRecord): CostSource | null {
  const cost = record.usage.cost_usd;
  if (record.kind === "complete") {
    if (cost === null) return null;
    return record.cost_source === "billed" ? "billed" : "price-table";
  }
  const stated = costIsHarnessEstimate(record.usage);
  if (record.kind === "session_turn" && stated && record.session_id !== null) {
    if (estimatedSessions.size >= MAX_ESTIMATED_SESSIONS) estimatedSessions.clear();
    estimatedSessions.add(sessionKey(record));
  }
  const folded = record.kind === "session" && record.session_id !== null && estimatedSessions.delete(sessionKey(record));
  if (cost === null) return null;
  return stated || folded ? "harness-estimate" : costSourceFor(record.agent, cost);
}

/** The usage block without the harness's statement: the ledger stores the
 * claim once, as the record's own `cost_source`. */
export function withoutCostStatement(usage: ResultUsageBlock): ResultUsageBlock {
  if (!("cost_source" in usage)) return usage;
  const { cost_source: _stated, ...rest } = usage as StatedUsageBlock;
  return rest;
}
