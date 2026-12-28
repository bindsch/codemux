/**
 * `codemux tui --max-budget-usd` on the four harnesses whose own spend
 * limit belongs to a headless run: Claude Code, Z.AI, Pi and Cursor.
 * tui-meter.ts opens these in place of its generic meter.
 *
 * | Harness | Setup | Carrier |
 * |---|---|---|
 * | Claude Code | provider override | the provider meter, in front of the override endpoint |
 * | Claude Code | own login or key | Claude Code's own conversation records (claude-record-budget.ts) |
 * | Z.AI | provider override | the provider meter, in front of the override endpoint |
 * | Z.AI | own key | the provider meter, in front of Z.AI's endpoint; the launch's `ANTHROPIC_BASE_URL` is the meter's |
 * | Pi | own login | the budget extension a run uses (pi-launch-budget.ts) |
 * | Pi | provider override | refused, as on a run: the limit needs Pi's own model prices |
 * | Cursor | own login | Cursor's own chat records (cursor-record-budget.ts) |
 *
 * Claude Code and Z.AI speak the Anthropic Messages wire, which the meter
 * reads. On Claude Code's own login no meter is used: the launch would
 * have to change `ANTHROPIC_BASE_URL`, which changes what Claude Code
 * treats as its own provider, and the refresh guard's proxy cannot read
 * usage (it does not open TLS). The record monitors stop the TUI process
 * codemux started; the meter and Pi's extension refuse the next request
 * in place and leave the TUI open.
 *
 * Live on 2026-12-24 (macOS, Claude Code 2.1.337, sandboxed, through
 * `codemux check --tui` and `codemux tui`):
 * - Claude Code on its own login, `-m haiku --max-budget-usd 0.01`: the
 *   answer was read, exit 0, "1 model request(s); spent 0.00418 of 0.01 USD
 *   at list prices". `-m sonnet --max-budget-usd 0.01`: the first request
 *   cost 0.023156 USD, codemux stopped the TUI (exit 143, "the TUI launch
 *   reached its spend limit of 0.01 USD; the TUI was stopped"), and the
 *   prompt typed after it made no request.
 * - Z.AI on its own key, `-m glm-4.5-air` at Z.AI's list price (0.2 USD
 *   input, 0.03 cached input, 1.1 output per million tokens),
 *   `--max-budget-usd 0.01`: one prompt was answered, exit 0, "5 model
 *   request(s); spent 0.005784 of 0.01 USD". In a second launch the first
 *   two prompts were answered and the third got "API Error: 400 codemux:
 *   the run reached its spend limit of 0.01 USD; no further model request
 *   is sent" (0.011199 USD spent).
 * - Cursor 2026.12.23, `-m gpt-6-sol`: under `--max-budget-usd 0.05` one
 *   prompt was answered, exit 0, "1 model request(s); spent 0.005089 of
 *   0.05 USD at list prices". Under 0.01 the second request took the sum
 *   to 0.010528 USD and codemux stopped the TUI (exit 143); the prompt
 *   typed after it made no request.
 * Pi has no live proof yet (src/unproven-carriers.ts).
 */
import type { BaseAdapter } from "./adapters/base.js";
import { ClaudeAdapter } from "./adapters/claude.js";
import { CursorAdapter } from "./adapters/cursor.js";
import { PiAdapter } from "./adapters/pi.js";
import { ZAI_BASE_URL } from "./adapters/zai.js";
import { ClaudeRecordBudget, recordBudgetLines } from "./claude-record-budget.js";
import { assertCursorBudgetModel } from "./adapters/cursor-spend.js";
import { cursorProjectFolders, CursorRecordBudget } from "./cursor-record-budget.js";
import { openPiLaunchBudget, piBudgetLines } from "./pi-launch-budget.js";
import { stopGuardedChildren, watchGuardedTrees } from "./process-guarded-wait.js";
import { openRunMeter } from "./provider-meter/launch.js";
import type { MeterPolicy } from "./provider-meter/policy.js";
import type { MeterSummary } from "./provider-meter/proxy.js";
import type { AgentId, RunRequest } from "./types.js";
import { UsageRefusalError } from "./validation.js";

/** The harnesses this module serves. */
export const TUI_BUDGET_HARNESSES: ReadonlySet<AgentId> = new Set<AgentId>(["claude", "zai", "pi", "cursor"]);

export interface HarnessTuiBudgetInput {
  limitUsd: number;
  request: RunRequest;
  cwd: string | undefined;
  networkRestricted: boolean;
  printOnly: boolean;
  /** Formats a meter's reading (tui-meter.ts, meterReadingLines). */
  meterLines(summary: MeterSummary, policy: MeterPolicy): string[];
}

export interface HarnessTuiBudget {
  /** Arguments the TUI command gets after its own (Pi's `--extension`). */
  extraArgs: readonly string[];
  end(): Promise<string[]>;
}

function hasOverride(adapter: BaseAdapter): boolean {
  try { return adapter.providerOverride()?.baseUrl !== undefined; }
  catch { return true; } // malformed: the adapter refuses it with its own text
}

function meterBudget(adapter: BaseAdapter, input: HarnessTuiBudgetInput, ownUpstream?: string): HarnessTuiBudget {
  const meter = openRunMeter(adapter, input.request, { networkRestricted: input.networkRestricted, printOnly: input.printOnly, meterKeepsBudget: true,
    ...(ownUpstream === undefined ? {} : { ownUpstream }) });
  // No meter opens for a malformed override (openRunMeter): the refusal names what is wrong with it.
  if (meter === null) throw new UsageRefusalError(adapter.providerOverrideIssue() ?? `--max-budget-usd is not supported on tui for ${adapter.id}: codemux's provider meter has no route in front of this launch's endpoint`);
  return { extraArgs: [], end: async () => { const read = await meter.end(); return read === null ? [] : input.meterLines(read.summary, read.policy); } };
}

/** Opens the carrier of this launch's spend limit. Must run before the adapter validates the launch. */
export function openHarnessTuiBudget(adapter: BaseAdapter, input: HarnessTuiBudgetInput): HarnessTuiBudget {
  const limit = input.limitUsd;
  const passthroughEnv = input.request.passthroughEnv ?? [];
  if (adapter instanceof ClaudeAdapter) {
    if (hasOverride(adapter)) return meterBudget(adapter, input);
    const projectDir = adapter.recordProjectDir(input.cwd, passthroughEnv);
    if (projectDir === null) throw new UsageRefusalError(`--max-budget-usd is not supported on tui for ${adapter.id}: this launch names no config directory, so codemux cannot find the conversation records`);
    if (input.printOnly) return { extraArgs: [], end: async () => [] };
    const monitor = new ClaudeRecordBudget(projectDir, limit, () => { stopGuardedChildren(); });
    watchGuardedTrees(); // the stop must not wait for a process-table read
    monitor.start();
    return { extraArgs: [], end: async () => recordBudgetLines("Claude Code's conversation", monitor.end(), limit) };
  }
  if (adapter.id === "zai") return meterBudget(adapter, input, hasOverride(adapter) ? undefined : ZAI_BASE_URL);
  if (adapter instanceof PiAdapter) {
    if (hasOverride(adapter)) throw new UsageRefusalError("--max-budget-usd is not supported on tui for pi with a provider override: Pi USD budgets require native model prices; this provider override has no verified USD rates");
    const budget = openPiLaunchBudget(adapter.launchAgentDir(passthroughEnv), limit, 0, input.printOnly);
    return { extraArgs: ["--extension", budget.extensionPath],
      end: async () => { try { return input.printOnly ? [] : piBudgetLines(budget.read(), limit, "TUI launch"); } finally { budget.finalize(); } } };
  }
  if (adapter instanceof CursorAdapter) {
    assertCursorBudgetModel(input.request.model);
    if (input.printOnly) return { extraArgs: [], end: async () => [] };
    const monitor = new CursorRecordBudget(adapter.recordStateRoot(), limit, input.request.model, () => { stopGuardedChildren(); }, null, undefined, cursorProjectFolders(input.cwd ?? process.cwd()));
    watchGuardedTrees(); // the stop must not wait for a process-table read
    monitor.start();
    return { extraArgs: [], end: async () => recordBudgetLines("Cursor's chat", monitor.end(), limit) };
  }
  throw new UsageRefusalError(`--max-budget-usd is not supported on tui for ${adapter.id}`);
}
