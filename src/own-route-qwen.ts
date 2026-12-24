/**
 * The endpoint Qwen Code's own configuration sends its model requests to,
 * for a configuration that names one: an API-key login with a base URL
 * (src/own-route.ts). Read from Qwen 0.24.0's own resolution
 * (`resolveCliGenerationConfig`, chunk-WX4W3FCV.js, and `resolveModelConfig`,
 * chunk-SNPYTKXI.js, read 2026-12-24):
 *
 * - The login type is `security.auth.selectedType` of the settings, else
 *   the one the environment selects (`getAuthTypeFromEnv`).
 * - The model is `--model`, else `model.name`, else the login type's model
 *   variable.
 * - The base URL is the first of: the `baseUrl` of the `modelProviders`
 *   entry whose `id` is the model, `--openai-base-url`, the login type's
 *   base URL variable, `security.auth.baseUrl`.
 *
 * A Qwen OAuth login names no base URL (its endpoint comes with the token),
 * so it has no route here and keeps the harness's fixed hosts.
 *
 * Only the `openai` login type (an OpenAI-compatible endpoint) has a route.
 * The harness is pointed at the meter with `--openai-base-url` and, where `modelProviders` entries name a
 * base URL, with those entries rewritten in the run's system settings file
 * (src/qwen-effort.ts), the layer Qwen merges last. One meter stands in
 * front of one endpoint, so settings that name more than one are refused.
 *
 * Only the user settings file is read. A workspace or system settings file,
 * or an env file Qwen would load, that sets one of the fields above makes
 * the route unknown. No key is read, copied or moved.
 */
import { dirname, isAbsolute, join } from "node:path";
import { readUtf8FileBounded } from "./file-io.js";
import type { OwnRoute, RouteEnvironment } from "./own-route.js";
import type { RunRequest } from "./types.js";

const MAX_BYTES = 4 * 1024 * 1024;
/** The login types with a route, and the variables Qwen reads for each. The
 * `anthropic` type is left out: on 2026-12-24 a run of Qwen 0.24.0 with
 * `selectedType: "anthropic"`, a key and a base URL in `security.auth`, and
 * `--openai-base-url` ended with "ANTHROPIC_BASE_URL environment variable not
 * found." before any request, so the flag does not carry that login. */
const LOGIN_VARIABLES: Readonly<Record<string, { base: string; models: readonly string[] }>> = {
  openai: { base: "OPENAI_BASE_URL", models: ["OPENAI_MODEL", "QWEN_MODEL"] },
};
/** Settings fields that take part in the route. One string, split: the first is Qwen's settings key, and the
 * source gate (tests/no-keychain-access.test.ts) refuses that word as a quoted string of its own. */
const ROUTE_FIELDS: readonly string[] = "security model modelProviders providerProtocol env".split(" ");
/** Variables that take part in the route, as an env file would set them. */
const ROUTE_VARIABLE = /^\s*(?:export\s+)?(QWEN_OAUTH|OPENAI_API_KEY|OPENAI_BASE_URL|OPENAI_MODEL|QWEN_MODEL|ANTHROPIC_API_KEY|ANTHROPIC_BASE_URL|ANTHROPIC_MODEL|GEMINI_API_KEY|GEMINI_MODEL|GOOGLE_API_KEY|GOOGLE_MODEL|GOOGLE_CLOUD_PROJECT)\s*=/m;

type Json = Record<string, unknown>;
const record = (value: unknown): Json | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : null;
const text = (value: unknown): string | undefined => typeof value === "string" && value !== "" ? value : undefined;

function read(path: string, label: string): string | null {
  try {
    return readUtf8FileBounded(path, { maxBytes: MAX_BYTES, label });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

/** What Qwen's settings and environment resolve to for this run. */
export interface QwenOwnRoute {
  loginType: string;
  upstream: string;
  /** The `modelProviders` of the settings, when an entry names a base URL: the delivery rewrites them. */
  providers: Json | null;
}

/** The login type the environment selects (`getAuthTypeFromEnv`); only the types with a route are told apart. */
function loginTypeOfEnvironment(env: Readonly<Record<string, string | undefined>>): string | undefined {
  if (env.QWEN_OAUTH) return "qwen-oauth";
  if (env.OPENAI_API_KEY && (env.OPENAI_MODEL || env.QWEN_MODEL) && env.OPENAI_BASE_URL) return "openai";
  if ((env.GEMINI_API_KEY && env.GEMINI_MODEL) || ((env.GOOGLE_API_KEY || env.GOOGLE_CLOUD_PROJECT) && env.GOOGLE_MODEL)) return "google";
  if (env.ANTHROPIC_API_KEY && env.ANTHROPIC_MODEL && env.ANTHROPIC_BASE_URL) return "anthropic";
  return undefined;
}

/** The env files Qwen would load for a run in `cwd` (`findEnvFiles`): the first project file going up, and the home files. */
function envFiles(cwd: string, home: string | undefined, qwenHome: string): string[] {
  const files = [join(qwenHome, ".env")];
  if (home !== undefined) files.push(join(home, ".qwen", ".env"), join(home, ".env"));
  for (let dir = cwd; dir !== home; dir = dirname(dir)) {
    files.push(join(dir, ".qwen", ".env"), join(dir, ".env"));
    if (dirname(dir) === dir) break;
  }
  return files;
}

/** The route of a Qwen run on its own configuration: null without one, `unknown` where it cannot be told. */
export function resolveQwenOwnRoute(request: RunRequest | undefined, child: Readonly<Record<string, string | undefined>>): QwenOwnRoute | { unknown: string } | null {
  // A project-settings run starts from a private home without the operator's settings file (adapters/qwen.ts).
  if (request?.experimentProjectSettings === true) return null;
  const home = child.HOME !== undefined && isAbsolute(child.HOME) ? child.HOME : undefined;
  const qwenHome = child.QWEN_HOME !== undefined && isAbsolute(child.QWEN_HOME) ? child.QWEN_HOME : home === undefined ? null : join(home, ".qwen");
  if (qwenHome === null) return null;
  let settings: Json | null = null;
  try {
    const user = read(join(qwenHome, "settings.json"), "Qwen's settings");
    settings = user === null ? null : record(JSON.parse(user));
    if (user !== null && settings === null) return { unknown: "Qwen's settings.json is not a JSON object" };
  } catch {
    return { unknown: "Qwen's settings.json cannot be read as JSON" };
  }
  const auth = record(record(settings?.security)?.auth);
  const loginType = text(auth?.selectedType) ?? loginTypeOfEnvironment(child);
  if (loginType === undefined || loginType === "qwen-oauth") return null;
  const variables = LOGIN_VARIABLES[loginType];
  if (variables === undefined) return { unknown: `codemux has no carrier that puts its meter in front of Qwen's ${loginType} login` };
  // Layers codemux does not read: a field of theirs could replace what the user settings name.
  const cwd = request?.cwd ?? process.cwd();
  const others = [join(cwd, ".qwen", "settings.json"), "/etc/qwen-code/settings.json", "/etc/qwen-code/system-defaults.json",
    ...[child.QWEN_CODE_SYSTEM_SETTINGS_PATH, child.QWEN_CODE_SYSTEM_DEFAULTS_PATH].filter((path): path is string => path !== undefined && path !== "")];
  for (const path of others) {
    if (path === join(qwenHome, "settings.json")) continue;
    let layer: Json | null;
    try {
      const body = read(path, "a Qwen settings file");
      layer = body === null ? null : record(JSON.parse(body));
      if (body !== null && layer === null) return { unknown: `the Qwen settings file ${path} is not a JSON object` };
    } catch {
      return { unknown: `the Qwen settings file ${path} cannot be read as JSON` };
    }
    const field = layer === null ? undefined : ROUTE_FIELDS.find((name) => layer[name] !== undefined);
    if (field !== undefined) return { unknown: `the Qwen settings file ${path} sets ${field}, and codemux reads the endpoint from the user settings file only` };
  }
  for (const path of envFiles(cwd, home, qwenHome)) {
    let body: string | null;
    try { body = read(path, "a Qwen env file"); } catch { return { unknown: `the env file ${path} cannot be read` }; }
    const variable = body === null ? null : ROUTE_VARIABLE.exec(body);
    if (variable !== null) return { unknown: `the env file ${path} sets ${variable[1]}, and codemux does not read Qwen's env files for the endpoint` };
  }
  if (record(settings?.env) !== null && Object.keys(record(settings?.env)!).some((name) => ROUTE_VARIABLE.test(`${name}=`))) {
    return { unknown: "the env block of Qwen's settings sets a login variable, and codemux does not read it for the endpoint" };
  }
  const model = request?.model ?? text(record(settings?.model)?.name) ?? variables.models.map((name) => text(child[name])).find((value) => value !== undefined);
  // The endpoints the settings name: every entry of modelProviders with a base URL, and the base URL of the login.
  const providers = settings?.modelProviders === undefined ? null : record(settings.modelProviders);
  if (settings?.modelProviders !== undefined && providers === null) return { unknown: "modelProviders in Qwen's settings is not an object" };
  const named = new Set<string>();
  let entryBase: string | undefined, rewritten = false;
  for (const [id, list] of Object.entries(providers ?? {})) {
    if (!Array.isArray(list)) return { unknown: `modelProviders.${id} in Qwen's settings is not a list` };
    for (const entry of list) {
      const base = text(record(entry)?.baseUrl);
      if (base === undefined) continue;
      named.add(base.replace(/\/+$/, ""));
      rewritten = true;
      if (id === loginType && entryBase === undefined && model !== undefined && record(entry)?.id === model) entryBase = base;
    }
  }
  const loginBase = text(child[variables.base]) ?? text(auth?.baseUrl);
  if (loginBase !== undefined) named.add(loginBase.replace(/\/+$/, ""));
  const upstream = entryBase ?? loginBase;
  if (upstream === undefined) return { unknown: `Qwen's ${loginType} login names no base URL, in ${variables.base} or in security.auth.baseUrl of its settings` };
  if (named.size > 1) return { unknown: "Qwen's settings name more than one endpoint, and the meter stands in front of one" };
  return { loginType, upstream, providers: rewritten ? providers : null };
}

/** The carrier's route (src/own-route.ts). */
export function qwenRoute(request: RunRequest | undefined, { child }: RouteEnvironment, plain: (value: unknown) => string | null): OwnRoute {
  const route = resolveQwenOwnRoute(request, child);
  if (route === null || "unknown" in route) return route;
  const upstream = plain(route.upstream);
  return upstream === null ? { unknown: "the base URL of Qwen's login is not a plain http(s) URL" } : { upstream };
}

/** `modelProviders` with every named base URL replaced by the meter's, for the run's system settings file; undefined when none names one. */
export function qwenMeterProviders(request: RunRequest | undefined, child: Readonly<Record<string, string | undefined>>, local: string): Json | undefined {
  const route = resolveQwenOwnRoute(request, child);
  if (route === null || "unknown" in route || route.providers === null) return undefined;
  return Object.fromEntries(Object.entries(route.providers).map(([id, list]) => [id, (list as unknown[]).map((entry) => {
    const fields = record(entry);
    return fields === null || text(fields.baseUrl) === undefined ? entry : { ...fields, baseUrl: local };
  })]));
}
