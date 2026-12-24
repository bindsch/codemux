/**
 * The endpoint Gemini CLI's own configuration sends its model requests to,
 * for a configuration that authenticates with an API key (src/own-route.ts).
 * Read from Gemini CLI 0.60.0's bundle (chunk-M6NSK26M.js, 2026-12-24):
 *
 * - The login type is `security.auth.selectedType` of the settings, else
 *   the first match of `getAuthTypeFromEnv`: GOOGLE_GENAI_USE_GCA,
 *   GOOGLE_GENAI_USE_VERTEXAI, GOOGLE_GEMINI_BASE_URL (`gateway`),
 *   GEMINI_API_KEY (`gemini-api-key`).
 * - For the `gemini-api-key` and `gateway` types the base URL is
 *   GOOGLE_GEMINI_BASE_URL (`createContentGenerator`), else the Gemini API
 *   at generativelanguage.googleapis.com. The key travels in the
 *   `x-goog-api-key` header of each request.
 * - One env file is loaded, the first found going up from the working
 *   directory and then in the home (`findEnvFile`). A variable the process
 *   already has is kept (`loadEnvironment`), so a variable codemux sets
 *   comes before the file's.
 *
 * A Google account login (`oauth-personal`) sends its requests to the Code
 * Assist service with an OAuth token and names no base URL here, so it has
 * no route. Vertex AI has none either: its requests are signed for a
 * project and a location, and codemux has no carrier for it.
 *
 * The harness is pointed at the meter with GOOGLE_GEMINI_BASE_URL, in a
 * private home whose settings select API-key authentication
 * (adapters/gemini.ts), as on a provider override. Only the user settings
 * file and the names of variables in env files are read. No key is read,
 * copied or moved.
 */
import { dirname, isAbsolute, join } from "node:path";
import { readUtf8FileBounded } from "./file-io.js";
import { geminiAuthType } from "./gemini-settings.js";
import type { OwnRoute, RouteEnvironment } from "./own-route.js";
import type { RunRequest } from "./types.js";

const MAX_BYTES = 4 * 1024 * 1024;
/** Where an API-key login sends its requests when no variable names a base URL. */
export const GEMINI_API_ENDPOINT = "https://generativelanguage.googleapis.com";
const KEY_VARIABLE = "GEMINI_API_KEY", BASE_VARIABLE = "GOOGLE_GEMINI_BASE_URL";
/** Variables of an env file that would change the route: codemux does not read an env file for them. */
const ROUTE_VARIABLE = /^\s*(?:export\s+)?(GOOGLE_GEMINI_BASE_URL|GOOGLE_VERTEX_BASE_URL|GOOGLE_GENAI_USE_GCA|GOOGLE_GENAI_USE_VERTEXAI)\s*=/m;
const KEY_IN_FILE = /^\s*(?:export\s+)?GEMINI_API_KEY\s*=\s*\S/m;

type Json = Record<string, unknown>;
const record = (value: unknown): Json | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : null;

function read(path: string, label: string): string | null {
  try {
    return readUtf8FileBounded(path, { maxBytes: MAX_BYTES, label });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return null;
    throw error;
  }
}

/** The env file Gemini would load for a run in `cwd` (`findEnvFile`, for a trusted folder): the first that exists. */
function envFile(cwd: string, home: string | null): string | null {
  const candidates: string[] = [];
  for (let dir = cwd; ; dir = dirname(dir)) {
    candidates.push(join(dir, ".gemini", ".env"), join(dir, ".env"));
    if (dirname(dir) === dir) break;
  }
  if (home !== null) candidates.push(join(home, ".gemini", ".env"), join(home, ".env"));
  for (const path of candidates) {
    const body = read(path, "a Gemini env file");
    if (body !== null) return body;
  }
  return null;
}

/** The endpoint of a Gemini run on its own API-key configuration: null without one, `unknown` where it cannot be told. */
export function resolveGeminiOwnRoute(request: RunRequest | undefined, child: Readonly<Record<string, string | undefined>>): { upstream: string; gateway: boolean } | { unknown: string } | null {
  // A project-settings run reads settings codemux does not resolve here.
  if (request?.experimentProjectSettings === true) return null;
  const base = child.GEMINI_CLI_HOME !== undefined && isAbsolute(child.GEMINI_CLI_HOME) ? child.GEMINI_CLI_HOME
    : child.HOME !== undefined && isAbsolute(child.HOME) ? child.HOME : null;
  if (base === null) return null;
  // A hermetic run starts from a private home without the operator's settings file.
  let settings: Json = {};
  if (request?.hermetic !== true) {
    try {
      const user = read(join(base, ".gemini", "settings.json"), "Gemini's settings");
      const parsed = user === null ? {} : record(Bun.JSONC.parse(user));
      if (parsed === null) return { unknown: "Gemini's settings.json is not a JSON object" };
      settings = parsed;
    } catch {
      return { unknown: "Gemini's settings.json cannot be read as JSON" };
    }
  }
  const cwd = request?.cwd ?? process.cwd();
  let file: string | null;
  // A hermetic run's home is a private directory (GEMINI_CLI_HOME), which holds no env file.
  try { file = envFile(cwd, request?.hermetic === true ? null : base); } catch { return { unknown: "an env file Gemini would load cannot be read" }; }
  const keyed = Boolean(child[KEY_VARIABLE]) || (file !== null && KEY_IN_FILE.test(file));
  // The key of an env file selects the type the way the variable does: the file is loaded before the type is read.
  const type = geminiAuthType(settings, { ...child, ...(keyed ? { [KEY_VARIABLE]: child[KEY_VARIABLE] || "set" } : {}) });
  if (type !== "gemini-api-key" && type !== "gateway") {
    return type === "vertex-ai" ? { unknown: "codemux has no carrier that puts its meter in front of Gemini's Vertex AI login" } : null;
  }
  const variable = file === null ? null : ROUTE_VARIABLE.exec(file);
  if (variable !== null) return { unknown: `an env file Gemini would load sets ${variable[1]}, and codemux does not read env files for the endpoint` };
  for (const path of [join(cwd, ".gemini", "settings.json"), "/etc/gemini-cli/settings.json", "/etc/gemini-cli/system-defaults.json",
    ...[child.GEMINI_CLI_SYSTEM_SETTINGS_PATH, child.GEMINI_CLI_SYSTEM_DEFAULTS_PATH].filter((value): value is string => value !== undefined && value !== "")]) {
    if (path === join(base, ".gemini", "settings.json")) continue;
    let layer: Json | null;
    try {
      const body = read(path, "a Gemini settings file");
      layer = body === null ? null : record(Bun.JSONC.parse(body));
    } catch {
      return { unknown: `the Gemini settings file ${path} cannot be read as JSON` };
    }
    if (record(record(layer?.security)?.auth) !== null) {
      return { unknown: `the Gemini settings file ${path} sets security.auth, and codemux reads the login type from the user settings file only` };
    }
  }
  if (!keyed && type === "gateway") return { unknown: `Gemini's gateway login has no ${KEY_VARIABLE} in the run's environment` };
  // Gemini 0.60.0 refuses the `gateway` type on a headless run ("Invalid auth method selected.", live on 2026-12-24):
  // the adapter selects API-key authentication for such a run, which reads the same two variables.
  return { upstream: child[BASE_VARIABLE] || GEMINI_API_ENDPOINT, gateway: type === "gateway" };
}

/** The carrier's route (src/own-route.ts). */
export function geminiRoute(request: RunRequest | undefined, { child }: RouteEnvironment, plain: (value: unknown) => string | null): OwnRoute {
  const route = resolveGeminiOwnRoute(request, child);
  if (route === null || "unknown" in route) return route;
  const upstream = plain(route.upstream);
  return upstream === null ? { unknown: `${BASE_VARIABLE} is not a plain http(s) URL` } : { upstream };
}

/** Whether the run's own login is the `gateway` type, which needs API-key authentication selected for it. */
export function geminiGatewayLogin(request: RunRequest | undefined, child: Readonly<Record<string, string | undefined>>): boolean {
  const route = resolveGeminiOwnRoute(request, child);
  return route !== null && "upstream" in route && route.gateway;
}

/** Whether an endpoint is one of Google's own hosts, which --sandbox-provider-net cannot keep a run to (src/provider-net.ts). */
export function onGoogleFrontEnd(endpoint: string): boolean {
  try {
    return /(^|\.)(googleapis\.com|google\.com)$/.test(new URL(endpoint).hostname);
  } catch {
    return true;
  }
}
