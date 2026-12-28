/**
 * Codex's default route behind codemux's provider meter.
 *
 * Codex sends model requests of its built-in `openai` provider to
 * `https://chatgpt.com/backend-api/codex` on a ChatGPT login and to
 * `https://api.openai.com/v1` on an API key. The config key
 * `openai_base_url` (codex 0.169.0 binary strings; the built-in
 * provider's base URL) moves that endpoint and keeps the login: seen live
 * on 2026-12-09 with codex 0.169.0 on a ChatGPT login, where the meter
 * received `POST /responses` and forwarded it. The meter passes the
 * request on unchanged, the bearer token and account header included, to
 * the same endpoint Codex would have called, and stores and logs neither.
 *
 * The operator's own `config.toml` can select another provider
 * (`model_provider`, directly or through `profile`) or move the built-in
 * one (`openai_base_url`). The route keeps that choice: a provider entry
 * with a `base_url` is metered in place (only its `base_url` is pointed at
 * the meter, the rest of the entry stays the operator's), and a route
 * codemux cannot read has no meter at all (review round 8: a forced
 * `codemux-meter` provider sent a `model_provider = "company"` operator
 * to OpenAI).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readUtf8FileBounded } from "./file-io.js";
import { defaultMeterUrl } from "./provider-meter/route.js";

export const CODEX_CHATGPT_ENDPOINT = "https://chatgpt.com/backend-api/codex";
export const CODEX_API_ENDPOINT = "https://api.openai.com/v1";
/** The provider id of the metered default route in this run's config overrides. */
export const CODEX_METER_PROVIDER_ID = "codemux-meter";

const MAX_CONFIG_BYTES = 4 * 1024 * 1024;
/** A provider id that is safe as a bare key of a `-c` dotted path. */
const BARE_PROVIDER_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** The config keys that decide which endpoint a model request goes to. */
const ROUTE_KEYS = ["model_provider", "model_providers", "profile", "profiles", "openai_base_url"] as const;

/** A run's own route: the endpoint the meter forwards to, and the
 * operator's provider entry it stands in front of (null: the built-in
 * `openai` provider, reached through codemux's own entry).
 *
 * `profile` is set on a built-in route when the config selects a profile:
 * Codex reads `model_provider` from the selected profile before the top
 * level, and a `-c model_provider=...` override sets only the top level,
 * so the override must also set the profile's key (review round 9: a
 * profile with `model_provider = "openai"` kept the run off the meter). */
export interface CodexDefaultRoute { upstream: string; provider: string | null; profile?: string }
/** The route, or why codemux cannot tell where this run's requests go. */
export type CodexRouteReading = { route: CodexDefaultRoute } | { unknown: string };

/** The endpoint this login uses. Only the shape of `auth.json` is read
 * (its mode and whether token fields exist), never a value. A missing or
 * unreadable file counts as the ChatGPT route, Codex's default login.
 *
 * `CODEX_API_KEY` is checked first: `codex exec` authenticates with it
 * ahead of any stored login (the adapter's apiKeyAuth), so such a run
 * calls the API endpoint even beside a ChatGPT `auth.json`. A
 * whitespace-only value is no key, as in the adapter. `OPENAI_API_KEY`
 * in the environment counts only when the file holds no ChatGPT tokens. */
export function codexDefaultRouteUpstream(codexHome: string, environment: NodeJS.ProcessEnv): string {
  if (environment.CODEX_API_KEY?.trim()) return CODEX_API_ENDPOINT;
  let auth: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(codexHome, "auth.json"), "utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) auth = parsed as Record<string, unknown>;
  } catch { /* no file login */ }
  const mode = typeof auth.auth_mode === "string" ? auth.auth_mode.toLowerCase() : "";
  const tokens = auth.tokens !== null && typeof auth.tokens === "object";
  const fileKey = typeof auth.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY !== "";
  const envKey = Boolean(environment.OPENAI_API_KEY);
  if (mode === "apikey" || mode === "api_key" || (!tokens && (fileKey || envKey))) return CODEX_API_ENDPOINT;
  return CODEX_CHATGPT_ENDPOINT;
}

const table = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** An http(s) endpoint without credentials in it, or null. */
function endpoint(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.username === "" && url.password === "" ? value : null;
  } catch {
    return null;
  }
}

/** Why a base URL with a query string gets no default-route meter, or
 * null for one without (review 22). The meter would add the query to
 * every request it forwards, and the meter's URL is in Codex's argv
 * (codexDefaultRouteFlags), where other local users can read it. Whoever
 * read it could then send model requests that carry the operator's
 * `?api-key=...`. A user name or password in the URL is refused by
 * `endpoint` for the same reason. Codex states query parameters in the
 * provider entry's `query_params`, which stays with Codex: the meter
 * forwards the query of each request and holds none of its own. */
function queryRefusal(value: unknown): string | null {
  return typeof value === "string" && value.includes("?")
    ? "carries a query string, which the meter would add to the requests of any local process that reads the meter's address in Codex's arguments; " +
      "state query parameters in the provider's query_params"
    : null;
}

/** A project config layer that sets a route key, or null. Codex merges
 * a trusted project's `.codex/config.toml` files, from the working
 * directory up to the project root (the nearest `.git`; without one, the
 * working directory alone), over the operator's; codemux does not model
 * that merge, so such a layer makes the route unknown. */
function projectRouteLayer(cwd: string, codexHome: string): string | null {
  const dirs: string[] = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    dirs.push(dir);
    if (existsSync(join(dir, ".git"))) break;
    if (dirname(dir) === dir) { dirs.length = 1; break; }
  }
  for (const dir of dirs) {
    const path = join(dir, ".codex", "config.toml");
    if (resolve(dir, ".codex") === resolve(codexHome) || !existsSync(path)) continue;
    try {
      const layer = table(Bun.TOML.parse(readUtf8FileBounded(path, { maxBytes: MAX_CONFIG_BYTES, label: "Codex project config" })));
      if (layer === null || ROUTE_KEYS.some((key) => key in layer)) return path;
    } catch {
      return path;
    }
  }
  return null;
}

/** Where this run's model requests go. `ownConfig` is false on a run
 * whose CODEX_HOME is a private one without the operator's config.toml, and
 * `envKey` on a launch that reads no key from the environment. `loginHome`
 * holds the auth.json when it is not in `codexHome` yet. */
export function codexDefaultRoute(codexHome: string, environment: NodeJS.ProcessEnv, options: { cwd?: string; ownConfig?: boolean; envKey?: boolean; loginHome?: string } = {}): CodexRouteReading {
  const layer = options.cwd === undefined ? null : projectRouteLayer(options.cwd, codexHome);
  if (layer !== null) return { unknown: `the project config ${layer} sets the model provider or its endpoint` };
  let config: Record<string, unknown> = {};
  const path = join(codexHome, "config.toml");
  if (options.ownConfig !== false && existsSync(path)) {
    try {
      const parsed = table(Bun.TOML.parse(readUtf8FileBounded(path, { maxBytes: MAX_CONFIG_BYTES, label: "Codex config" })));
      if (parsed === null) return { unknown: `${path} is not a TOML table` };
      config = parsed;
    } catch {
      return { unknown: `${path} cannot be read as TOML` };
    }
  }
  // A selected profile's keys win over the top level, as in Codex.
  let profile: Record<string, unknown> = {};
  let builtIn: { profile?: string } = {};
  if (config.profile !== undefined) {
    const selected = typeof config.profile === "string" ? table(table(config.profiles)?.[config.profile]) : null;
    if (selected === null) return { unknown: `${path} selects a profile it does not define` };
    profile = selected;
    builtIn = { profile: config.profile as string };
  }
  const provider = profile.model_provider ?? config.model_provider;
  if (provider !== undefined && provider !== "openai") {
    if (typeof provider !== "string" || !BARE_PROVIDER_ID.test(provider)) return { unknown: `${path} names a model provider codemux cannot address` };
    const stated = table(table(config.model_providers)?.[provider])?.base_url;
    const upstream = endpoint(stated);
    if (upstream === null) return { unknown: `${path} selects the model provider "${provider}", whose endpoint the file does not state` };
    const query = queryRefusal(stated);
    return query === null ? { route: { upstream, provider } } : { unknown: `${path} selects the model provider "${provider}", whose base_url ${query}` };
  }
  // The built-in route is metered through an override of `model_provider`,
  // which must reach the selected profile's key as a `-c` dotted path.
  if (builtIn.profile !== undefined && !BARE_PROVIDER_ID.test(builtIn.profile)) {
    return { unknown: `${path} selects a profile whose name codemux cannot address in a config override` };
  }
  const moved = profile.openai_base_url ?? config.openai_base_url;
  if (moved !== undefined) {
    const upstream = endpoint(moved);
    if (upstream === null) return { unknown: `${path} sets an openai_base_url codemux cannot forward to` };
    const query = queryRefusal(moved);
    return query === null ? { route: { upstream, provider: null, ...builtIn } } : { unknown: `${path} sets an openai_base_url that ${query}` };
  }
  if (environment.OPENAI_BASE_URL) return { unknown: "OPENAI_BASE_URL is set, and codemux does not know whether this Codex honors it" };
  return { route: { upstream: codexDefaultRouteUpstream(options.loginHome ?? codexHome, options.envKey === false ? {} : environment), provider: null, ...builtIn } };
}

/** The config override that points Codex at this run's default-route
 * meter, or nothing when the run has none. `provider` is the route's
 * (codexDefaultRoute): the operator's entry, or null for the built-in one.
 * `profile` is the route's selected profile, whose own `model_provider`
 * key is overridden too: it wins over the top-level key in Codex.
 *
 * The meter URL, its random path segment included, is in Codex's argv:
 * Codex takes a provider's `base_url` as a literal config value and has
 * no key that reads it from the environment. A local user who can list
 * this process's arguments can therefore read the URL (proxy.ts, `gate`). */
export function codexDefaultRouteFlags(environment: object, provider: string | null = null, profile?: string): string[] {
  const local = defaultMeterUrl(environment, "codex");
  if (local === undefined) return [];
  // The meter reads JSON request bodies: no zstd request compression.
  const plain = ["-c", "features.enable_request_compression=false"];
  // The operator's provider keeps its entry (key variable, headers, wire
  // API, query parameters); only its endpoint moves to the meter, which
  // forwards to the endpoint the entry named.
  if (provider !== null) {
    const own = `model_providers.${provider}`;
    return ["-c", `${own}.base_url=${JSON.stringify(local)}`, "-c", `${own}.supports_websockets=false`, ...plain];
  }
  // A provider entry of codemux's own, not `openai_base_url`: the built-in
  // provider first tries its WebSocket transport, which an HTTP forwarder
  // answers with 405 five times before Codex falls back by itself (seen
  // live). `requires_openai_auth` keeps the operator's login on the entry.
  const entry = `model_providers.${CODEX_METER_PROVIDER_ID}`;
  return ["-c", `${entry}.name="OpenAI"`, "-c", `${entry}.base_url=${JSON.stringify(local)}`,
    "-c", `${entry}.wire_api="responses"`, "-c", `${entry}.requires_openai_auth=true`,
    "-c", `${entry}.supports_websockets=false`, "-c", `model_provider="${CODEX_METER_PROVIDER_ID}"`,
    ...(profile === undefined ? [] : ["-c", `profiles.${profile}.model_provider="${CODEX_METER_PROVIDER_ID}"`]), ...plain];
}
