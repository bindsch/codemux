/**
 * The endpoint Kimi Code's own configuration sends a run's model requests
 * to, and the edit that points a private copy of that configuration at
 * codemux's meter (src/own-route.ts, src/provider-meter/launch.ts).
 *
 * Kimi Code 2.10.0 resolves a run's model from `config.toml`: the alias
 * (`--model`, else `default_model`) names an entry of `[models]`, whose
 * `provider` names an entry of `[providers]` with a `type` and a
 * `base_url`. The login (an OAuth token store or an API key) belongs to
 * the provider entry and is sent to whatever `base_url` names. No flag and
 * no variable replaces `base_url` of a configured provider, so the meter
 * is delivered in the `config.toml` of the private Kimi home the launch
 * already builds for other options (src/kimi-run-policy.ts). The
 * operator's file is not changed, and no credential is read or moved.
 *
 * Only providers of the types `kimi` and `openai` have a route: both send
 * OpenAI chat completions to `<base_url>/chat/completions`.
 */
import { isAbsolute, join } from "node:path";
import { writeOwnedSync } from "./fs-durable.js";
import { parseKimiConfig, serializeKimiConfig } from "./kimi-hermetic.js";
import { kimiAcpCarries } from "./kimi-acp-protocol.js";
import { readBoundedKimiFile } from "./kimi-wire-log.js";
import type { RunRequest } from "./types.js";

const MAX_CONFIG_BYTES = 1024 * 1024;
const ROUTED_TYPES: ReadonlySet<string> = new Set(["kimi", "openai"]);

type Table = Record<string, unknown>;
const table = (value: unknown): Table | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Table : null;

export type KimiRoute = { upstream: string; providers: string[] } | { unknown: string } | null;

/** An http(s) URL without credentials, query or fragment, without its trailing slashes; else null. */
function endpoint(value: unknown): string | null {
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

/** The route of a parsed `config.toml` for one model alias: the endpoint, and every provider entry that names it. */
export function kimiConfigRoute(config: Table, model: string | undefined): KimiRoute {
  const alias = model ?? config.default_model;
  if (typeof alias !== "string" || alias === "") return null;
  const models = table(config.models) ?? {}, providers = table(config.providers) ?? {};
  const used = [alias, ...(typeof config.secondary_model === "string" ? [config.secondary_model] : [])];
  let upstream: string | null = null;
  for (const name of used) {
    const entry = table(models[name]);
    if (entry === null) return { unknown: `Kimi's config.toml defines no model named ${name}` };
    if (entry.protocol !== undefined && entry.protocol !== "openai") {
      return { unknown: `the Kimi model ${name} uses the protocol ${String(entry.protocol)}, and the meter stands in front of chat completions only` };
    }
    const providerName = entry.provider, provider = typeof providerName === "string" ? table(providers[providerName]) : null;
    if (provider === null) return { unknown: `the Kimi model ${name} names no provider of config.toml` };
    // An OAuth login has no route: Kimi 2.10.0 names the stored credential by a digest of the OAuth host and the
    // base URL, so a changed base_url finds none (live, 2026-12-24). Its limit is kept from Kimi's records (adapters/kimi-spend.ts).
    if (table(provider.oauth) !== null) return null;
    if (typeof provider.type !== "string" || !ROUTED_TYPES.has(provider.type)) {
      return { unknown: `the Kimi provider ${String(providerName)} has the type ${String(provider.type)}, and the meter stands in front of the types kimi and openai only` };
    }
    if (Object.keys(table(provider.env) ?? {}).some((key) => key.endsWith("_BASE_URL"))) {
      return { unknown: `the Kimi provider ${String(providerName)} takes its base URL from its env table, which the entry that points Kimi at the meter does not replace` };
    }
    const base = endpoint(provider.base_url);
    if (base === null) return { unknown: `the Kimi provider ${String(providerName)} names no plain http(s) base_url` };
    if (upstream !== null && upstream !== base) {
      return { unknown: "Kimi's secondary model goes to a second endpoint, and one meter stands in front of one endpoint" };
    }
    upstream = base;
  }
  const same = Object.keys(providers).filter((name) => endpoint(table(providers[name])?.base_url) === upstream);
  return { upstream: upstream!, providers: same };
}

/** The route of this run, read from the Kimi home the harness process will use. */
export function kimiRoute(request: RunRequest | undefined, child: Record<string, string>): KimiRoute {
  if (child.KIMI_MODEL_NAME) {
    return { unknown: "the run passes KIMI_MODEL_NAME, so Kimi builds its provider from KIMI_MODEL_* variables and not from config.toml" };
  }
  if (request !== undefined && kimiAcpCarries(request)) {
    return { unknown: "a prompt of this length runs over Kimi's ACP server, which the meter's route does not carry" };
  }
  const home = child.KIMI_CODE_HOME || (child.HOME !== undefined && isAbsolute(child.HOME) ? join(child.HOME, ".kimi-code") : null);
  if (home === null || !isAbsolute(home)) return null;
  let config: Table;
  try {
    config = parseKimiConfig(readBoundedKimiFile(join(home, "config.toml"), MAX_CONFIG_BYTES));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return { unknown: "Kimi's config.toml cannot be read" };
  }
  return kimiConfigRoute(config, request?.model);
}

/**
 * Points the `config.toml` of a private Kimi home at the meter: every
 * provider entry on the run's endpoint gets the meter's URL as `base_url`.
 * Throws when the private file no longer names that route, so a launch
 * never starts with a meter its harness does not reach.
 */
export function pointKimiConfigAtMeter(kimiHome: string, model: string | undefined, local: string): void {
  const path = join(kimiHome, "config.toml");
  const config = parseKimiConfig(readBoundedKimiFile(path, MAX_CONFIG_BYTES));
  const route = kimiConfigRoute(config, model);
  if (route === null || "unknown" in route) throw new Error("the private Kimi config.toml names no endpoint the meter can stand in front of");
  const providers = table(config.providers)!;
  for (const name of route.providers) (providers[name] as Table).base_url = local;
  writeOwnedSync(path, serializeKimiConfig(config), 0o600);
}
