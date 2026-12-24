/**
 * The endpoint a harness's own configuration sends its model requests to,
 * for harnesses that serve several providers (Aider, Goose, OpenHands),
 * for Qwen Code on a login that names a base URL and for Gemini CLI on an
 * API-key login.
 *
 * Two things use it. The default-route provider meter
 * (src/provider-meter/launch.ts) stands in front of that endpoint on a
 * launch without a provider override: it reads the served model and keeps
 * --max-budget-usd. `--sandbox-provider-net` takes its one allowed host
 * from it.
 *
 * Only the endpoint and the model are read. No key is read, copied or
 * moved: the harness keeps sending its own credential, and the meter
 * forwards it unread. Where the endpoint is not known the route is
 * `unknown`, with the reason a refusal prints.
 */
import { join, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { sanitizeEnvironment } from "./environment.js";
import { readUtf8FileBounded } from "./file-io.js";
import { openhandsNeedsSettings } from "./openhands-plain-settings.js";
import { gooseDeliveryEnv, gooseRoute } from "./own-route-goose.js";
import { resolveLitellm, type LitellmModel } from "./own-route-litellm.js";
import { litellmCacheFile } from "./own-route-litellm-cache.js";
import { droidRoute } from "./own-route-droid.js";
import { assertNoAiderProjectExecutionConfig } from "./project-safety.js";
import { validateWorkingDirectory } from "./validation.js";
import { geminiRoute } from "./own-route-gemini.js";
import { qwenRoute } from "./own-route-qwen.js";
import { isModelRequestPath } from "./provider-meter/admission.js";
import { ROUTED_BASE, type MeterRoute } from "./provider-meter/routes.js";
import type { AgentId, RunRequest } from "./types.js";

/** `routes` is set when the run's models go to different endpoints: `upstream` is then the
 * placeholder base of a routed meter (provider-meter/routes.ts). */
export type OwnRoute = { upstream: string; routes?: MeterRoute[] } | { unknown: string } | null;
export interface OwnRouteDelivery {
  /** Variables that point the harness at the meter. */
  env: Record<string, string>;
  /** Ambient variables the delivery would otherwise turn into settings. */
  omit: readonly string[];
}
/**
 * The two environments a route is read from. A route names where the
 * harness process will send its requests, so every location and setting
 * the harness resolves for itself comes from `child`: the sanitized
 * environment that process receives, with the names the run passes
 * (`--pass-env`). `operator` is codemux's own environment. A carrier reads
 * it only for what codemux itself reads from it and hands to the run
 * (settings the adapter copies into a private directory, codemux's cache).
 */
export interface RouteEnvironment { child: Record<string, string>; operator: NodeJS.ProcessEnv }
interface Carrier {
  route(request: RunRequest | undefined, environment: RouteEnvironment): OwnRoute;
  /** `provided` names the variables the adapter itself sets for this launch. */
  deliver(local: string, provided: readonly string[], environment: NodeJS.ProcessEnv, passed: readonly string[]): OwnRouteDelivery;
}

export const OPENAI_ENDPOINT = "https://api.openai.com/v1";
const MAX_CONFIG_BYTES = 4 * 1024 * 1024;

/** An http(s) URL without credentials, query or fragment, as spelled; else null. */
export function plainEndpoint(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() !== value || value === "") return null;
  try {
    const url = new URL(value);
    const plain = (url.protocol === "https:" || url.protocol === "http:") && url.username === "" && url.password === "" &&
      url.search === "" && url.hash === "";
    return plain ? value.replace(/\/+$/, "") : null;
  } catch {
    return null;
  }
}

/** The text of a configuration file, null when it does not exist. Throws when it cannot be read. */
function configText(path: string, label: string): string | null {
  try {
    return readUtf8FileBounded(path, { maxBytes: MAX_CONFIG_BYTES, label });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** A home directory that does not exist: a hermetic run reads none of the operator's files. */
const NO_HOME = "/nonexistent-codemux-home";
const AIDER_SETTINGS = fileURLToPath(new URL("../resources/aider-model-settings.yml", import.meta.url));
const AIDER_CONFIG = fileURLToPath(new URL("../resources/aider-empty.yml", import.meta.url));
/** litellm providers that sign each request for its host (AWS Signature V4). The meter
 * forwards a request under the provider's host name, so the signature made for the
 * loopback address no longer matches and the provider refuses the request. */
const SIGNED_PROVIDER = /^(bedrock|sagemaker)/;

/** The endpoint of every model of the run, from the harness's own litellm: one, or one route per model. */
export function litellmRoute(name: string, answer: ReturnType<typeof resolveLitellm>): OwnRoute {
  if (answer === null) return null;
  if ("failed" in answer) return { unknown: answer.failed };
  if (answer.shared_extra_params === true) {
    return { unknown: `${name}'s model settings define aider/extra_params, which the entry that points ${name} at the meter would replace` };
  }
  if (answer.entries.length === 0) return null;
  const routes: MeterRoute[] = [];
  for (const entry of answer.entries) {
    if (SIGNED_PROVIDER.test(entry.provider ?? "")) {
      return { unknown: `the model ${entry.model} is served by ${entry.provider}, which signs each request for its own host, so a loopback meter cannot stand in front of it` };
    }
    if (entry.upstream === undefined) return { unknown: `for the model ${entry.model}, ${entry.error ?? "litellm names no endpoint"}` };
    const upstream = plainEndpoint(entry.upstream);
    if (upstream === null) return { unknown: `the endpoint of the model ${entry.model} is not a plain http(s) URL` };
    // The request path: what litellm adds to a base URL, after the base URL's own path.
    const path = (entry.path ?? "").split("?")[0]!;
    if (entry.path !== undefined && !isModelRequestPath(`${new URL(upstream).pathname.replace(/\/+$/, "")}${path}`)) {
      return { unknown: `the model ${entry.model} is served by ${entry.provider}, whose requests (${path || "/"}) are in a format the meter does not read` };
    }
    routes.push({ upstream, path, model: entry.wire_model ?? null });
  }
  const upstreams = new Set(routes.map((route) => route.upstream));
  if (upstreams.size === 1) return { upstream: routes[0]!.upstream };
  // Different endpoints: one meter routes each request by its path and model (provider-meter/routes.ts).
  const whole = answer.entries.find((_entry, at) => routes[at]!.path === "");
  if (whole !== undefined) {
    return { unknown: `${name} would send its models to different endpoints, and ${whole.provider} takes its base URL as the whole request URL, which leaves the meter no path to tell the requests apart` };
  }
  return { upstream: ROUTED_BASE, routes };
}

/** The environment the harness process gets from this run (src/environment.ts). */
export function childEnvironment(agent: AgentId, request: RunRequest | undefined, environment: NodeJS.ProcessEnv): Record<string, string> {
  return sanitizeEnvironment(agent, environment as Record<string, string>, request?.passthroughEnv ?? []);
}

/** The environment the litellm helper runs in: the child's, without a home under --hermetic. */
const helperEnvironment = (request: RunRequest | undefined, child: Record<string, string>): Record<string, string> =>
  request?.hermetic === true ? { ...child, HOME: NO_HOME } : child;

/**
 * Aider 0.86.2 sends every request through litellm. The helper asks Aider
 * for the models of the run (its aliases, its default from the keys it
 * finds, the weak and editor models), with the files Aider itself loads,
 * and litellm for the endpoint of each (src/own-route-litellm.ts). The
 * helper runs Aider's own argument parser with the flags the run passes,
 * so a model or an API base named in a `.aider.conf.yml`, in an `AIDER_*`
 * variable or in a `.env` file counts as it does in the run.
 * Aider is pointed at the meter with `api_base` in the `aider/extra_params`
 * entry of the run's model settings file (src/aider-run-files.ts), which
 * litellm puts before every variable and every provider default.
 *
 * The helper is a process of the operator outside the sandbox, and without
 * `--hermetic` it loads the project's `.aider.conf.yml`, `.env` and model
 * settings. Those are the files a plain Aider launch is refused for
 * (project-safety.ts), so the refusal is made here, before the helper
 * starts: no file of a refused directory reaches it. A hermetic helper
 * reads none of them, and `--experiment-project-settings` accepts them.
 */
const aider: Carrier = {
  route(request, { child, operator }) {
    if (request?.hermetic !== true && request?.experimentProjectSettings !== true) {
      // A working directory that cannot be used holds no file to load, and
      // no process starts in it; the request validation refuses it by name.
      let cwd: string | null = null;
      try { cwd = validateWorkingDirectory(request?.cwd) ?? process.cwd(); } catch { /* refused by the validation */ }
      if (cwd !== null) assertNoAiderProjectExecutionConfig(cwd);
    }
    return litellmRoute("Aider", resolveLitellm({
      script: "aider", environment: helperEnvironment(request, child), ...(request?.cwd === undefined ? {} : { cwd: request.cwd }),
      aider: { ...(request?.model === undefined ? {} : { model: request.model }), settings_file: AIDER_SETTINGS, config_file: AIDER_CONFIG, isolated: request?.hermetic === true },
      cacheFile: litellmCacheFile(operator),
    }));
  },
  deliver: () => ({ env: {}, omit: [] }),
};

/** Goose: src/own-route-goose.ts. A declared provider is delivered in a definition file the adapter prepares, not here. */
const goose: Carrier = {
  route: (request, { operator }) => gooseRoute(request, operator), // gooseRoute reads the child's view itself
  deliver: (local, _provided, environment, passed) => ({ env: gooseDeliveryEnv(local, environment, passed), omit: [] }),
};

/**
 * OpenHands 1.16.0 sends every request through litellm. The agent's LLM is
 * stored in `<persistence dir>/agent_settings.json` (`llm.model`,
 * `llm.base_url`), and a summarizing condenser has an LLM of its own.
 * With `--override-with-envs`, which codemux passes when the run names a
 * model, LLM_BASE_URL, LLM_API_KEY and LLM_MODEL each replace the stored
 * field of both (`apply_llm_overrides`, stores/agent_store.py); without
 * the flag the environment is not read. Only the model and the base URL
 * are read here; the endpoint of each comes from OpenHands's own litellm
 * (src/own-route-litellm.ts). The delivery passes the flag with
 * LLM_BASE_URL alone, and removes an ambient LLM_API_KEY and LLM_MODEL
 * from a run that would not have read them.
 *
 * A `--hermetic` run reads no stored settings of the operator. Without a
 * provider override, the adapter plants the stored `llm` block alone in
 * the private home, so the route is the one of that block.
 *
 * Which `agent_settings.json` is read follows the run. A hermetic run and
 * a run with settings of its own (`--effort`, `--tools none`) get a copy
 * the adapter makes from the operator's persistence directory
 * (adapters/openhands.ts, `operatorDirs`), so that directory is read.
 * Every other run reads the directory its own environment names: an
 * OPENHANDS_PERSISTENCE_DIR that is not passed to it (`--pass-env`) does
 * not reach it, and is not read here either.
 */
const openhands: Carrier = {
  route(request, { child, operator }) {
    // A hermetic run carries the stored `llm` block alone into its private home (openhands-plain-settings.ts): no condenser.
    const hermetic = request?.hermetic === true;
    const copied = hermetic || openhandsNeedsSettings({ noTools: request?.tools === "none", effort: request?.effort });
    const source = copied ? operator : child, moved = source.OPENHANDS_PERSISTENCE_DIR;
    if (moved && !isAbsolute(moved)) return { unknown: "OPENHANDS_PERSISTENCE_DIR is not an absolute path" };
    const dir = moved || (source.HOME !== undefined && isAbsolute(source.HOME) ? join(source.HOME, ".openhands") : null);
    const record = (value: unknown): Record<string, unknown> | null =>
      value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
    let agent: Record<string, unknown> | null = null;
    try {
      const text = dir === null ? null : configText(join(dir, "agent_settings.json"), "OpenHands's agent settings");
      agent = text === null ? null : record(JSON.parse(text));
    } catch {
      return { unknown: "OpenHands's agent_settings.json cannot be read" };
    }
    // With a model the run passes --override-with-envs, and the environment replaces both stored fields.
    const model = request?.model, base = model !== undefined && child.LLM_BASE_URL ? child.LLM_BASE_URL : undefined;
    const models: LitellmModel[] = [];
    for (const llm of [record(agent?.llm), hermetic ? null : record(record(agent?.condenser)?.llm)]) {
      const name = model ?? llm?.model, stored = llm?.base_url;
      if (llm !== null && typeof name === "string") models.push({ model: name, api_base: base ?? (typeof stored === "string" && stored !== "" ? stored : null) });
    }
    if (models.length === 0 && model !== undefined) models.push({ model, api_base: base ?? null });
    if (models.length === 0) return null;
    return litellmRoute("OpenHands", resolveLitellm({ script: "openhands", environment: helperEnvironment(request, child), models, cacheFile: litellmCacheFile(operator) }));
  },
  deliver: (local, provided) => ({ env: { LLM_BASE_URL: local }, omit: provided.includes("LLM_MODEL") ? [] : ["LLM_API_KEY", "LLM_MODEL"] }),
};

/** Qwen Code: src/own-route-qwen.ts. The adapter delivers the meter with a flag and the run's settings file, not here. */
const qwen: Carrier = {
  route: (request, environment) => qwenRoute(request, environment, plainEndpoint),
  deliver: () => ({ env: {}, omit: [] }),
};

/** Gemini CLI: src/own-route-gemini.ts. The variable comes before an env file's; the adapter adds the private home that selects API-key authentication. */
const gemini: Carrier = {
  route: (request, environment) => geminiRoute(request, environment, plainEndpoint),
  deliver: (local) => ({ env: { GOOGLE_GEMINI_BASE_URL: local }, omit: [] }),
};

/** Droid: src/own-route-droid.ts. The adapter delivers the meter in the run's --settings file; the variable is the one that carries a literal key (src/droid-provider.ts). */
const droid: Carrier = {
  route: (request, environment) => droidRoute(request, environment, plainEndpoint, "CODEMUX_DROID_PROVIDER_API_KEY"),
  deliver: () => ({ env: {}, omit: [] }),
};

const CARRIERS: Partial<Record<AgentId, Carrier>> = { aider, droid, gemini, goose, openhands, qwen };

/** The route of this run on the harness's own configuration; null when the harness has no carrier or no configuration. */
export function ownRoute(agent: AgentId, request: RunRequest | undefined, environment: NodeJS.ProcessEnv): OwnRoute {
  const carrier = CARRIERS[agent];
  return carrier === undefined ? null : carrier.route(request, { child: childEnvironment(agent, request, environment), operator: environment });
}

/** What points the harness at this run's meter; null when the harness has no carrier. */
export function ownRouteDelivery(agent: AgentId, local: string, provided: readonly string[], environment: NodeJS.ProcessEnv = {}, passed: readonly string[] = []): OwnRouteDelivery | null {
  return CARRIERS[agent]?.deliver(local, provided, environment, passed) ?? null;
}
