/**
 * The quota check of `run`, `check`, `tui`, and `session`. usagemux answers
 * from its last stored reading (`snapshot --cached`) and refreshes that one
 * itself. It runs beside the agent: a stored read takes 0.05 s on an idle
 * machine and many seconds on a loaded one. Low quota prints a warning and
 * never refuses a launch; `--quota-ceiling` sets when it is printed.
 *
 * Every line a launch prints starts with `Warning: quota gate`: cmx drops such lines before
 * it reads a failed run's stderr for a provider's quota message.
 *
 * A usagemux without `--cached` (1.2.0) refuses the option, and one without a
 * reading says so with exit 69. Both are "no reading" here.
 */

import { runBeside } from "./beside.js";
import { timestampMs } from "./calendar.js";
import { gateOutcomeOnResult, NO_BOUNDING_WINDOW, quotaGateSkipped, testNoQuotaGate } from "./quota-gate.js";
import { afterAgentStarts, agentStarted } from "./startup-timing.js";
import type { AgentId, QuotaPolicy } from "./types.js";
import { parseUsageSnapshot, type UsageResult } from "./usage-protocol.js";
import { resolveUsagemux } from "./usage.js";

/** A read that takes longer is ended. */
const READ_LIMIT_MS = 60_000;
/** An older reading says nothing about the quota now. */
export const MAX_READING_AGE_MS = 10 * 60_000;
/** How far a reading's time may lie ahead of this clock. */
const CLOCK_TOLERANCE_MS = 60_000;

/** Null for a reading from the future, for example after the clock was set back. */
export function readingAgeMs(fetchedAt: string): number | null {
  const ageMs = Date.now() - timestampMs(fetchedAt);
  return ageMs < -CLOCK_TOLERANCE_MS ? null : Math.max(0, ageMs);
}

interface Reading { result: UsageResult; ageMs: number }

/** usagemux's stored reading for one client, or null. Never throws. */
async function storedReading(client: string, environment: Record<string, string>): Promise<Reading | null> {
  try {
    const binary = resolveUsagemux(process.cwd(), environment);
    if (binary === null) return null;
    const answer = await runBeside([binary, "snapshot", "--cached", "--client", client, "--format", "json"],
      { cwd: process.cwd(), env: environment, timeoutMs: READ_LIMIT_MS, stderr: false });
    if (answer?.code !== 0) return null;
    const result = parseUsageSnapshot(answer.output).results.find((entry) => entry.client === client);
    if (result?.status !== "ok" || result.fetchedAt == null) return null;
    const ageMs = readingAgeMs(result.fetchedAt);
    return ageMs !== null && ageMs <= MAX_READING_AGE_MS ? { result, ageMs } : null;
  } catch { return null; }
}

function printWarnings(agent: AgentId, policy: QuotaPolicy, { result, ageMs }: Reading): void {
  const { refusal: low, notes } = gateOutcomeOnResult(agent, result, policy);
  for (const note of notes) if (!note.includes(NO_BOUNDING_WINDOW)) console.error(note);
  const minutes = Math.floor(ageMs / 60_000);
  if (low !== null) console.error(`Warning: ${low}${minutes < 1 ? "" : `, read ${minutes} min ago`}; proceeding`);
}

/** `policy` is null when the gate is off; a print-only launch passes null
 * too, since it spends nothing. `atOnce` is for a launch whose agent draws on
 * the terminal, where a warning that comes too late is dropped, and for one
 * whose agents start in other processes. */
export function checkLaunchQuota(
  adapter: { id: AgentId; capabilities(): { supportsProviderOverride?: boolean } },
  policy: QuotaPolicy | null,
  environment: Record<string, string> = process.env as Record<string, string>,
  atOnce = false
): void {
  if (policy === null || testNoQuotaGate(environment) || quotaGateSkipped(adapter, environment)) return;
  const agent = adapter.id;
  const client = policy.spendsFrom?.[agent] ?? agent;
  const warn = async (): Promise<void> => {
    const reading = await storedReading(client, environment);
    if (reading === null || (atOnce && agentStarted())) return;
    printWarnings(agent, policy, reading);
  };
  if (atOnce) void warn();
  else afterAgentStarts(() => void warn());
}
