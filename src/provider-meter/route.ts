/**
 * The meter routes of this process. While a run's provider meter is up,
 * the override reader hands that run's adapter the meter's loopback URL
 * in place of the override base URL.
 *
 * A route belongs to one run. It is keyed by the environment object the
 * run's adapter reads its override from, then by agent: two adapters
 * built over two environment objects have two routes and two meters,
 * and neither sees the other's. Two overlapping runs of one agent over
 * one environment object cannot be told apart by the override reader, so
 * the second is refused at launch (launch.ts); it is never routed to the
 * first run's meter.
 */
import type { AgentId } from "../types.js";

export type MeterCap = "maxOutputTokens" | "maxContextTokens";

interface MeterRoute {
  /** The override base URL as the operator spelled it. */
  upstream: string;
  /** The meter's base URL. */
  local: string;
  /** Set when the meter holds the operator's key: the stand-in key the
   * harness is given in its place (src/project-command-keys.ts). */
  heldKey?: string;
}

/** Harnesses whose own output names no served model: on an override run
 * the meter's reading is the evidence. */
export const METER_SERVED_AGENTS: ReadonlySet<AgentId> =
  new Set<AgentId>(["aider", "cline", "codex", "droid", "kimi", "opencode", "openhands", "qwen"]);

/** METER_SERVED_AGENTS whose own session record names the model on their
 * own login, where no meter runs: Kimi (adapters/kimi-spend.ts). */
export const RECORD_SERVED_AGENTS: ReadonlySet<AgentId> = new Set<AgentId>(["kimi"]);

/** Harnesses whose own login endpoint can sit behind the meter (the
 * default-route meter, launch.ts): on `run` and `check` the meter reads
 * the served model and keeps --max-budget-usd for them without an
 * override. Their spend limit exists only where a meter runs. */
export const DEFAULT_ROUTE_AGENTS: ReadonlySet<AgentId> = new Set<AgentId>(["codex", "opencode"]);

/** Harnesses that serve several providers and whose own configuration
 * codemux reads for the endpoint (src/own-route.ts): where it names an
 * OpenAI-compatible endpoint, or the OpenAI provider, a `run` or `check`
 * without an override gets the default-route meter in front of it. Qwen
 * Code is here for a login that names a base URL (src/own-route-qwen.ts),
 * Gemini CLI for an API-key login (src/own-route-gemini.ts), Droid for a
 * model of its own customModels list (src/own-route-droid.ts). */
export const OWN_CONFIG_ROUTE_AGENTS: ReadonlySet<AgentId> = new Set<AgentId>(["aider", "droid", "gemini", "goose", "openhands", "qwen"]);

/** The configured logins of an OWN_CONFIG_ROUTE_AGENTS harness that the
 * own-configuration route does not cover and that no narrower parity cell
 * names. A harness listed here keeps its own-login parity cells as gaps: a
 * cell is supported only when every configured login of the harness works.
 * One refused condition is one gap, in the narrowest cell that names it:
 * what Aider, Goose and OpenHands refuse is declared in the run.own-login.*
 * cells (parity/declarations-narrow-refusals.ts), so they have no entry. */
export const OWN_ROUTE_UNCOVERED_LOGINS: Readonly<Partial<Record<AgentId, readonly string[]>>> = {
  droid: ["a Factory login on a Factory model", "a custom model with a key command, extra headers, a Bedrock block or an authentication mode"],
  gemini: ["a Google account login", "Vertex AI"],
  qwen: ["a Qwen OAuth login", "a login type other than openai (anthropic, gemini, vertex-ai)", "an openai login that names no base URL", "settings that name more than one endpoint"],
};

/** Harnesses whose own-configuration meter would be delivered on `run`
 * and `check` only: a session and a TUI launch of theirs build their Kimi
 * home on another path, which does not carry the meter's URL, so they get
 * no default-route meter and keep refusing what only it carries. Kimi's
 * route for an API-key provider entry (src/own-route-kimi.ts) is written
 * and has no live run, so no carrier of src/own-route.ts names it yet and
 * no launch starts that meter. Qwen's meter is delivered by a flag and a
 * settings file that only its `run` and `check` command carries. Gemini's
 * needs a private home that selects API-key authentication, which only
 * its `run` and `check` command prepares for this route. Droid's is
 * delivered in a settings file that only its `run` and `check` command
 * writes for this route. */
export const RUN_ONLY_OWN_ROUTE_AGENTS: ReadonlySet<AgentId> = new Set<AgentId>(["droid", "gemini", "kimi", "qwen"]);

/** Harnesses with no spend limit of their own whose --max-budget-usd the
 * meter keeps, each proven by a live run (parity/reasons-meter-route.ts):
 * the default-route harnesses on their own login, the others on a
 * provider-override run. The limit exists only where a meter runs. */
export const METER_BUDGET_AGENTS: ReadonlySet<AgentId> = new Set<AgentId>([
  ...DEFAULT_ROUTE_AGENTS, "agy", "aider", "cline", "copilot", "droid", "goose", "gemini", "kimi", "openhands", "qwen",
]);

/** Harnesses whose --max-budget-usd codemux keeps without a meter, from
 * the harness's own record of the run, and only where the adapter says so
 * (recordsBudget): Cursor, on run and check (adapters/cursor-spend.ts).
 * agy and Kimi keep theirs the same way on their own login, beside the
 * meter of their override route (adapters/kimi-spend.ts).
 * Anywhere else the flag is refused, as for a meter-kept limit with no
 * meter. */
export const RECORD_BUDGET_AGENTS: ReadonlySet<AgentId> = new Set<AgentId>(["cursor"]);

/** Harnesses that report no dollar cost and name their own served model:
 * a provider-override run of theirs gets the meter for its cost estimate
 * (estimate.ts). The METER_SERVED_AGENTS are metered already. */
export const METER_COST_AGENTS: ReadonlySet<AgentId> = new Set<AgentId>(["agy", "copilot", "gemini"]);

/** The token caps the meter enforces because the harness has no carrier. */
export const METER_CAPS: Partial<Record<AgentId, readonly MeterCap[]>> = {
  agy: ["maxOutputTokens", "maxContextTokens"],
  aider: ["maxContextTokens"],
  codex: ["maxOutputTokens"],
  droid: ["maxContextTokens"],
  gemini: ["maxContextTokens"],
  openhands: ["maxOutputTokens", "maxContextTokens"],
};

const routes = new WeakMap<object, Map<AgentId, MeterRoute>>();
/** Default-route meters, keyed like the override routes: the harness's own
 * login endpoint behind the meter of the run over that environment object. */
const defaultRoutes = new WeakMap<object, Map<AgentId, string>>();

/** Registers a run's default-route meter; false when that environment's agent already has one. */
export function openDefaultMeterRoute(environment: object, agent: AgentId, local: string): boolean {
  const own = defaultRoutes.get(environment) ?? new Map<AgentId, string>();
  if (own.has(agent)) return false;
  own.set(agent, local);
  defaultRoutes.set(environment, own);
  return true;
}

export function closeDefaultMeterRoute(environment: object, agent: AgentId, local: string): void {
  const own = defaultRoutes.get(environment);
  if (own?.get(agent) === local) own.delete(agent);
}

/** The meter URL an adapter delivers on a run without an override, or
 * undefined when the run over this environment object has no default-route meter. */
export function defaultMeterUrl(environment: object, agent: AgentId): string | undefined {
  return defaultRoutes.get(environment)?.get(agent);
}

/** Whether a run over this environment object already holds the agent's route. */
export function meterRouteOpen(environment: object, agent: AgentId): boolean {
  return routes.get(environment)?.has(agent) === true;
}

/** Registers a run's route; false when that environment's agent already has one. */
export function openMeterRoute(environment: object, agent: AgentId, route: MeterRoute): boolean {
  const own = routes.get(environment) ?? new Map<AgentId, MeterRoute>();
  if (own.has(agent)) return false;
  own.set(agent, route);
  routes.set(environment, own);
  return true;
}

export function closeMeterRoute(environment: object, agent: AgentId, local: string): void {
  const own = routes.get(environment);
  if (own?.get(agent)?.local === local) own.delete(agent);
}

/** The base URL an adapter delivers: the meter's while the run over this
 * environment object holds a route for this override, else the override's own. */
export function routedBaseUrl(environment: object, agent: AgentId, baseUrl: string | undefined): string | undefined {
  const route = routes.get(environment)?.get(agent);
  return route !== undefined && route.upstream === baseUrl ? route.local : baseUrl;
}

/** The key an adapter delivers: the route's stand-in while the meter of
 * the run over this environment object holds the operator's key, else the
 * key itself. */
export function routedApiKey(environment: object, agent: AgentId, baseUrl: string | undefined, apiKey: string | undefined): string | undefined {
  const route = routes.get(environment)?.get(agent);
  return route?.heldKey !== undefined && route.upstream === baseUrl ? route.heldKey : apiKey;
}

/** Whether the meter of the run over this environment object holds the agent's provider key. */
export function meterHoldsKey(environment: object, agent: AgentId): boolean {
  return routes.get(environment)?.get(agent)?.heldKey !== undefined;
}

/** The endpoints behind this process's session meters, by meter URL. A
 * session's meter lives as long as the session process, and the session
 * names its record and its provider home by the operator's endpoint, never
 * by the meter's loopback address (session/session-meter.ts). Entries stay
 * for the life of the process: the end path still names the home after
 * the meter closed. */
const sessionUpstreams = new Map<string, string>();
export function rememberSessionMeterUpstream(local: string, upstream: string): void { sessionUpstreams.set(local, upstream); }
/** The operator's endpoint behind a session meter's URL, or the URL itself. */
export function sessionMeterUpstream(baseUrl: string): string { return sessionUpstreams.get(baseUrl) ?? baseUrl; }

/** Whether the provider meter enforces this cap for this agent's runs. */
export function meterCarriesCap(agent: AgentId, cap: MeterCap): boolean {
  return METER_CAPS[agent]?.includes(cap) === true;
}
