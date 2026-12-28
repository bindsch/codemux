/**
 * The provider meter's place in a launch. `openRunMeter` runs before the
 * adapter validates the request: it decides whether this run gets a meter,
 * starts it, and opens the route that makes the adapter deliver the
 * meter's URL (route.ts). `finish` runs after the adapter processed the
 * result: it closes the meter and writes what it read into the result.
 *
 * A run gets a meter when it has a provider override and one of:
 * - the harness reports no served model of its own (METER_SERVED_AGENTS);
 * - the override sets a token cap the harness cannot carry (METER_CAPS);
 * - the run sets --max-budget-usd and the harness has no spend limit.
 *
 * The harness reaches the meter on 127.0.0.1, so a sandbox without
 * network cannot use it. Such a run goes without a served model; a cap or
 * a spend limit that needs the meter is refused there instead of dropped.
 * Experiment runs keep their own evidence path and get no meter.
 *
 * A run under --experiment-project-settings whose project sets commands
 * (src/project-command-keys.ts) needs the meter for another reason: the
 * meter holds the override's key, and the harness gets a stand-in. That
 * holds for every harness with the flag, also one that gets no meter
 * for any of the reasons above.
 */
import { randomBytes } from "node:crypto";
import type { BaseAdapter } from "../adapters/base.js";
import { priceFor, type ModelPrice } from "../complete/prices.js";
import { placeholderLoopbackUrl } from "../loopback-base-url.js";
import type { ProviderOverride } from "../provider-override.js";
import { appendDiagnostic, envelopePastCaptureBound } from "../result-envelope/common.js";
import { sandboxRestrictsNetwork } from "../sandbox.js";
import { resolveSandboxOptionsForAgent } from "../sandbox-policy.js";
import type { LaunchOptions } from "../launch.js";
import type { AgentId, RunRequest, RunResult } from "../types.js";
import { asRunSecret } from "../run-secrets.js";
import { UsageRefusalError } from "../validation.js";
import { stopMessage, type MeterPolicy } from "./policy.js";
import { fillTokenCounts, meterLengthStop, meterTokenCounts } from "./usage-fill.js";
import { truncationLine } from "../answer-complete.js";
import { meterEstimate, writeMeterEstimate } from "./estimate.js";
import { ProviderMeter, type MeterSummary } from "./proxy.js";
import { uncountedLine } from "./records.js";
import { ownRoute } from "../own-route.js";
import { CACHE_CONTROL_PATHS, routeRequests } from "./routes.js";
import { projectCommandKeys, projectCommandsRefusal } from "../project-command-keys.js";
import { closeDefaultMeterRoute, closeMeterRoute, DEFAULT_ROUTE_AGENTS, defaultMeterUrl, METER_CAPS, METER_COST_AGENTS, METER_SERVED_AGENTS, meterHoldsKey, meterRouteOpen, openDefaultMeterRoute, openMeterRoute, OWN_CONFIG_ROUTE_AGENTS, RUN_ONLY_OWN_ROUTE_AGENTS } from "./route.js";

export { METER_CAPS, METER_SERVED_AGENTS };

/** Harnesses that keep a spend limit themselves. */
const NATIVE_BUDGET_AGENTS: ReadonlySet<AgentId> = new Set<AgentId>(["claude", "zai", "pi"]);

export interface RunMeter {
  /** Closes the meter and writes its reading into the processed result. */
  finish(result: RunResult, request: RunRequest): Promise<RunResult>;
  /** Closes the meter without a result (a refused or failed launch). */
  close(): Promise<void>;
  /** Closes the meter of a launch that has no run result (a TUI) and
   * returns what it read; null when nothing listened or it closed before. */
  end(): Promise<{ summary: MeterSummary; policy: MeterPolicy } | null>;
}

export interface RunMeterOptions {
  /** The sandbox has no network the harness could reach loopback through. */
  networkRestricted: boolean;
  /** A print-only launch: the route opens so the argv is the run's, but nothing listens. */
  printOnly: boolean;
  /** The meter keeps the override's key and the harness gets a stand-in. */
  holdKey?: boolean;
  /** A session's readers of each response (session/meter.ts). With them a
   * provider override gets a meter even where no cap or limit asks for one. */
  streamHooks?: Pick<MeterPolicy, "onStreamValue" | "onSettled"> | undefined;
  /** The launch has no harness flag for the spend limit (a TUI launch, a session of a harness
   * whose own limit is a headless run's): the meter keeps it for the NATIVE_BUDGET_AGENTS too. */
  meterKeepsBudget?: boolean;
  /** The endpoint the harness's own key uses, where the caller knows it and the adapter has no
   * default route of its own (Z.AI): the default-route meter stands in front of it. */
  ownUpstream?: string;
  /** A `run` or `check` launch: the only launches that deliver the meter of the RUN_ONLY_OWN_ROUTE_AGENTS. */
  runLaunch?: boolean;
}

function meterPrice(adapter: BaseAdapter, override: ProviderOverride, request: RunRequest): (model: string | null) => ModelPrice | null {
  const operator = adapter.providerPrice();
  const listed = (model: string | null | undefined): ModelPrice | null => {
    if (model === null || model === undefined) return null;
    // The whole listed price, long-context tier included: the meter prices
    // one request at a time, which is where that tier applies. Charging the
    // base rate for a long prompt would admit requests past the limit
    // (review of 2026-12-09).
    return priceFor(model, null);
  };
  // The launch's own precedence: `--model` selects the model, and the
  // override's model is the default when the request names none.
  if (operator === null && listed(request.model ?? override.model) === null) {
    const prefix = `CODEMUX_${adapter.id.toUpperCase()}_PROVIDER_`;
    throw new UsageRefusalError(
      `--max-budget-usd on a ${adapter.id} provider override needs a price: set ${prefix}INPUT_USD_PER_MTOK and ` +
      `${prefix}OUTPUT_USD_PER_MTOK, or name a model in codemux's price table`
    );
  }
  return (model) => operator ?? listed(model);
}

/** The price every metered run estimates its cost with, limit or not: the
 * operator's stated price, else codemux's table for the served model. */
function estimatePrice(adapter: BaseAdapter): { price(model: string | null): ModelPrice | null; priceStated: boolean } {
  const operator = adapter.providerPrice();
  return { price: (model) => operator ?? (model === null ? null : priceFor(model, null)), priceStated: operator !== null };
}

/** The meter for one launch, with the launch's own sandbox policy deciding reachability. */
export function openLaunchMeter(adapter: BaseAdapter, request: RunRequest, options: LaunchOptions): RunMeter | null {
  const networkRestricted = options.sandbox && (request.sandboxNoNet === true || request.sandboxTrust === "untrusted" ||
    sandboxRestrictsNetwork(resolveSandboxOptionsForAgent(request.agent, options.requestedAutonomy, options.sandboxPolicyOverrides, adapter.providerOverride() !== null)));
  // On a launch that carries a provider key, project settings that run
  // commands are accepted only where the meter holds it (src/project-command-keys.ts).
  const commands = adapter.carriesProviderKey(request.passthroughEnv) ? projectCommandKeys(request) : null;
  const meter = openRunMeter(adapter, request, { networkRestricted, printOnly: options.printSandbox === true, holdKey: commands !== null, runLaunch: true });
  if (commands !== null && !meterHoldsKey(adapter.meterRouteKey(), adapter.id)) {
    void meter?.close();
    throw projectCommandsRefusal(commands);
  }
  return meter;
}

export function openRunMeter(adapter: BaseAdapter, request: RunRequest, options: RunMeterOptions): RunMeter | null {
  if (!adapter.capabilities().supportsProviderOverride) return null;
  // From here the adapter validates as a metered one: this launch either
  // puts the meter in place or refuses what only the meter can carry.
  adapter.forMeteredCommand();
  let override: ProviderOverride | null;
  try { override = adapter.providerOverride(); }
  // A malformed override is the adapter's refusal to make, with its own text.
  catch { return null; }
  if (override?.baseUrl === undefined) return override === null ? openDefaultRouteMeter(adapter, request, options) : null;
  const caps = (METER_CAPS[adapter.id] ?? []).filter((cap) => override[cap] !== undefined);
  const budget = request.maxBudgetUsd !== undefined && (!NATIVE_BUDGET_AGENTS.has(adapter.id) || options.meterKeepsBudget === true);
  // `--effort none` on a harness whose only off switch is the meter's request rewrite.
  const thinkingOff = adapter.meterThinkingOffModels(request);
  const carried = budget ? "--max-budget-usd" : caps.length === 0 && thinkingOff !== null ? "--effort none" : "its provider token cap";
  if (request.experimentMcp !== undefined) {
    // An experiment run keeps its own evidence path and gets no meter.
    if (caps.length === 0 && !budget && thinkingOff === null) return null;
    throw new UsageRefusalError(`${adapter.id} carries ${carried} through codemux's provider meter, which an --experiment-mcp run does not use`);
  }
  // A launch whose key the meter must hold gets a meter on every harness (src/project-command-keys.ts).
  const holds = options.holdKey === true && override.apiKey !== undefined;
  if (caps.length === 0 && !budget && !holds && options.streamHooks === undefined && !METER_SERVED_AGENTS.has(adapter.id) && !METER_COST_AGENTS.has(adapter.id)) return null;
  if (options.networkRestricted) {
    if (caps.length === 0 && !budget && thinkingOff === null) return null;
    throw new UsageRefusalError(
      `${adapter.id} carries ${carried} through codemux's provider meter, a loopback HTTP proxy, ` +
      "and refuses --sandbox-no-net, --sandbox-provider-net and --sandbox-trust untrusted"
    );
  }
  const policy: MeterPolicy = {
    ...(caps.includes("maxOutputTokens") ? { maxOutputTokens: override.maxOutputTokens } : {}),
    ...(caps.includes("maxContextTokens") ? { maxContextTokens: override.maxContextTokens } : {}),
    ...(thinkingOff !== null ? { geminiThinkingOffModels: thinkingOff } : {}),
    ...(budget ? { budget: { limitUsd: request.maxBudgetUsd!, price: meterPrice(adapter, override, request) } } : {}),
    ...estimatePrice(adapter), ...options.streamHooks,
  };
  // A route belongs to one run (route.ts). A second overlapping run over
  // the same environment object would be handed the first run's meter:
  // its requests would be charged to the first run and would fail when
  // that run closed its meter. It is refused, before anything listens.
  const key = adapter.meterRouteKey();
  if (meterRouteOpen(key, adapter.id)) {
    throw new UsageRefusalError(
      `${adapter.id} already has a provider-override run with a provider meter in this process over the same environment; ` +
      "run them one at a time, or build each run's adapter over its own environment object"
    );
  }
  // The stand-in is random per run and worth nothing outside this meter.
  const held = holds && override.apiKey !== undefined
    ? { standIn: asRunSecret(`codemux-held-key-${randomBytes(16).toString("hex")}`), key: override.apiKey } : undefined;
  const meter = options.printOnly ? null : new ProviderMeter(override.baseUrl, policy, undefined, undefined, held);
  const local = meter?.start() ?? placeholderLoopbackUrl(override.baseUrl);
  openMeterRoute(key, adapter.id, { upstream: override.baseUrl, local, heldKey: held?.standIn });
  let closed = false;
  const close = async (): Promise<MeterSummary | null> => {
    if (closed) return null;
    closed = true;
    closeMeterRoute(key, adapter.id, local);
    return meter === null ? null : await meter.finish();
  };
  return {
    close: async () => { await close(); },
    end: async () => { const summary = await close(); return summary === null ? null : { summary, policy }; },
    finish: async (result, finished) => {
      const summary = await close();
      return summary === null ? result : withMeterReading(result, finished, summary, policy);
    },
  };
}

/** Harnesses whose default-route meter also supplies the served model. */
export const DEFAULT_ROUTE_SERVED_AGENTS = DEFAULT_ROUTE_AGENTS;

/** The meter of a run on the harness's own login: the harness is pointed
 * at the loopback meter, which forwards every request, credentials
 * included and unread, to the endpoint that login uses anyway. It reads
 * the served model and keeps --max-budget-usd, as on an override run. */
function openDefaultRouteMeter(adapter: BaseAdapter, request: RunRequest, options: RunMeterOptions): RunMeter | null {
  if (RUN_ONLY_OWN_ROUTE_AGENTS.has(adapter.id) && options.runLaunch !== true) return null;
  const upstream = options.ownUpstream ?? adapter.defaultRouteUpstream(request);
  if (upstream === null) return null;
  const budget = request.maxBudgetUsd !== undefined && (!NATIVE_BUDGET_AGENTS.has(adapter.id) || options.meterKeepsBudget === true);
  if (request.experimentMcp !== undefined) {
    if (!budget) return null;
    throw new UsageRefusalError(`${adapter.id} carries --max-budget-usd through codemux's provider meter, which an --experiment-mcp run does not use`);
  }
  // Without a limit the meter is there for the served model and the cost estimate.
  if (!budget && !DEFAULT_ROUTE_SERVED_AGENTS.has(adapter.id) && !(OWN_CONFIG_ROUTE_AGENTS.has(adapter.id) && METER_SERVED_AGENTS.has(adapter.id))) return null;
  if (options.networkRestricted) {
    if (!budget) return null;
    throw new UsageRefusalError(
      `${adapter.id} carries --max-budget-usd through codemux's provider meter, a loopback HTTP proxy, ` +
      "and refuses --sandbox-no-net, --sandbox-provider-net and --sandbox-trust untrusted"
    );
  }
  const priced = estimatePrice(adapter);
  // The own-configuration meter holds no key. Without a limit it observes; under one it still forwards cache control calls unread.
  const own = OWN_CONFIG_ROUTE_AGENTS.has(adapter.id) ? ownRoute(adapter.id, request, adapter.meterRouteKey() as NodeJS.ProcessEnv) : null;
  const routes = own !== null && "routes" in own && own.routes !== undefined ? { route: routeRequests(own.routes) } : {};
  const policy: MeterPolicy = { ...(budget ? { budget: { limitUsd: request.maxBudgetUsd!, price: priced.price }, ...(own === null ? {} : { controlPaths: CACHE_CONTROL_PATHS }) }
    : own === null ? {} : { forwardUnread: true }), ...routes, ...priced };
  // A route belongs to one run, as on an override (above): a second
  // overlapping run over the same environment object is refused before
  // anything listens.
  const key = adapter.meterRouteKey();
  if (defaultMeterUrl(key, adapter.id) !== undefined) {
    throw new UsageRefusalError(
      `${adapter.id} already has a metered run in this process over the same environment; ` +
      "run them one at a time, or build each run's adapter over its own environment object"
    );
  }
  const meter = options.printOnly ? null : new ProviderMeter(upstream, policy);
  const local = meter?.start() ?? placeholderLoopbackUrl(upstream);
  openDefaultMeterRoute(key, adapter.id, local);
  let closed = false;
  const close = async (): Promise<MeterSummary | null> => {
    if (closed) return null;
    closed = true;
    closeDefaultMeterRoute(key, adapter.id, local);
    return meter === null ? null : await meter.finish();
  };
  return {
    close: async () => { await close(); },
    end: async () => { const summary = await close(); return summary === null ? null : { summary, policy }; },
    finish: async (result, finished) => {
      const summary = await close();
      return summary === null ? result : withMeterReading(result, finished, summary, policy);
    },
  };
}

/** What a run would refuse about this adapter's override: the adapter's
 * own first refusal line, judged with the caps the run's meter carries in
 * place. Null when a run would accept the override. */
export function runProviderOverrideIssue(adapter: BaseAdapter): string | null {
  const before = adapter.meteredCommand;
  adapter.meteredCommand = true;
  try { return adapter.providerOverrideIssue(); }
  finally { adapter.meteredCommand = before; }
}

/** Writes the meter's reading into a processed result: the served model
 * where the harness named none, the cost estimate beside a null cost, and
 * a failure when a cap stopped the run. */
export function withMeterReading(result: RunResult, request: RunRequest, summary: MeterSummary, policy: MeterPolicy): RunResult {
  const servedModel = result.servedModel ?? summary.servedModel;
  // A spend limit is kept only over requests the meter saw. A run that
  // answered while no model request passed through the meter spent
  // somewhere the meter cannot see, so its limit was not kept.
  const unseen = policy.budget !== undefined && result.success && (summary.modelRequests ?? summary.records.filter((record) => record.wire !== null).length) === 0;
  // A context refusal the harness recovered from (it compacted and went on) is not a failure.
  const failure = summary.stop ?? (unseen ? "budget-unpriced" as const
    : summary.contextRefusals > 0 && !result.success ? "context-cap" as const : null);
  const diagnostic = failure === null ? null : summary.stop !== null ? stopMessage(summary.stop, policy)
    : unseen ? "codemux: the run answered but no model request passed through the provider meter, so the spend limit was not kept"
    : `codemux: ${summary.contextRefusals} model request(s) were refused above the context cap of ${policy.maxContextTokens} tokens`;
  const budget = policy.budget === undefined ? null : {
    limit_usd: policy.budget.limitUsd, spent_usd: summary.spentUsd, cost_source: "provider-meter",
    requests: summary.pricedRequests ?? summary.records.filter((record) => record.costUsd !== null).length,
  };
  let stdout = result.stdout;
  const counts = meterTokenCounts(summary);
  const usage = result.usage === undefined || result.usage === null ? result.usage : { ...result.usage };
  if (usage) fillTokenCounts(usage as unknown as Record<string, unknown>, counts);
  const cut = meterLengthStop(request.agent, summary);
  const truncated = cut && !result.stderr.includes(truncationLine(request.agent)) ? appendDiagnostic(result.stderr, truncationLine(request.agent)) : result.stderr;
  const uncounted = policy.budget === undefined ? null : uncountedLine(summary);
  const stderr = uncounted === null ? truncated : appendDiagnostic(truncated, uncounted);
  if (request.resultJson === true) {
    try {
      const envelope: unknown = JSON.parse(stdout);
      const block = (envelope as { codemux?: unknown } | null)?.codemux;
      // Rewritten only when serializing reproduces the envelope's bytes, so no harness field can change.
      if (typeof block === "object" && block !== null && !Array.isArray(block) && `${JSON.stringify(envelope)}\n` === stdout) {
        const codemux = block as Record<string, unknown>;
        if (codemux.served_model === null || codemux.served_model === undefined) codemux.served_model = servedModel ?? null;
        if (failure !== null) codemux.failure_code = failure;
        if (budget !== null) codemux.budget = budget;
        if (cut && codemux.truncated === false) codemux.truncated = true;
        // Token counts the harness left null (usage-fill.ts); a top-level copy of the block gets the same.
        const top = (envelope as Record<string, unknown>).usage;
        const twin = typeof top === "object" && top !== null && JSON.stringify(top) === JSON.stringify(codemux.usage);
        if (typeof codemux.usage === "object" && codemux.usage !== null && fillTokenCounts(codemux.usage as Record<string, unknown>, counts) && twin) {
          fillTokenCounts(top as Record<string, unknown>, counts);
        }
        const estimate = meterEstimate(summary, policy);
        if (estimate !== null) writeMeterEstimate(envelope as Record<string, unknown>, codemux, estimate);
        const serialized = `${JSON.stringify(envelope)}\n`;
        if (!envelopePastCaptureBound(serialized)) stdout = serialized;
      }
    } catch { /* not an envelope: the result fields below still carry the reading */ }
  }
  return {
    ...result,
    stdout,
    ...(usage ? { usage } : {}),
    ...(servedModel === null || servedModel === undefined ? {} : { servedModel }),
    stderr,
    ...(failure === null ? {} : { success: false, exitCode: result.exitCode || 1, stderr: appendDiagnostic(stderr, diagnostic!) }),
  };
}
