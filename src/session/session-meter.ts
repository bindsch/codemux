/**
 * The provider meter of a `codemux session`.
 *
 * A session gets a meter when it asks for something only the meter keeps:
 * `--max-budget-usd`, or a provider token cap the harness has no setting
 * for (METER_CAPS in provider-meter/route.ts). A session on a provider
 * override also gets one where the meter is the only source of its
 * `usage` or `assistant_delta` events (meter.ts); that meter keeps no
 * limit and prints nothing. Every other session starts with no meter.
 *
 * The meter is the run's (provider-meter/launch.ts) and lives as long as
 * the session process. Identity and delivery are two values here:
 * - identity is the operator's endpoint. The session record's
 *   `provider_base_url` and the Codex provider home are named by it
 *   (providerIdentityBaseUrl), so a resume finds the same record and home
 *   whatever port this process's meter listens on;
 * - delivery is the meter's loopback URL. It replaces the base URL in the
 *   override the session's launch code carries, so every carrier a driver
 *   already has (environment, per-launch settings, launch arguments)
 *   hands the harness the meter. Each driver writes those per launch, so a
 *   resume in a new process delivers that process's meter.
 *
 * The limit is the whole session's. The dollars charged are recorded when
 * the process ends (session-spend.ts); a resume's meter holds what is
 * left, and a resume with nothing left is refused. The response that
 * reaches the limit is delivered; every later model request is answered
 * by the meter with an error the harness shows, on every harness alike.
 *
 * Where no meter can stand in front of the harness the flag is refused:
 * a harness on its own login whose session launch has no carrier for the
 * meter's address, and Antigravity on its own login, whose limit is kept
 * from records a session does not read. Claude Code keeps the limit
 * itself in a session too (NATIVE_SESSION_BUDGET). Z.AI, Pi and Cursor
 * have carriers of their own (session-budget-carriers.ts): the meter in
 * front of Z.AI's endpoint, Pi's budget extension on every turn, and
 * Cursor's chat record. Pi's and Cursor's have no live proof yet and are
 * refused unless the launch asks to try them (src/unproven-carriers.ts).
 *
 * The own login passes through the meter on a session where it does on a
 * run: Codex's app-server takes the run's provider entry, OpenCode's turns
 * take the run's config layer, and a harness whose own configuration names
 * its endpoint (src/own-route.ts) takes the run's variables on every turn
 * (cli-environment.ts). The route is read with the session's model,
 * `--hermetic` and `--pass-env`, as a run reads it.
 */
import type { BaseAdapter } from "../adapters/base.js";
import { openRunMeter } from "../provider-meter/launch.js";
import { DEFAULT_ROUTE_AGENTS, METER_CAPS, rememberSessionMeterUpstream, routedBaseUrl, RUN_ONLY_OWN_ROUTE_AGENTS } from "../provider-meter/route.js";
import type { ProviderOverride } from "../provider-override.js";
import { meterReadingLines } from "../tui-meter.js";
import type { AgentId, RunRequest } from "../types.js";
import { UsageRefusalError } from "../validation.js";
import { ZAI_BASE_URL } from "../adapters/zai.js";
import { isUnproven, refusedAsUnproven, UNPROVEN_HINT, unprovenNotice } from "../unproven-carriers.js";
import { openSessionCarrier, SESSION_BUDGET_HARNESSES } from "./session-budget-carriers.js";
import { recordProcessSpend, recordSessionSpend, resumeSessionSpend, SESSION_ANNOUNCED } from "./session-spend.js";
import { sessionStreamReader, type SessionStreamSource } from "./meter.js";

export interface SessionMeterInput {
  model: string | undefined;
  maxBudgetUsd: number | undefined;
  /** The overrides the launch code carries; their base URL becomes the meter's. */
  overrides: readonly (ProviderOverride | null)[];
  /** The sandbox leaves the harness no route to loopback. */
  networkRestricted: boolean;
  /** `--print-sandbox`: the route opens so the printed command is the launch's, and nothing listens. */
  printOnly: boolean;
  registryPath: string;
  resumeId: string | undefined;
  /** The session's run-shaped request: a native carrier's launch reads what is left of the limit from it. */
  runLike?: RunRequest | undefined;
}

export interface SessionMeter extends SessionStreamSource {
  /** Closes the meter, records the session's spend, and returns the lines to print on stderr. */
  end(): Promise<string[]>;
  /** Gives a carrier that reads records the way to end the session at the limit (Cursor). */
  onLimit?(stop: (message: string) => void): void;
}

const unprovenRefusal = (agent: AgentId): UsageRefusalError =>
  new UsageRefusalError(`--max-budget-usd is not supported on a session for ${agent}: ${UNPROVEN_HINT}; or use run`);

type Cap = "maxOutputTokens" | "maxContextTokens";
/** The meter-kept caps a session accepts: those a live session through
 * codemux has shown the meter to keep (2026-12-23, Linux, provider
 * override on a local endpoint: each cap passed a prompt that fits and
 * refused or cut one that does not). An entry of METER_CAPS that is not
 * here stays refused on a session, with the adapter's own text. */
export const SESSION_METER_CAPS: Partial<Record<AgentId, readonly Cap[]>> = {
  codex: ["maxOutputTokens"], aider: ["maxContextTokens"], openhands: ["maxOutputTokens", "maxContextTokens"], gemini: ["maxContextTokens"], agy: ["maxOutputTokens", "maxContextTokens"], droid: ["maxContextTokens"],
};

/** The token caps of this session that only a meter keeps. */
export function sessionMeterCaps(adapter: BaseAdapter): Cap[] {
  let override: ProviderOverride | null;
  try { override = adapter.providerOverride(); }
  catch { return []; } // malformed: the adapter refuses it with its own text
  if (override?.baseUrl === undefined) return [];
  return (METER_CAPS[adapter.id] ?? []).filter((cap) => override[cap] !== undefined);
}

/** Whether this session's adapter validates as a metered one (cli-request.ts).
 * A spend limit no carrier can keep is refused here, before anything is
 * looked up or prepared. A cap no live session has proven gets no meter, so
 * the adapter refuses it with its own text; under a spend limit that text
 * is given here, because the meter the limit opens would otherwise let the
 * cap pass. */
export function sessionWantsMeter(adapter: BaseAdapter, maxBudgetUsd: number | undefined, runLike?: RunRequest): boolean {
  const budget = maxBudgetUsd !== undefined;
  if (budget && SESSION_BUDGET_HARNESSES.has(adapter.id)) {
    if (refusedAsUnproven("session.max-budget-usd", adapter.id)) throw unprovenRefusal(adapter.id);
    return true;
  }
  const caps = sessionMeterCaps(adapter);
  const unproven = caps.filter((cap) => SESSION_METER_CAPS[adapter.id]?.includes(cap) !== true);
  if (unproven.length > 0) {
    const issue = budget ? adapter.providerOverrideIssue() : null;
    if (issue !== null) throw new UsageRefusalError(issue);
    return false;
  }
  if (budget && !NATIVE_SESSION_BUDGET.has(adapter.id) && !DEFAULT_ROUTE_AGENTS.has(adapter.id) && !hasOverrideEndpoint(adapter)) {
    const refusal = ownRouteRefusal(adapter, routeRequest(adapter, undefined, undefined, runLike));
    if (refusal !== undefined) throw refusal;
  }
  return budget || caps.length > 0;
}

function hasOverrideEndpoint(adapter: BaseAdapter): boolean {
  try { return adapter.providerOverride()?.baseUrl !== undefined; }
  catch { return true; } // malformed: the adapter refuses it with its own text
}

/** Harnesses whose own flag keeps the limit in a session: a Claude Code
 * session is a `-p` process, which applies `--max-budget-usd` as a run's
 * does. No meter is opened for them. Live on 2026-12-23 (Linux, Claude
 * Code on its own login): a limit of 0.05 USD ended the first turn and
 * refused the second with `error_max_budget_usd`, and a resume started from
 * the recorded 0.21 USD. Z.AI runs the same binary but is not in the set:
 * Claude Code's flag prices Anthropic's models only, so the provider meter
 * keeps a Z.AI session's limit (session-budget-carriers.ts). */
export const NATIVE_SESSION_BUDGET: ReadonlySet<string> = new Set(["claude"]);

const spentRefusal = (id: string | undefined, spent: number, limit: number): UsageRefusalError => new UsageRefusalError(
  `session ${id} has reached its spend limit: ${spent} USD spent of ${limit} USD; resume it with a higher --max-budget-usd, or start a new session`);

/** The native carrier: the process gets what is left of the limit as its
 * own flag (the launch reads `runLike.maxBudgetUsd`), and the cost its end
 * event reports is added to the session's record. */
function nativeSessionBudget(input: SessionMeterInput): SessionMeter {
  const limit = input.maxBudgetUsd!;
  const before = resumeSessionSpend(input.registryPath, input.resumeId);
  const spentBefore = before?.spent_usd ?? 0;
  // Six decimals, the precision spend is recorded at: rounding to cents
  // passed 0.01 for 0.006 left (overspend) and refused with 0.004 left.
  const left = Number((limit - spentBefore).toFixed(6));
  if (left <= 0) throw spentRefusal(input.resumeId, spentBefore, limit);
  if (input.runLike !== undefined) input.runLike.maxBudgetUsd = left;
  return {
    end: async () => {
      const id = input.resumeId ?? SESSION_ANNOUNCED.id, cost = SESSION_ANNOUNCED.costUsd;
      if (id === null) return [];
      const turns = SESSION_ANNOUNCED.turns;
      if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) {
        // No turn started: the process sent no model request, so the record stands as it is.
        if (turns === 0) return [];
        // A turn ran and its cost is not known. Left out of the record, a
        // resume started from an amount that understated the spend. The
        // record is marked, and a resume under a limit is refused.
        const reason = `a session process ended after ${turns} turn(s) without reporting its cost`;
        const unmarked = recordSessionSpend(input.registryPath, id, { limit_usd: limit, spent_usd: spentBefore, requests: before?.requests ?? 0, unpriced: reason });
        return [`codemux: the harness reported no cost for this session process (${turns} turn(s)), so the session's spend is unknown and its spend limit cannot be kept; ` +
          "a resume with --max-budget-usd is refused", ...unmarked];
      }
      const spent = Number((spentBefore + cost).toFixed(6));
      // A failed write is reported, never thrown: this runs in the session's teardown, before its record is released (review 30).
      const unrecorded = recordSessionSpend(input.registryPath, id, { limit_usd: limit, spent_usd: spent, requests: before?.requests ?? 0 });
      return [`codemux: session spend: ${spent} of ${limit} USD`, ...unrecorded];
    },
  };
}

/** The request an own-configuration route is read with (src/own-route.ts). */
function routeRequest(adapter: BaseAdapter, model: string | undefined, left: number | undefined, runLike: RunRequest | undefined): RunRequest {
  const named = model ?? runLike?.model;
  return {
    agent: adapter.id, prompt: "", ...(named === undefined ? {} : { model: named }), ...(left === undefined ? {} : { maxBudgetUsd: left }),
    ...(runLike?.cwd === undefined ? {} : { cwd: runLike.cwd }),
    ...(runLike?.hermetic === true ? { hermetic: true } : {}), ...(runLike?.passthroughEnv === undefined ? {} : { passthroughEnv: runLike.passthroughEnv }),
  };
}

/** Why this session's own login has no meter. Returns without throwing when its own configuration names an endpoint. */
function ownRouteRefusal(adapter: BaseAdapter, request: RunRequest): UsageRefusalError | undefined {
  if (RUN_ONLY_OWN_ROUTE_AGENTS.has(adapter.id)) return ownLoginRefusal(adapter.id);
  if (adapter.defaultRouteUpstream(request) !== null) return undefined;
  const hidden = adapter.defaultRouteRefusal(request);
  if (hidden === null) return ownLoginRefusal(adapter.id);
  return new UsageRefusalError(`${adapter.id} keeps --max-budget-usd through codemux's provider meter, and this session has none: ${hidden}; remove that setting, or name the endpoint with a provider override`);
}

function ownLoginRefusal(agent: string): UsageRefusalError {
  return new UsageRefusalError(
    `--max-budget-usd on a session needs a provider override for ${agent}: codemux's provider meter keeps the limit, ` +
    "and this harness's own login does not pass through it on a session; use run, or set the provider override");
}

/** Opens the meter a session needs, or returns null when it needs none.
 * Runs after the session's identity is settled and before anything is
 * prepared for the launch. */
export function openSessionMeter(adapter: BaseAdapter, input: SessionMeterInput): SessionMeter | null {
  const budget = input.maxBudgetUsd !== undefined;
  const wanted = sessionWantsMeter(adapter, input.maxBudgetUsd, routeRequest(adapter, input.model, undefined, input.runLike));
  // The events only the meter can read; a network-restricted sandbox leaves it nothing to read.
  const reader = input.networkRestricted && !wanted ? null : sessionStreamReader(adapter.id, input.runLike?.tools === "none");
  // A cap no session has proven stays the adapter's to refuse: no meter opens that would let it pass.
  if (!wanted && (reader === null || !hasOverrideEndpoint(adapter) || sessionMeterCaps(adapter).length > 0)) return null;
  if (budget && NATIVE_SESSION_BUDGET.has(adapter.id)) return nativeSessionBudget(input);
  const own = budget && SESSION_BUDGET_HARNESSES.has(adapter.id);
  const notice = own && isUnproven("session.max-budget-usd", adapter.id) ? [unprovenNotice("session.max-budget-usd", adapter.id)] : [];
  if (own && adapter.id !== "zai") {
    const recorded = resumeSessionSpend(input.registryPath, input.resumeId);
    if ((recorded?.spent_usd ?? 0) >= input.maxBudgetUsd!) throw spentRefusal(input.resumeId, recorded!.spent_usd, input.maxBudgetUsd!);
    const carrier = openSessionCarrier(adapter, { limitUsd: input.maxBudgetUsd!, before: recorded, model: input.model, runLike: input.runLike,
      registryPath: input.registryPath, resumeId: input.resumeId, printOnly: input.printOnly });
    return { ...(carrier.onLimit === undefined ? {} : { onLimit: (stop) => carrier.onLimit!(stop) }), end: async () => [...notice, ...await carrier.end()] };
  }
  let upstream: string | undefined;
  try { upstream = adapter.providerOverride()?.baseUrl; }
  catch { return null; } // malformed: the adapter refuses it with its own text
  const before = budget ? resumeSessionSpend(input.registryPath, input.resumeId) : null;
  const spentBefore = before?.spent_usd ?? 0;
  const left = budget ? Number((input.maxBudgetUsd! - spentBefore).toFixed(6)) : undefined;
  if (left !== undefined && left <= 0) throw spentRefusal(input.resumeId, spentBefore, input.maxBudgetUsd!);
  const request = routeRequest(adapter, input.model, left, input.runLike);
  // Z.AI: the meter keeps the limit, in front of the override or of Z.AI's own endpoint; Claude Code's own flag is not passed.
  if (own && input.runLike !== undefined) delete input.runLike.maxBudgetUsd;
  const metered = adapter.meteredCommand;
  const meter = openRunMeter(adapter, request, { networkRestricted: input.networkRestricted, printOnly: input.printOnly, streamHooks: reader?.hooks,
    ...(own ? { meterKeepsBudget: true, ...(upstream === undefined ? { ownUpstream: ZAI_BASE_URL } : {}) } : {}) });
  // A meter opened for the events alone changes nothing the adapter validates or launches.
  if (!wanted) adapter.meteredCommand = metered;
  if (meter === null) {
    if (!wanted) return null; // nothing asked for a meter but the events, and this launch has no place for one
    const hidden = budget ? adapter.defaultRouteRefusal(request) : null;
    if (hidden !== null) throw new UsageRefusalError(`${adapter.id} keeps --max-budget-usd through codemux's provider meter, and this session has none: ${hidden}; remove that setting, or name the endpoint with a provider override`);
    if (budget) throw ownLoginRefusal(adapter.id);
    // A cap with no meter (a sandbox without loopback is refused inside openRunMeter).
    throw new UsageRefusalError(`${adapter.id} keeps its provider token cap through codemux's provider meter, and this session has none`);
  }
  if (upstream !== undefined) {
    const local = routedBaseUrl(adapter.meterRouteKey(), adapter.id, upstream)!;
    rememberSessionMeterUpstream(local, upstream);
    for (const override of input.overrides) if (override !== null && override.baseUrl === upstream) override.baseUrl = local;
  }
  return {
    ...(reader === null ? {} : { streams: reader.streams, attach: reader.attach }),
    end: async () => {
      reader?.attach(null);
      const read = await meter.end();
      if (read === null) return notice;
      if (!wanted) return []; // a meter opened for the events alone reports nothing
      const { summary, policy } = read;
      const id = input.resumeId ?? SESSION_ANNOUNCED.id;
      const lines = notice.concat(meterReadingLines(summary, policy, spentBefore).map((line) => line.startsWith("codemux: the run reached its spend limit of ")
        ? `codemux: the session reached its spend limit of ${input.maxBudgetUsd} USD; no further model request is sent` : line));
      if (budget && id !== null) {
        const charged = summary.pricedRequests ?? summary.records.filter((record) => record.costUsd !== null).length;
        // A response the meter could not price stopped it: what that response cost is in no amount.
        const unknown = summary.stop === "budget-unpriced" ? "a model response could not be priced" : null;
        lines.push(...recordProcessSpend(input.registryPath, id, before, { limitUsd: input.maxBudgetUsd!, spentUsd: spentBefore + summary.spentUsd, requests: charged, unknown }));
      }
      return lines;
    },
  };
}
