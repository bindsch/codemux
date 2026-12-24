import { randomBytes } from "node:crypto";
import { linkSync, lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { stageExclusiveSync } from "../fs-durable.js";
import { kimiLoginConfig } from "../kimi-hermetic.js";

/**
 * Gives a caller-owned Kimi home the operator's login config when it has no
 * config.toml of its own (kimi-hermetic.ts, kimiLoginConfig) and every
 * provider entry there holds login fields only. An OAuth login does.
 *
 * The caller's file always wins: an entry of any kind at the name is left
 * alone, and the publish is a hard link, which fails instead of replacing a
 * file created meanwhile. The bytes are complete before the name exists, so
 * Kimi never reads a partial config. Returns whether a file was written.
 */
export function seedKimiCallerConfig(operatorBrandHome: string, callerBrandHome: string): boolean {
  const path = join(callerBrandHome, "config.toml");
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) return false;
  const config = kimiLoginConfig(operatorBrandHome);
  // A provider secret stays where the operator put it: a login config
  // that may hold one is not copied, and the caller configures that home.
  if (config === null || holdsProviderKey(config)) return false;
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

/** The provider fields a login needs: what `/login` writes for a signed-in
 * provider. Kimi reads both spellings of each name. */
const LOGIN_PROVIDER_FIELDS = new Set([
  "type", "base_url", "baseUrl", "oauth", "default_model", "defaultModel", "model_source", "modelSource",
]);
const KEY_FIELDS = new Set(["api_key", "apiKey"]);

/** Whether a serialized login config may hold a provider secret, in which
 * case it is not copied. A provider entry is copied only when every field
 * of it is a login field, plus an empty key (an OAuth provider's entry has
 * `api_key = ""`). Any other field keeps the config where the operator put
 * it: a key, `custom_headers` (an `Authorization` header goes there), `env`
 * (provider variables), or a field this list does not know. A config that
 * does not parse, or whose `providers` is not a table of tables, is treated
 * the same way. */
export function holdsProviderKey(config: string): boolean {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(config);
  } catch {
    return true;
  }
  if (parsed === null || typeof parsed !== "object") return true;
  const providers = (parsed as Record<string, unknown>).providers;
  if (providers === undefined) return false;
  if (providers === null || typeof providers !== "object" || Array.isArray(providers)) return true;
  for (const entry of Object.values(providers)) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return true;
    for (const [field, value] of Object.entries(entry)) {
      if (KEY_FIELDS.has(field)) {
        if (value !== "") return true;
      } else if (!LOGIN_PROVIDER_FIELDS.has(field)) {
        return true;
      } else if ((field === "base_url" || field === "baseUrl") && urlHoldsCredentials(value)) {
        return true;
      }
    }
  }
  // The models table is copied too. A model entry names a provider and a
  // model; a field whose name suggests a secret keeps the config in place.
  const models = (parsed as Record<string, unknown>).models;
  if (models !== undefined && secretNamedField(models)) return true;
  return false;
}

/** Whether an endpoint value carries credentials (`https://user:pass@host`)
 * or is not a URL a login would write. */
function urlHoldsCredentials(value: unknown): boolean {
  if (typeof value !== "string") return true;
  try {
    const url = new URL(value);
    return url.username !== "" || url.password !== "" || url.search !== "";
  } catch {
    return true;
  }
}

const SECRET_FIELD = /key|token|secret|auth|header|password|credential|^env$/i;

/** Whether any field below `value` has a name that suggests a secret and
 * a value. A table's own name (a model's name at the top) is not a field:
 * only the names of scalar and list values are tested. */
function secretNamedField(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(secretNamedField);
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(([field, entry]) => {
    if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
      // A table named like a secret holder (`custom_headers`, `env`) with
      // anything in it counts, as do the fields inside any table.
      return (SECRET_FIELD.test(field) && Object.keys(entry).length > 0 && isModelField(value)) || secretNamedField(entry);
    }
    return SECRET_FIELD.test(field) && entry !== "" && !(Array.isArray(entry) && entry.length === 0);
  });
}

/** Whether `table` is a model entry rather than the models table itself:
 * an entry has at least one scalar field, the table of entries has none. */
function isModelField(table: object): boolean {
  return Object.values(table).some((entry) => entry === null || typeof entry !== "object");
}
