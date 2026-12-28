/**
 * OpenCode's default route behind codemux's provider meter.
 *
 * OpenCode sends a model's requests to its provider's endpoint, which its
 * own model catalog names (`<cache>/opencode/models.json`, the provider's
 * `api` field). A config layer can move that endpoint and keep the login:
 * `provider.<id>.options.baseURL` merges into the provider entry, and the
 * key still comes from OpenCode's own `auth.json` (seen live on
 * 2026-12-09 with OpenCode 1.19.5 and an API-key login). The meter
 * forwards each request unchanged, the key included, to the catalog's
 * endpoint, and stores and logs none of it.
 *
 * The route needs to know the provider: the one a `provider/model` name
 * selects, or, without a model, the only provider OpenCode's login store
 * holds. With several logins and no model the provider is OpenCode's to
 * choose, and the run has no default-route meter.
 *
 * The operator's own config can already move that provider's endpoint
 * (`provider.<id>.options.baseURL` in the global config, an
 * OPENCODE_CONFIG file, or a project config). The meter then forwards to
 * that endpoint, not the catalog's. When the layers disagree, one cannot
 * be read, one sets `provider.<id>.api`, or OPENCODE_CONFIG_CONTENT is
 * set, the route is unknown and the run has no meter (review round 8).
 */
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { gitCertainRoot } from "./git-certain-root.js";
import { readUtf8FileBounded } from "./file-io.js";
import { defaultMeterUrl } from "./provider-meter/route.js";

const MAX_CATALOG_BYTES = 64 * 1024 * 1024;
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** An XDG directory of the launch's own environment. Without the variable
 * and without a HOME (or an explicit home) there is none: the route never
 * falls back to the home of the account codemux happens to run under. */
function userDirectory(environment: NodeJS.ProcessEnv, variable: string, fallback: string[], home?: string): string | null {
  const configured = environment[variable];
  if (configured && isAbsolute(configured)) return configured;
  const base = environment.HOME || home;
  return base && isAbsolute(base) ? join(base, ...fallback) : null;
}

/** The provider a `provider/model` name selects, or null. */
export function opencodeModelProvider(model: string | undefined): string | null {
  const slash = model?.indexOf("/") ?? -1;
  const provider = slash > 0 ? model!.slice(0, slash) : "";
  return PROVIDER_ID.test(provider) ? provider : null;
}

/** The provider of a run: the model's, else the single provider in
 * OpenCode's login store. Only the store's key names are read. */
export function opencodeRouteProvider(model: string | undefined, environment: NodeJS.ProcessEnv, home?: string): string | null {
  if (model !== undefined) return opencodeModelProvider(model);
  const data = userDirectory(environment, "XDG_DATA_HOME", [".local", "share"], home);
  if (data === null) return null;
  try {
    const store: unknown = JSON.parse(readUtf8FileBounded(join(data, "opencode", "auth.json"), { maxBytes: 1024 * 1024, label: "OpenCode login store" }));
    const providers = store !== null && typeof store === "object" && !Array.isArray(store) ? Object.keys(store) : [];
    return providers.length === 1 && PROVIDER_ID.test(providers[0]!) ? providers[0]! : null;
  } catch {
    return null;
  }
}

/** Which layers of the operator's own config a run reads. */
export interface OpencodeRouteScope { cwd?: string; ownConfig?: boolean; configEnvironment?: NodeJS.ProcessEnv }
/** The scope of a request: a hermetic run reads none of the operator's
 * layers, and a session in a caller home reads that home's
 * (`configEnvironment`). The login and the catalog are the operator's in both. */
export const opencodeRouteScope = (request?: { cwd?: string; hermetic?: boolean }, configEnvironment?: NodeJS.ProcessEnv): OpencodeRouteScope => ({
  ...(request === undefined ? {} : { cwd: request.cwd ?? process.cwd(), ownConfig: request.hermetic !== true }),
  ...(configEnvironment === undefined ? {} : { configEnvironment }) });
const CONFIG_NAMES = ["config.json", "opencode.json", "opencode.jsonc"];

/** An http(s) endpoint without credentials or a `{env:...}` template, or null. */
function endpoint(value: unknown): string | null {
  if (typeof value !== "string" || value.includes("{")) return null;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.username === "" && url.password === "" ? value : null;
  } catch {
    return null;
  }
}

/** The endpoints the operator's config layers give this provider, and
 * the reason when a layer makes the route unknown. A hermetic run reads
 * none of these layers. */
function configuredEndpoints(provider: string, environment: NodeJS.ProcessEnv, home: string | undefined, scope: OpencodeRouteScope): { found: unknown[]; unreadable: string | null } {
  const found: unknown[] = [];
  if (scope.ownConfig === false) return { found, unreadable: null };
  const texts: { label: string; text: () => string }[] = [];
  const files: string[] = [];
  const config = userDirectory(environment, "XDG_CONFIG_HOME", [".config"], home);
  for (const dir of [config === null ? null : join(config, "opencode"), environment.OPENCODE_CONFIG_DIR || null]) {
    if (dir !== null) files.push(...CONFIG_NAMES.map((name) => join(dir, name)));
  }
  if (environment.OPENCODE_CONFIG) files.push(environment.OPENCODE_CONFIG);
  if (scope.cwd !== undefined) {
    const dirs: string[] = [];
    for (let dir = resolve(scope.cwd); ; dir = dirname(dir)) {
      dirs.push(dir);
      // OpenCode's worktree is git's answer, and git passes a `.git` entry that is no repository (git-certain-root.ts).
      if (gitCertainRoot(dir)) break;
      if (dirname(dir) === dir) { dirs.length = 1; break; }
    }
    for (const dir of dirs) files.push(...CONFIG_NAMES.slice(1).flatMap((name) => [join(dir, name), join(dir, ".opencode", name)]));
  }
  for (const path of files) {
    if (isAbsolute(path) && existsSync(path)) texts.push({ label: path, text: () => readUtf8FileBounded(path, { maxBytes: 4 * 1024 * 1024, label: "OpenCode config" }) });
    else if (!isAbsolute(path)) return { found, unreadable: `the OpenCode config path ${path} is relative` };
  }
  // The meter's own layer rides OPENCODE_CONFIG_CONTENT and would replace the operator's.
  if (environment.OPENCODE_CONFIG_CONTENT) return { found, unreadable: "OPENCODE_CONFIG_CONTENT is set, and the meter's config layer would replace it" };
  for (const layer of texts) {
    try {
      const parsed = Bun.JSONC.parse(layer.text()) as { provider?: Record<string, { api?: unknown; options?: { baseURL?: unknown } } | undefined> } | null;
      const entry = parsed?.provider?.[provider];
      // Only `options.baseURL` is the key the meter's layer overrides; a moved `api` is not metered.
      if (entry?.api !== undefined) return { found, unreadable: `the OpenCode config ${layer.label} sets provider.${provider}.api` };
      if (entry?.options?.baseURL !== undefined) found.push(entry.options.baseURL);
    } catch {
      return { found, unreadable: `the OpenCode config ${layer.label} cannot be read` };
    }
  }
  return { found, unreadable: null };
}

/** The run's route: the endpoint the meter forwards to, or why codemux
 * cannot tell it (`unknown`), or null when no provider or catalog entry
 * is known at all. */
function opencodeDefaultRoute(model: string | undefined, environment: NodeJS.ProcessEnv, home: string | undefined, scope: OpencodeRouteScope): { upstream: string } | { unknown: string } | null {
  const provider = opencodeRouteProvider(model, environment, home);
  if (provider === null) return null;
  const layers = configuredEndpoints(provider, scope.configEnvironment ?? environment, home, scope);
  if (layers.unreadable !== null) return { unknown: layers.unreadable };
  if (layers.found.length > 0) {
    const upstream = endpoint(layers.found[0]);
    return upstream !== null && layers.found.every((value) => value === upstream)
      ? { upstream }
      : { unknown: `OpenCode's own config sets the endpoint of the provider "${provider}" in a way codemux cannot resolve` };
  }
  const cache = userDirectory(environment, "XDG_CACHE_HOME", [".cache"], home);
  if (cache === null) return null;
  try {
    const catalog: unknown = JSON.parse(readUtf8FileBounded(join(cache, "opencode", "models.json"), { maxBytes: MAX_CATALOG_BYTES, label: "OpenCode model catalog" }));
    const api = (catalog as Record<string, { api?: unknown } | undefined> | null)?.[provider]?.api;
    if (typeof api !== "string") return null;
    const url = new URL(api);
    return url.protocol === "https:" && url.username === "" && url.password === "" ? { upstream: api } : null;
  } catch {
    return null;
  }
}

/** The endpoint the meter forwards to: the one the operator's config
 * gives the run's provider, else the one OpenCode's catalog names; null
 * when no provider is known, the route is unknown, the catalog is absent
 * or unreadable, or the entry holds no https endpoint. */
export function opencodeDefaultRouteUpstream(model: string | undefined, environment: NodeJS.ProcessEnv, home?: string, scope: OpencodeRouteScope = {}): string | null {
  const route = opencodeDefaultRoute(model, environment, home, scope);
  return route !== null && "upstream" in route ? route.upstream : null;
}

/** Why the run has no meter although its provider is known, or null. */
export function opencodeDefaultRouteRefusal(model: string | undefined, environment: NodeJS.ProcessEnv, home?: string, scope: OpencodeRouteScope = {}): string | null {
  const route = opencodeDefaultRoute(model, environment, home, scope);
  return route !== null && "unknown" in route ? route.unknown : null;
}

/** The config layer that points the run's provider at this run's
 * default-route meter, or undefined when the run has none. */
export function opencodeDefaultRouteConfig(model: string | undefined, environment: NodeJS.ProcessEnv, home?: string): { provider: Record<string, { options: { baseURL: string } }> } | undefined {
  const local = defaultMeterUrl(environment, "opencode");
  const provider = opencodeRouteProvider(model, environment, home);
  return local === undefined || provider === null ? undefined : { provider: { [provider]: { options: { baseURL: local } } } };
}
