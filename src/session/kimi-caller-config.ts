import { randomBytes } from "node:crypto";
import { linkSync, lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { stageExclusiveSync } from "../fs-durable.js";
import { kimiLoginConfig, serializeKimiConfig } from "../kimi-hermetic.js";

/**
 * Gives a caller-owned Kimi home the operator's login config when it has no
 * config.toml of its own (kimi-hermetic.ts, kimiLoginConfig).
 *
 * What is written is rebuilt field by field from a fixed list
 * (`loginOnlyConfig`), never copied through, so a secret cannot ride along.
 * When the operator's login needs anything outside that list (a provider
 * key, custom headers, provider variables, a field this list does not know)
 * nothing is written and the caller configures that home.
 *
 * The caller's file always wins: an entry of any kind at the name is left
 * alone, and the publish is a hard link, which fails instead of replacing a
 * file created meanwhile. The bytes are complete before the name exists, so
 * Kimi never reads a partial config. Returns whether a file was written.
 */
export function seedKimiCallerConfig(operatorBrandHome: string, callerBrandHome: string): boolean {
  const path = join(callerBrandHome, "config.toml");
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) return false;
  let source: string | null;
  try {
    source = kimiLoginConfig(operatorBrandHome);
  } catch (error) {
    // The session still starts: Kimi reports what the home lacks. The
    // reason is said once, without the file's content.
    const code = (error as NodeJS.ErrnoException).code ?? "unreadable";
    console.error(`codemux: kimi: the operator's config could not be read (${code}); the caller home gets no login config`);
    return false;
  }
  if (source === null) return false;
  const config = loginOnlyConfig(source);
  if (config === null) {
    // Said once, so "No model configured" from Kimi has its reason.
    console.error(
      "codemux: kimi: the operator's login config holds more than a login writes (a key, custom headers, " +
        "or a field codemux does not copy); the caller home gets no login config, so configure it there"
    );
    return false;
  }
  const staged = join(callerBrandHome, `config.${randomBytes(8).toString("hex")}.toml`);
  try {
    stageExclusiveSync(staged, config, 0o600, true);
    linkSync(staged, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    // A staged name that is already gone, or cannot be removed, does not
    // undo a config that was published.
    try { unlinkSync(staged); } catch { /* nothing staged, or left for the caller's directory */ }
  }
}

type Table = Record<string, unknown>;
/** A plain table. A TOML datetime parses to an object too (a Temporal
 * instance); it is a value, not a table, and no listed field takes one. */
const isTable = (value: unknown): value is Table =>
  value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;
const isStrings = (value: unknown): boolean => Array.isArray(value) && value.every((item) => typeof item === "string");

/** An endpoint or sign-in host a login writes: an http(s) URL with no user
 * name, password, query string or fragment. */
function plainUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") &&
      url.username === "" && url.password === "" && url.search === "" && url.hash === "";
  } catch {
    return false;
  }
}

/** The fields of each table a login writes, with the test each value must
 * pass. Kimi reads both spellings of a name. */
const PROVIDER_FIELDS: Record<string, (value: unknown) => boolean> = {
  type: (v) => typeof v === "string",
  base_url: plainUrl, baseUrl: plainUrl,
  // An OAuth provider's entry has an empty key; a key with a value is a secret.
  api_key: (v) => v === "", apiKey: (v) => v === "",
  default_model: (v) => typeof v === "string", defaultModel: (v) => typeof v === "string",
  model_source: (v) => typeof v === "string", modelSource: (v) => typeof v === "string",
  // Where the tokens are stored, never the tokens (OAUTH_FIELDS).
  oauth: (v) => isTable(v) && onlyFields(v, OAUTH_FIELDS),
};
const OAUTH_FIELDS: Record<string, (value: unknown) => boolean> = {
  storage: (v) => typeof v === "string",
  key: (v) => typeof v === "string",
  oauth_host: plainUrl, oauthHost: plainUrl,
};
const MODEL_FIELDS: Record<string, (value: unknown) => boolean> = {
  provider: (v) => typeof v === "string",
  model: (v) => typeof v === "string",
  display_name: (v) => typeof v === "string", displayName: (v) => typeof v === "string",
  default_effort: (v) => typeof v === "string", defaultEffort: (v) => typeof v === "string",
  max_context_size: (v) => typeof v === "number", maxContextSize: (v) => typeof v === "number",
  capabilities: isStrings,
  support_efforts: isStrings, supportEfforts: isStrings,
};

function onlyFields(table: Table, fields: Record<string, (value: unknown) => boolean>): boolean {
  return Object.entries(table).every(([field, value]) => Object.hasOwn(fields, field) && fields[field]!(value));
}

/** A table of entries (providers, models) in which every entry is a table
 * holding listed fields only. */
function entriesOf(value: unknown, fields: Record<string, (value: unknown) => boolean>): boolean {
  return isTable(value) && Object.values(value).every((entry) => isTable(entry) && onlyFields(entry, fields));
}

/**
 * The login config a caller home may get, or null when the operator's
 * login config holds anything a login does not write.
 *
 * Every table and field is checked against a list: a provider is its type,
 * endpoint, empty key, token pointer and model defaults; a model entry is
 * its provider, model name and limits. A value outside the list (a key
 * with a value, `custom_headers`, `env`, a URL with credentials, a field
 * of a later Kimi this list does not know, a scalar directly under
 * `providers` or `models`) makes the result null: the config is then not
 * usable without that value, and the value is not codemux's to copy.
 */
export function loginOnlyConfig(config: string): string | null {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(config);
  } catch {
    return null;
  }
  if (!isTable(parsed)) return null;
  const { default_provider, default_model, providers, models, ...rest } = parsed;
  if (Object.keys(rest).length > 0) return null;
  if (default_provider !== undefined && typeof default_provider !== "string") return null;
  if (default_model !== undefined && typeof default_model !== "string") return null;
  if (providers !== undefined && !entriesOf(providers, PROVIDER_FIELDS)) return null;
  if (models !== undefined && !entriesOf(models, MODEL_FIELDS)) return null;
  return serializeKimiConfig(parsed);
}
