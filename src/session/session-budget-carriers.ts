/**
 * A session's `--max-budget-usd` on the harnesses whose own spend limit
 * belongs to a headless run and whose session has no harness flag for it:
 * Z.AI, Pi and Cursor. session-meter.ts opens these.
 *
 * - Z.AI: the provider meter, as on a TUI launch (src/tui-budget.ts). It
 *   stands in front of the override endpoint, or in front of Z.AI's own
 *   endpoint, and each turn's `ANTHROPIC_BASE_URL` is the meter's. Claude
 *   Code's own flag is not passed: it prices Anthropic's models only.
 * - Pi: the budget extension a run uses (src/pi-launch-budget.ts). Every
 *   turn process loads it, written before the turn with what the session
 *   has spent so far, so the limit is the whole session's.
 * - Cursor: the session's chat record (src/cursor-record-budget.ts), read
 *   while the session process lives. At the limit the session is ended
 *   with an error event; the request that crossed it is already paid.
 *
 * Each keeps the session's spend in the record a resume reads
 * (session-spend.ts), as the meter does.
 *
 * Live on 2026-12-24 (macOS, Claude Code 2.1.337, sandboxed), Z.AI on its
 * own key at Z.AI's list prices: `codemux session -a zai -m glm-4.5-air
 * --max-budget-usd 0.05` answered its turn and ended with exit 0 and
 * "provider meter: 3 model request(s); spent 0.007134 of 0.05 USD"; with
 * `-m glm-4.5 --max-budget-usd 0.01` the first turn was answered (0.021524
 * USD), and the second ended failed with "API Error: 400 codemux: the run
 * reached its spend limit of 0.01 USD; no further model request is sent".
 * Pi and Cursor have no live proof yet (src/unproven-carriers.ts).
 */
import type { BaseAdapter } from "../adapters/base.js";
import { CursorAdapter } from "../adapters/cursor.js";
import { assertCursorBudgetModel } from "../adapters/cursor-spend.js";
import { PiAdapter } from "../adapters/pi.js";
import { recordBudgetLines } from "../claude-record-budget.js";
import { CursorRecordBudget } from "../cursor-record-budget.js";
import { openPiLaunchBudget, piBudgetLines, type PiLaunchBudget } from "../pi-launch-budget.js";
import type { AgentId, RunRequest } from "../types.js";
import { UsageRefusalError } from "../validation.js";
import { recordProcessSpend, SESSION_ANNOUNCED, type SessionSpend } from "./session-spend.js";

/** The harnesses this module serves. Z.AI's carrier is the meter session-meter.ts opens. */
export const SESSION_BUDGET_HARNESSES: ReadonlySet<AgentId> = new Set<AgentId>(["zai", "pi", "cursor"]);

/** The budget extension of this process's Pi session; each turn's launch writes and loads it (turn-driver-launch.ts). */
export const PI_SESSION_BUDGET: { current: PiLaunchBudget | null } = { current: null };

export interface CarrierInput {
  limitUsd: number;
  /** What the session spent before this process, from its record. */
  before: SessionSpend | null;
  model: string | undefined;
  runLike: RunRequest | undefined;
  registryPath: string;
  resumeId: string | undefined;
  printOnly: boolean;
}

export interface SessionCarrier {
  end(): Promise<string[]>;
  /** Gives the carrier the way to end the session at the limit. */
  onLimit?(stop: (message: string) => void): void;
}

/** `unknown` is why the process's spend is not fully known, or null (recordProcessSpend). */
function record(input: CarrierInput, spentUsd: number, requests: number, lines: string[], unknown: string | null): string[] {
  const id = input.resumeId ?? SESSION_ANNOUNCED.id;
  if (id === null) return lines;
  return lines.concat(recordProcessSpend(input.registryPath, id, input.before, { limitUsd: input.limitUsd, spentUsd, requests, unknown }));
}

/** Opens the carrier of a Pi or Cursor session's spend limit. The harness's own run-time limit is taken off the turns' request. */
export function openSessionCarrier(adapter: BaseAdapter, input: CarrierInput): SessionCarrier {
  const spentBefore = input.before?.spent_usd ?? 0;
  const passthroughEnv = input.runLike?.passthroughEnv ?? [];
  if (input.runLike !== undefined) delete input.runLike.maxBudgetUsd;
  if (adapter instanceof PiAdapter) {
    const budget = openPiLaunchBudget(adapter.launchAgentDir(passthroughEnv), input.limitUsd, spentBefore, input.printOnly);
    PI_SESSION_BUDGET.current = budget;
    return { end: async () => {
      PI_SESSION_BUDGET.current = null;
      try {
        if (input.printOnly) return [];
        const reading = budget.read();
        return record(input, reading.spentUsd, reading.charges, piBudgetLines(reading, input.limitUsd, "session"), reading.failure);
      } finally { budget.finalize(); }
    } };
  }
  if (adapter instanceof CursorAdapter) {
    assertCursorBudgetModel(input.model);
    if (input.printOnly) return { end: async () => [] };
    let stop: ((message: string) => void) | undefined;
    const left = Number((input.limitUsd - spentBefore).toFixed(6));
    const monitor: CursorRecordBudget = new CursorRecordBudget(adapter.recordStateRoot(), left, input.model, () => {
      stop?.(monitor.unreadable !== null ? `the session's chat record could not be read (${monitor.unreadable}), so its spend limit cannot be kept`
        : monitor.stopped === "budget-unpriced"
        ? "the session's chat names a model without a list price, so its spend limit cannot be kept"
        : `the session reached its spend limit of ${input.limitUsd} USD`);
    }, () => input.resumeId ?? SESSION_ANNOUNCED.id);
    monitor.start();
    return {
      onLimit: (ender) => { stop = ender; },
      end: async () => {
        const reading = monitor.end();
        const whole = { ...reading, spentUsd: Number((reading.spentUsd + spentBefore).toFixed(6)) };
        const lines = recordBudgetLines("Cursor's chat", whole, input.limitUsd).map((line) => line.replace("the TUI launch reached", "the session reached").replace("the TUI was stopped", "the session was ended"));
        const unknown = reading.unreadable != null ? `Cursor's chat record could not be read: ${reading.unreadable}`
          : reading.stopped === "budget-unpriced" || reading.unpriced !== null ? `a request was served by ${reading.unpriced}, which has no list price`
          // Turns ran and the chat record holds none of their requests: what they cost was not read.
          : reading.requests === 0 && SESSION_ANNOUNCED.turns > 0 ? `Cursor's chat recorded no model request for ${SESSION_ANNOUNCED.turns} turn(s)` : null;
        return record(input, whole.spentUsd, reading.requests, lines, unknown);
      },
    };
  }
  throw new UsageRefusalError(`--max-budget-usd is not supported on a session for ${adapter.id}`);
}
