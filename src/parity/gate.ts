import { AGENT_IDS, type AgentId } from "../types.js";
import { PARITY, PARITY_FEATURES, type ParityFeature } from "./index.js";

/** One feature a harness does not support, as the declaration records it. */
export interface ParityGap {
  agent: AgentId;
  feature: ParityFeature;
  reason: string;
}

/** One gap the owner accepted for release. Only the owner adds entries to
 * PARITY-APPROVALS.json; an agent never does. */
export interface ParityApproval {
  agent: string;
  feature: string;
  /** The day the owner approved it, YYYY-MM-DD. */
  approved: string;
  note?: string;
}

export interface ParityGateVerdict {
  /** Gaps with no approval: each one blocks the release. */
  blocking: ParityGap[];
  approved: ParityGap[];
  /** Approvals that match no current gap, or are malformed: also blocking,
   * so the file cannot keep entries for features that have since shipped. */
  stale: string[];
}

/** Every cell of the parity declaration that is not `supported`. */
export function parityGaps(): ParityGap[] {
  const gaps: ParityGap[] = [];
  for (const agent of AGENT_IDS) {
    for (const feature of PARITY_FEATURES) {
      const cell = PARITY[agent][feature] as { state: string; reason?: string };
      if (cell.state !== "supported") gaps.push({ agent, feature, reason: cell.reason ?? "" });
    }
  }
  return gaps;
}

/** A real calendar day, YYYY-MM-DD: 2026-02-30 and 2026-99-99 are not. */
function isCalendarDay(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const day = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === text;
}

function isApproval(entry: unknown): entry is ParityApproval {
  const approval = entry as Partial<ParityApproval> | null;
  return Boolean(approval) && typeof approval!.agent === "string" && typeof approval!.feature === "string" &&
    typeof approval!.approved === "string" && isCalendarDay(approval!.approved);
}

/** `merged`, when given, limits which approvals count (see below).
 * The release rule: every feature codemux offers is supported on every
 * harness, or the owner approved that one gap by name. A feature that no
 * harness supports yet (strict sandboxing has no live proof on any) counts
 * on every harness too: the flag exists, so the gap is real. */
export function parityGateVerdict(approvals: unknown, gaps: readonly ParityGap[] = parityGaps(), merged?: unknown): ParityGateVerdict {
  const stale: string[] = [];
  const keys = new Set<string>();
  const list = (approvals as { approvals?: unknown } | null)?.approvals;
  if (!Array.isArray(list)) stale.push("PARITY-APPROVALS.json must hold an object with an approvals array");
  for (const entry of Array.isArray(list) ? list : []) {
    if (!isApproval(entry)) {
      stale.push(`malformed approval: ${JSON.stringify(entry)}`);
      continue;
    }
    const key = `${entry.agent} ${entry.feature}`;
    if (keys.has(key)) stale.push(`duplicate approval: ${key}`);
    keys.add(key);
  }
  const open = new Set(gaps.map((gap) => `${gap.agent} ${gap.feature}`));
  for (const key of keys) if (!open.has(key)) stale.push(`approval without a gap: ${key}`);
  // `merged` is the approvals file of the branch a change is proposed
  // for. The change's own file is checked for form and staleness, so a
  // change that implements a gap removes its approval in the same step;
  // but an approval counts only once the owner merged it.
  if (merged !== undefined) {
    const mergedList = (merged as { approvals?: unknown } | null)?.approvals;
    const mergedKeys = new Set((Array.isArray(mergedList) ? mergedList : []).filter(isApproval)
      .map((entry) => `${entry.agent} ${entry.feature}`));
    for (const key of [...keys]) if (!mergedKeys.has(key)) keys.delete(key);
  }
  return {
    blocking: gaps.filter((gap) => !keys.has(`${gap.agent} ${gap.feature}`)),
    approved: gaps.filter((gap) => keys.has(`${gap.agent} ${gap.feature}`)),
    stale,
  };
}
