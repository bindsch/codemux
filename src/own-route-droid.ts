/**
 * Droid on a model of its own BYOK configuration: the `customModels` list
 * of `~/.factory/settings.json`. Each entry names its endpoint (`baseUrl`),
 * so a run that selects one has an endpoint codemux can put its provider
 * meter in front of. A run on a Factory model goes to Factory's service
 * with the Factory login and has no route here.
 *
 * How Droid 0.221.0 reads the list (read from its bundle, 2026-12-24):
 * - An entry needs `model`, `provider` and a `baseUrl` (or a `bedrock`
 *   block). Its id is its `id` field, else `custom:<displayName>-<n>`: the
 *   display name (the model name without one) trimmed, with whitespace runs
 *   as "-", and `n` counting earlier entries of the same name.
 * - `-m` selects an entry by id; without `-m` the session default applies
 *   (`sessionDefaultSettings.model`).
 * - The settings layers (user, project and folder files, each with a
 *   `settings.local.json`, and the `--settings` file) are merged per entry:
 *   an entry is added unless a layer before it has one with the same id.
 *   An entry is never merged field by field.
 *
 * The delivery therefore adds one entry with an id of codemux's own, a copy
 * of the selected entry whose `baseUrl` is the meter, in the run's
 * `--settings` file, and selects it with `-m`. It does not depend on the
 * order of the layers.
 *
 * The key. An `apiKey` that is one `${NAME}` reference is copied as that
 * reference: the file holds the name, and Droid expands it from the run's
 * environment as it does for the operator's entry. A literal `apiKey` is
 * not written to the run's file: codemux reads it from the operator's
 * settings file, hands it to the Droid process in the environment variable
 * the provider override uses, and the file names that variable. The value
 * goes to the process that reads the operator's settings file anyway, and
 * to no file. An entry with a key command, extra headers, a Bedrock block
 * or an authentication mode has no route: those can hold or produce other
 * credentials, and codemux copies none of them.
 */
import { dirname, isAbsolute, join } from "node:path";
import { readUtf8FileBounded } from "./file-io.js";
import type { OwnRoute, RouteEnvironment } from "./own-route.js";
import type { RunRequest } from "./types.js";

const MAX_BYTES = 4 * 1024 * 1024;
/** Fields of a layer that take part in the route: the list, and the session's default model. */
const ROUTE_FIELDS: readonly string[] = ["customModels", "model", "sessionDefaultSettings"];
/** Entry fields the delivery copies. Every other field is left out, and the ones in NO_ROUTE_FIELDS end the route. */
const COPIED_FIELDS: readonly string[] = ["model", "provider", "maxContextLimit", "enableThinking", "thinkingMaxTokens", "maxOutputTokens", "reasoningEffort",
  "extraArgs", "baseModelId", "fileEditToolProfile", "noImageSupport"];
const NO_ROUTE_FIELDS: readonly string[] = ["apiKeyHelper", "extraHeaders", "bedrock", "authMode"];
/** The provider types whose requests the meter reads: OpenAI chat completions, OpenAI's own API, Anthropic messages. */
const METERED_PROVIDERS: readonly string[] = ["generic-chat-completion-api", "openai", "anthropic"];
const REFERENCE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
/** The id of the run's entry. Droid selects by id, and this one is not an id Droid derives for an operator's entry (it has no trailing index). */
export const DROID_OWN_ENTRY_ID = "custom:codemux-own-route";

type Json = Record<string, unknown>;
const record = (value: unknown): Json | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : null;
const text = (value: unknown): string | undefined => typeof value === "string" && value !== "" ? value : undefined;

function layer(path: string): { json: Json } | { unknown: string } | null {
  let body: string;
  try {
    body = readUtf8FileBounded(path, { maxBytes: MAX_BYTES, label: "a Droid settings file" });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? null : { unknown: `the Droid settings file ${path} cannot be read` };
  }
  try {
    const json = record(JSON.parse(body));
    return json === null ? { unknown: `the Droid settings file ${path} is not a JSON object` } : { json };
  } catch {
    return { unknown: `the Droid settings file ${path} cannot be read as JSON` };
  }
}

/** The ids Droid gives the entries of a list, in order (`parseCustomModelsFromSettings`). */
export function droidEntryIds(entries: readonly Json[]): string[] {
  const seen = new Map<string, number>();
  return entries.map((entry) => {
    const name = (text(entry.displayName) ?? String(entry.model)).trim().replace(/\s+/g, "-");
    const index = seen.get(name) ?? 0;
    seen.set(name, index + 1);
    return typeof entry.id === "string" ? entry.id : `custom:${name}-${index}`;
  });
}

/** What a Droid run on an entry of its own settings resolves to. */
export interface DroidOwnRoute {
  upstream: string;
  /** The entry of the run's settings file, without its `baseUrl`. */
  entry: Json;
  /** A literal key, for the environment of the Droid process; absent when the entry names a variable. */
  literalKey?: string;
}

/** The route of a Droid run on its own configuration: null without one, `unknown` where it cannot be told. */
export function resolveDroidOwnRoute(request: RunRequest | undefined, child: Readonly<Record<string, string | undefined>>, keyVariable: string): DroidOwnRoute | { unknown: string } | null {
  // An experiment run and a project-settings run build their settings on other paths (src/droid-experiment-run.ts).
  if (request?.experimentMcp !== undefined || request?.experimentProjectSettings === true) return null;
  const override = child.FACTORY_HOME_OVERRIDE, home = child.HOME;
  const root = override !== undefined && isAbsolute(override) ? override : home !== undefined && isAbsolute(home) ? home : null;
  if (root === null) return null;
  const brand = join(root, ".factory");
  const file = layer(join(brand, "settings.json"));
  if (file === null || "unknown" in file) return file;
  const user = file.json, list = user.customModels;
  if (list === undefined) return null;
  if (!Array.isArray(list) || list.some((entry) => record(entry) === null)) return { unknown: "customModels in Droid's settings is not a list of objects" };
  // Droid drops an entry without a model, a provider and an endpoint, and one whose key is a documentation placeholder.
  const entries = (list as Json[]).filter((entry) => typeof entry.model === "string" && typeof entry.provider === "string" &&
    (typeof entry.baseUrl === "string" || record(entry.bedrock) !== null) && entry.apiKey !== "YOUR_OPENAI_API_KEY" && entry.apiKey !== "YOUR_API_KEY");
  const ids = droidEntryIds(entries);
  const selected = request?.model ?? text(record(user.sessionDefaultSettings)?.model) ?? text(user.model);
  const at = selected === undefined ? -1 : ids.indexOf(selected);
  // A Factory model, or no model at all: the run is on the Factory login.
  if (at < 0) return null;
  // Layers codemux does not read: an entry or a default of theirs could replace what the user file names.
  const cwd = request?.cwd ?? process.cwd();
  const others = [join(brand, "settings.local.json")];
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (join(dir, ".factory") !== brand) others.push(join(dir, ".factory", "settings.json"), join(dir, ".factory", "settings.local.json"));
    if (dirname(dir) === dir) break;
  }
  for (const path of others) {
    const other = layer(path);
    if (other === null) continue;
    if ("unknown" in other) return other;
    const field = ROUTE_FIELDS.find((name) => other.json[name] !== undefined);
    if (field !== undefined) return { unknown: `the Droid settings file ${path} sets ${field}, and codemux reads the model's endpoint from the user settings file only` };
  }
  const entry = entries[at]!;
  const blocked = NO_ROUTE_FIELDS.find((name) => entry[name] !== undefined);
  if (blocked !== undefined) return { unknown: `the Droid model ${selected} sets ${blocked}, which codemux does not copy into the run's settings` };
  const upstream = text(entry.baseUrl);
  if (upstream === undefined) return { unknown: `the Droid model ${selected} names no base URL` };
  if (!METERED_PROVIDERS.includes(entry.provider as string)) return { unknown: `the Droid model ${selected} uses the provider type ${String(entry.provider)}, whose requests the meter does not read` };
  if (upstream.includes("${")) return { unknown: `the base URL of the Droid model ${selected} holds a variable reference` };
  const key = entry.apiKey;
  if (typeof key !== "string" || key === "") return { unknown: `the Droid model ${selected} names no API key` };
  const copy: Json = { id: DROID_OWN_ENTRY_ID, index: 0, displayName: "codemux own route" };
  for (const name of COPIED_FIELDS) if (entry[name] !== undefined) copy[name] = entry[name];
  const reference = REFERENCE.exec(key);
  if (reference !== null) {
    // Droid would expand the name from the run's environment for the operator's entry as well.
    if (child[reference[1]!] === undefined) return { unknown: `the Droid model ${selected} reads its key from ${reference[1]}, which does not reach the run; pass it with --pass-env` };
    return { upstream, entry: { ...copy, apiKey: key } };
  }
  if (key.includes("${")) return { unknown: `the API key of the Droid model ${selected} mixes text and variable references` };
  return { upstream, entry: { ...copy, apiKey: `\${${keyVariable}}` }, literalKey: key };
}

/** The carrier's route (src/own-route.ts). */
export function droidRoute(request: RunRequest | undefined, { child }: RouteEnvironment, plain: (value: unknown) => string | null, keyVariable: string): OwnRoute {
  const route = resolveDroidOwnRoute(request, child, keyVariable);
  if (route === null || "unknown" in route) return route;
  const upstream = plain(route.upstream);
  return upstream === null ? { unknown: "the base URL of the Droid model is not a plain http(s) URL" } : { upstream };
}

/** The run's `--settings` body: the one entry, pointed at the meter, as the session's model. */
export function droidOwnSettings(route: DroidOwnRoute, local: string): Json {
  return { model: DROID_OWN_ENTRY_ID, customModels: [{ ...route.entry, baseUrl: local }] };
}

/** The route of a launch and the URL its entry names: the meter (`local`) when the launch has one. A hermetic run
 * without a meter (a restricted network) still carries the entry, with the endpoint the operator's entry names:
 * its private home holds no list, so Droid would not know the model. Null without a route, and on any other run without a meter. */
export function droidOwnRun(local: string | undefined, request: RunRequest, child: () => Readonly<Record<string, string | undefined>>, keyVariable: string): { route: DroidOwnRoute; local: string } | null {
  if (local === undefined && request.hermetic !== true) return null;
  const route = resolveDroidOwnRoute(request, child(), keyVariable);
  return route === null || "unknown" in route ? null : { route, local: local ?? route.upstream };
}
