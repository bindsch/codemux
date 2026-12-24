/**
 * The provider meter of a `codemux tui` launch.
 *
 * A TUI gets a meter only when the launch asks for something the meter
 * alone keeps there: a provider token cap the harness has no setting for
 * and a live TUI launch has proven (TUI_METER_CAPS below, a subset of
 * METER_CAPS in route.ts), or `--max-budget-usd`. Every other TUI launch
 * is started exactly as before, with no meter.
 *
 * The meter is the run's (provider-meter/launch.ts): it is opened before
 * the adapter validates the launch and builds its environment, so the
 * adapter delivers the meter's loopback URL in place of the endpoint, and
 * it is closed when the TUI exits. The limit covers the whole TUI launch.
 * The request that would cross the spend limit is not sent: the meter
 * answers it with an error the harness shows, and every later request the
 * same way. A request above the context cap is refused the same way. When
 * the TUI exits codemux prints what the meter read on stderr.
 *
 * Claude Code, Z.AI, Pi and Cursor, whose own limit belongs to a headless
 * run, have carriers of their own (src/tui-budget.ts). Claude Code's,
 * Z.AI's and Cursor's have a live run. Pi's has none yet, so it is
 * refused unless the launch asks to try it (src/unproven-carriers.ts).
 *
 * `--max-budget-usd` is refused where no meter can keep it in a TUI:
 * - Antigravity on its own login: codemux keeps the limit from the
 *   harness's records of a run, which a TUI launch does not read.
 * - any other harness on its own login, except Codex, whose TUI command
 *   takes the same provider entry that points a run at the meter
 *   (codex-default-route.ts), OpenCode, whose TUI launch takes the
 *   same config layer (opencode-default-route.ts), and a harness whose
 *   own configuration names its endpoint (src/own-route.ts), whose TUI
 *   launch takes what a run takes: the variables buildExecutionEnv adds,
 *   and for Aider a model settings file with the meter's `api_base`.
 */
import { AiderAdapter } from "./adapters/aider.js";
import type { BaseAdapter } from "./adapters/base.js";
import { openRunMeter, type RunMeter } from "./provider-meter/launch.js";
import { stopMessage, type MeterPolicy } from "./provider-meter/policy.js";
import type { MeterSummary } from "./provider-meter/proxy.js";
import { uncountedLine } from "./provider-meter/records.js";
import { DEFAULT_ROUTE_AGENTS, METER_CAPS, RUN_ONLY_OWN_ROUTE_AGENTS } from "./provider-meter/route.js";
import { openHarnessTuiBudget, TUI_BUDGET_HARNESSES } from "./tui-budget.js";
import type { AgentId, RunRequest } from "./types.js";
import { isUnproven, refusedAsUnproven, tryingUnproven, UNPROVEN_HINT, unprovenNotice } from "./unproven-carriers.js";
import { UsageRefusalError } from "./validation.js";


export interface TuiMeterInput {
  model: string | undefined;
  maxBudgetUsd: number | undefined;
  /** The sandbox leaves the harness no route to loopback. */
  networkRestricted: boolean;
  /** `--print-sandbox`: the route opens so the printed command is the launch's, and nothing listens. */
  printOnly: boolean;
  /** `--pass-env` names: an own-configuration route reads them (src/own-route.ts). */
  passthroughEnv?: readonly string[];
  /** The launch's working directory as given: Claude Code's records are kept by directory (src/tui-budget.ts). */
  cwd?: string;
}

export interface TuiMeter {
  /** Closes the meter and returns the lines to print on stderr. */
  end(): Promise<string[]>;
}

type Cap = "maxOutputTokens" | "maxContextTokens";
/** The meter-kept caps a TUI launch accepts: those a live TUI launch
 * through codemux has shown the meter to keep (2026-12-23, Linux: Codex
 * 0.169.0 and Aider 0.86.2 on a local OpenAI-compatible endpoint;
 * OpenHands, Gemini and Antigravity on the same endpoint behind a
 * forwarder that drops tool declarations and answers the Gemini wire).
 * The other entry of METER_CAPS, Droid's context cap, stays refused on a
 * TUI launch with the adapter's own text: Droid's TUI asks for a Factory
 * login before it sends a model request. */
export const TUI_METER_CAPS: Partial<Record<AgentId, readonly Cap[]>> = { codex: ["maxOutputTokens"], aider: ["maxContextTokens"], openhands: ["maxOutputTokens", "maxContextTokens"], gemini: ["maxContextTokens"], agy: ["maxOutputTokens", "maxContextTokens"] };

/** The token caps of this launch that only a meter can keep. */
function meterCaps(adapter: BaseAdapter): Cap[] {
  let override;
  try { override = adapter.providerOverride(); }
  // A malformed override is the adapter's refusal to make, with its own text.
  catch { return []; }
  if (override?.baseUrl === undefined) return [];
  return (METER_CAPS[adapter.id] ?? []).filter((cap) => override[cap] !== undefined);
}

function hasOverrideEndpoint(adapter: BaseAdapter): boolean {
  try { return adapter.providerOverride()?.baseUrl !== undefined; }
  catch { return true; } // malformed: the adapter refuses it with its own text
}

const ownLoginRefusal = (agent: AgentId): UsageRefusalError => new UsageRefusalError(
  `--max-budget-usd on tui needs a provider override for ${agent}: codemux's provider meter keeps the limit, ` +
  "and this harness's own login does not pass through it on a TUI launch; use run, or set the provider override");

function harnessBudget(adapter: BaseAdapter, input: TuiMeterInput): TuiMeter {
  if (refusedAsUnproven("tui.max-budget-usd", adapter.id)) {
    throw new UsageRefusalError(`--max-budget-usd is not supported on tui for ${adapter.id}: ${UNPROVEN_HINT}; or use run`);
  }
  const notice = isUnproven("tui.max-budget-usd", adapter.id) ? [unprovenNotice("tui.max-budget-usd", adapter.id)] : [];
  const request: RunRequest = {
    agent: adapter.id, prompt: "", ...(input.model === undefined ? {} : { model: input.model }), maxBudgetUsd: input.maxBudgetUsd,
    ...(input.passthroughEnv === undefined ? {} : { passthroughEnv: [...input.passthroughEnv] }),
  };
  const carrier = openHarnessTuiBudget(adapter, { limitUsd: input.maxBudgetUsd!, request, cwd: input.cwd, networkRestricted: input.networkRestricted,
    printOnly: input.printOnly, meterLines: (summary, policy) => meterReadingLines(summary, policy) });
  adapter.tuiExtraArgs = carrier.extraArgs;
  return { end: async () => { adapter.tuiExtraArgs = []; return [...notice, ...await carrier.end()]; } };
}

/** Opens the meter a TUI launch needs, or returns null when it needs none.
 * Must run before the adapter validates the launch. */
export function openTuiMeter(adapter: BaseAdapter, input: TuiMeterInput): TuiMeter | null {
  const budget = input.maxBudgetUsd !== undefined;
  // The four harnesses whose own limit is a headless run's have carriers of their own (src/tui-budget.ts).
  if (budget && TUI_BUDGET_HARNESSES.has(adapter.id)) return harnessBudget(adapter, input);
  const caps = meterCaps(adapter);
  // A cap no TUI launch has proven: no meter, so the adapter refuses the
  // cap with its own text; under a spend limit that text is given here,
  // because the meter the limit opens would otherwise let the cap pass.
  // Droid's context cap has its carrier (the meter, as on a run) and no live TUI launch yet:
  // it is refused the same way unless the launch asks to try it (src/unproven-carriers.ts).
  const tried = caps.filter((cap) => TUI_METER_CAPS[adapter.id]?.includes(cap) !== true && cap === "maxContextTokens" &&
    isUnproven("tui.provider-override.max-context-tokens", adapter.id) && tryingUnproven());
  const unproven = caps.filter((cap) => TUI_METER_CAPS[adapter.id]?.includes(cap) !== true && !tried.includes(cap));
  if (unproven.length > 0) {
    const issue = budget ? adapter.providerOverrideIssue() : null;
    if (issue !== null) throw new UsageRefusalError(issue);
    return null;
  }
  if (!budget && caps.length === 0) return null;
  // The pseudo-request names what the meter reads from a run request: the
  // agent, the model that selects a price and an own-configuration route, and the limit.
  const request: RunRequest = {
    agent: adapter.id, prompt: "", ...(input.model === undefined ? {} : { model: input.model }),
    ...(budget ? { maxBudgetUsd: input.maxBudgetUsd } : {}),
    ...(input.passthroughEnv === undefined ? {} : { passthroughEnv: [...input.passthroughEnv] }),
  };
  if (budget && !DEFAULT_ROUTE_AGENTS.has(adapter.id) && !hasOverrideEndpoint(adapter) && (RUN_ONLY_OWN_ROUTE_AGENTS.has(adapter.id) || adapter.defaultRouteUpstream(request) === null)) {
    const hidden = RUN_ONLY_OWN_ROUTE_AGENTS.has(adapter.id) ? null : adapter.defaultRouteRefusal(request);
    if (hidden === null) throw ownLoginRefusal(adapter.id);
    throw new UsageRefusalError(`${adapter.id} keeps --max-budget-usd through codemux's provider meter, and this TUI launch has none: ${hidden}; remove that setting, or name the endpoint with a provider override`);
  }
  const meter: RunMeter | null = openRunMeter(adapter, request, { networkRestricted: input.networkRestricted, printOnly: input.printOnly });
  // No meter: only a spend limit can have asked for one here, because a
  // cap implies an override with a base URL, which always gets a meter.
  if (meter === null) throw ownLoginRefusal(adapter.id);
  const notice = tried.length > 0 ? [unprovenNotice("tui.provider-override.max-context-tokens", adapter.id)] : [];
  // Aider reads the meter's address from `aider/extra_params` in a model settings file, as on a run (src/own-route.ts).
  const aiderFiles = adapter instanceof AiderAdapter && adapter.ownRouteLocal() !== undefined ? adapter.ownRouteFiles(input.printOnly) : null;
  if (aiderFiles?.modelSettingsPath !== undefined) adapter.tuiExtraArgs = ["--model-settings-file", aiderFiles.modelSettingsPath];
  return {
    end: async () => {
      if (aiderFiles !== null) { adapter.tuiExtraArgs = []; aiderFiles.finalize(); }
      const read = await meter.end();
      return read === null ? notice : [...notice, ...meterReadingLines(read.summary, read.policy)];
    },
  };
}

/** What a meter read over a launch with no run result (a TUI, a session), as stderr lines. */
export function meterReadingLines(summary: MeterSummary, policy: MeterPolicy, spentBefore = 0): string[] {
  const requests = summary.modelRequests ?? summary.records.filter((record) => record.wire !== null).length;
  const lowered = summary.records.filter((record) => record.loweredOutputCap).length;
  // A resumed session's meter holds what is left of the limit; the line states the whole.
  const spent = Number((summary.spentUsd + spentBefore).toFixed(6));
  const lines = [`codemux: provider meter: ${requests} model request(s)` +
    (policy.maxOutputTokens === undefined ? "" : `; output cap ${policy.maxOutputTokens} applied to ${lowered}`) +
    (policy.maxContextTokens === undefined ? "" : `; ${summary.contextRefusals} refused above the context cap of ${policy.maxContextTokens}`) +
    (policy.budget === undefined ? "" : `; spent ${spent} of ${Number((policy.budget.limitUsd + spentBefore).toFixed(6))} USD`)];
  if (summary.stop !== null) lines.push(stopMessage(summary.stop, policy));
  const uncounted = policy.budget === undefined ? null : uncountedLine(summary);
  if (uncounted !== null) lines.push(uncounted);
  // A limit is kept only over requests the meter saw (launch.ts, withMeterReading).
  if (policy.budget !== undefined && requests === 0) lines.push("codemux: no model request passed through the provider meter, so the spend limit was not kept");
  return lines;
}
