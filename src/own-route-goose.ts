/**
 * The endpoint of Goose's own configuration (Goose 1.50.1), for
 * src/own-route.ts, and what a run carries of that configuration.
 *
 * A plain run reads `config.yaml` in Goose's config directory, and a
 * setting the run passes in the environment (`--pass-env`) outranks the
 * file. The directory is the one the Goose process resolves from the
 * environment it receives: a passed GOOSE_PATH_ROOT moves it to
 * `<root>/config`, and one that is not passed moves nothing. Goose keeps a
 * path in a host value and adds the provider's own path after it
 * (goose-providers api_client.rs, `build_url`).
 *
 * Built-in providers read their host from one setting, and the same name
 * in the environment outranks the file (`config.get_param`):
 *
 * - openai: `<OPENAI_HOST>/<OPENAI_BASE_PATH>`, defaults
 *   https://api.openai.com and v1/chat/completions (openai_def.rs);
 * - anthropic: `<ANTHROPIC_HOST>/v1/messages` (anthropic.rs);
 * - google: `<GOOGLE_HOST>/v1beta/models/<model>:streamGenerateContent` (google.rs);
 * - openrouter: `<OPENROUTER_HOST>/api/v1/chat/completions` (openrouter.rs);
 * - xai: `<XAI_HOST>/chat/completions`, the default host ends in /v1 (xai.rs);
 * - ollama: `<OLLAMA_HOST>/v1/chat/completions`; a host without a scheme
 *   is read as http, and a bare localhost gets port 11434 (ollama_def.rs).
 *
 * Declared providers are JSON definitions: the operator's own in
 * `<config dir>/custom_providers/<id>.json`, and the ones Goose bundles
 * (resources/goose-declared-providers.json, copied from the 1.50.1
 * source). A definition names an engine (openai, anthropic, ollama), a
 * `base_url` that may hold `${VAR}` placeholders filled from the
 * configuration, and the name of its key (`api_key_env`). No setting
 * moves a definition's base URL, so the meter is delivered in a
 * definition of this run's own: a copy with another name and base URL,
 * selected with GOOSE_PROVIDER, written to the config directory and
 * removed after the run (prepareGooseOwn).
 *
 * A `--hermetic` run reads none of the operator's configuration. Without
 * a provider override it carries the provider, the model, the endpoint
 * and the provider's key: the key by name when the run passes it in the
 * environment, else its one entry of Goose's `secrets.yaml`, copied to
 * the private root's `secrets.yaml` (mode 0600, removed with the root).
 * The private root runs with GOOSE_DISABLE_KEYRING, so Goose reads that
 * file and never the keyring; a key that is only in the keyring is not
 * carried, and the run is refused.
 *
 * Not resolved: the providers that sign in another way (aws_bedrock,
 * gcp_vertex_ai, databricks, github_copilot, the CLI providers).
 */
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dump, load } from "js-yaml";
import { sanitizeEnvironment } from "./environment.js";
import { readUtf8FileBounded } from "./file-io.js";
import { UsageRefusalError } from "./validation.js";
import type { RunRequest } from "./types.js";

type Json = Record<string, unknown>;
export type GooseRoute = { upstream: string } | { unknown: string } | null;

const MAX_BYTES = 4 * 1024 * 1024;
const BUNDLED_PATH = fileURLToPath(new URL("../resources/goose-declared-providers.json", import.meta.url));
/** The prefix of the definitions codemux writes; one left by a killed run is removed by a later launch. */
export const GOOSE_RUN_PROVIDER_PREFIX = "codemux_run_";
const STALE_MS = 24 * 60 * 60 * 1000;

const HOSTS: Readonly<Record<string, { variable: string; fallback: string; key: string | null }>> = {
  anthropic: { variable: "ANTHROPIC_HOST", fallback: "https://api.anthropic.com", key: "ANTHROPIC_API_KEY" },
  google: { variable: "GOOGLE_HOST", fallback: "https://generativelanguage.googleapis.com", key: "GOOGLE_API_KEY" },
  openrouter: { variable: "OPENROUTER_HOST", fallback: "https://openrouter.ai", key: "OPENROUTER_API_KEY" },
  xai: { variable: "XAI_HOST", fallback: "https://api.x.ai/v1", key: "XAI_API_KEY" },
  ollama: { variable: "OLLAMA_HOST", fallback: "localhost", key: null },
};
const OPENAI_VARIABLES = ["OPENAI_HOST", "OPENAI_BASE_PATH", "OPENAI_BASE_URL"];

const record = (value: unknown): Json | null => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : null;

function plain(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() !== value || value === "") return null;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.username === "" && url.password === "" && url.search === "" && url.hash === ""
      ? value.replace(/\/+$/, "") : null;
  } catch { return null; }
}

function text(path: string): string | null {
  try { return readUtf8FileBounded(path, { maxBytes: MAX_BYTES, label: path }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}

/** Goose's config directory as an environment resolves it (crates/goose/src/config/paths.rs,
 * 1.50.1): `config` directly under GOOSE_PATH_ROOT, else `$XDG_CONFIG_HOME/goose`, else
 * `~/.config/goose`. The 1.50.1 binary reads no GOOSE_CONFIG_DIR. Null when the environment names none. */
export function gooseConfigDir(environment: NodeJS.ProcessEnv): string | null {
  if (environment.GOOSE_PATH_ROOT) return isAbsolute(environment.GOOSE_PATH_ROOT) ? join(environment.GOOSE_PATH_ROOT, "config") : null;
  if (environment.XDG_CONFIG_HOME && isAbsolute(environment.XDG_CONFIG_HOME)) return join(environment.XDG_CONFIG_HOME, "goose");
  return environment.HOME !== undefined && isAbsolute(environment.HOME) ? join(environment.HOME, ".config", "goose") : null;
}

function yamlRecord(path: string): Json | null | "unreadable" {
  try {
    const content = text(path);
    return content === null ? null : record(load(content));
  } catch { return "unreadable"; }
}

/** Ollama's host as Goose reads it: http without a scheme, port 11434 on a bare local name. */
function ollamaHost(value: unknown): unknown {
  if (typeof value !== "string" || /^https?:\/\//.test(value)) return value;
  return `http://${value}${["localhost", "127.0.0.1"].includes(value) ? ":11434" : ""}`;
}

/** `derive_base_path` of goose-providers openai.rs: the path a chat request is posted to. */
function chatPath(urlPath: string): string {
  const stripped = urlPath.replace(/^\/+/, ""), normalized = stripped.replace(/\/+$/, "");
  if (normalized === "") return "v1/chat/completions";
  if (normalized.endsWith("chat/completions")) return stripped;
  return /^v\d+$/.test(normalized.split("/").at(-1)!) ? `${normalized}/chat/completions` : `${normalized}/v1/chat/completions`;
}

interface Declared { definition: Json; engine: "openai" | "anthropic" | "ollama"; upstream: string; key: string | null }

/** The definition of a declared provider, with its endpoint; null when `provider` names none. */
function declared(provider: string, dir: string, config: Json, passedValue: (name: string) => string | undefined): Declared | { unknown: string } | null {
  let definition: Json | null = null;
  if (/^[A-Za-z0-9._-]+$/.test(provider)) {
    try {
      const own = text(join(dir, "custom_providers", `${provider}.json`));
      if (own !== null) definition = record(JSON.parse(own));
    } catch { return { unknown: `Goose's definition of the provider ${JSON.stringify(provider)} cannot be read` }; }
  }
  definition ??= record(record((JSON.parse(text(BUNDLED_PATH)!) as Json)["providers"])?.[provider]);
  if (definition === null) return null;
  const engine = definition["engine"];
  if (engine !== "openai" && engine !== "anthropic" && engine !== "ollama") return { unknown: `Goose's provider ${JSON.stringify(provider)} uses the engine ${JSON.stringify(engine)}, which codemux does not read` };
  if (definition["auth"] !== undefined && definition["auth"] !== null) return { unknown: `Goose's provider ${JSON.stringify(provider)} gets its credential from a command` };
  // `${VAR}` placeholders: the value the run passes in the environment, then the configuration's, else
  // the definition's default (expand_env_vars reads through `config.get_param`, environment first).
  let base = typeof definition["base_url"] === "string" ? definition["base_url"] : "";
  for (const entry of Array.isArray(definition["env_vars"]) ? definition["env_vars"] : []) {
    const variable = record(entry), name = variable?.["name"];
    if (typeof name !== "string" || !base.includes(`\${${name}}`)) continue;
    const value = passedValue(name) ?? (typeof config[name] === "string" ? config[name] : variable!["default"]);
    if (typeof value !== "string") return { unknown: `Goose's provider ${JSON.stringify(provider)} needs ${name}, which config.yaml does not set` };
    base = base.replaceAll(`\${${name}}`, value);
  }
  // A base URL without a scheme: http on a local host, else https (ensure_url_scheme); the anthropic engine adds none.
  const local = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?:[:/]|$)/.test(base);
  const url = plain(engine === "ollama" ? ollamaHost(base) : engine === "anthropic" || base.includes("://") ? base : `${local ? "http" : "https"}://${base}`);
  if (url === null) return { unknown: `Goose's provider ${JSON.stringify(provider)} has a base URL that is not a plain URL` };
  const key = typeof definition["api_key_env"] === "string" && definition["api_key_env"] !== "" && definition["requires_auth"] !== false ? definition["api_key_env"] : null;
  if (engine !== "openai") return { definition, engine, upstream: url, key };
  const parsed = new URL(url);
  const path = typeof definition["base_path"] === "string" ? definition["base_path"].replace(/^\/+/, "") : chatPath(parsed.pathname);
  const segments = path.split("/").filter((part) => part !== "");
  if (segments.includes("..") || segments.slice(-2).join("/") !== "chat/completions") {
    return { unknown: `Goose's provider ${JSON.stringify(provider)} posts to a path that does not end in chat/completions` };
  }
  return { definition, engine, upstream: [parsed.origin, ...segments.slice(0, -2)].join("/"), key };
}

/** The settings that send part of a run to another provider (lead/worker and planner models). They are read
 * from the file and from the passed environment alike, so the check below sees what Goose sees (review 27). */
const ROLE_PROVIDERS = ["GOOSE_LEAD_PROVIDER", "GOOSE_PLANNER_PROVIDER"] as const;

interface Selected { provider: string; config: Json; dir: string; upstream: string; key: string | null; variable?: string; declared?: Declared }

function selected(request: RunRequest | undefined, environment: NodeJS.ProcessEnv): Selected | { unknown: string } | null {
  // The environment the Goose process gets (src/environment.ts): the configuration it reads is
  // the one this environment names, so a variable that is not passed to it moves nothing here.
  const child = sanitizeEnvironment("goose", environment as Record<string, string>, request?.passthroughEnv ?? []);
  const passed = (name: string): boolean => request?.passthroughEnv?.includes(name) === true && Boolean(child[name]);
  if (child.GOOSE_PATH_ROOT && !isAbsolute(child.GOOSE_PATH_ROOT)) return { unknown: "GOOSE_PATH_ROOT is not an absolute path" };
  const dir = gooseConfigDir(child);
  const stored = dir === null ? null : yamlRecord(join(dir, "config.yaml"));
  if (stored === "unreadable") return { unknown: "Goose's config.yaml cannot be read" };
  // A setting the run passes in the environment outranks the file, as in Goose (`config.get_param`).
  const config: Json = { ...stored };
  for (const name of ["GOOSE_PROVIDER", "GOOSE_MODEL", ...ROLE_PROVIDERS, ...OPENAI_VARIABLES, ...Object.values(HOSTS).map((entry) => entry.variable)]) {
    if (passed(name)) config[name] = child[name];
  }
  const provider = config["GOOSE_PROVIDER"];
  if (dir === null || provider === undefined) return null;
  for (const role of ROLE_PROVIDERS) {
    if (config[role] !== undefined && config[role] !== provider) return { unknown: `Goose's configuration sets ${role} to a second provider, and one meter stands in front of one endpoint` };
  }
  if (typeof provider !== "string") return { unknown: "Goose's config.yaml names a provider that is not a string" };
  if (Object.hasOwn(HOSTS, provider)) {
    const hosted = HOSTS[provider]!, value = config[hosted.variable] ?? hosted.fallback;
    const upstream = plain(provider === "ollama" ? ollamaHost(value) : value);
    return upstream === null ? { unknown: `Goose's config.yaml sets a ${hosted.variable} that is not a plain URL` }
      : { provider, config, dir, upstream, key: hosted.key, variable: hosted.variable };
  }
  if (provider === "openai") {
    // OPENAI_HOST from the environment, then OPENAI_BASE_URL, then OPENAI_HOST of the file (openai_def.rs, resolve_base_url).
    const whole = passed("OPENAI_HOST") || typeof config["OPENAI_BASE_URL"] !== "string" || config["OPENAI_BASE_URL"].trim() === "" ? null : config["OPENAI_BASE_URL"].trim();
    if (whole !== null) {
      // A base URL without a path gets /v1; one with a path is used as it is. OPENAI_BASE_PATH is then read from the environment alone.
      const url = plain(whole);
      if (url === null || passed("OPENAI_BASE_PATH")) return { unknown: "Goose's configuration sets an OPENAI_BASE_URL that is not a plain URL, or sets it with OPENAI_BASE_PATH in the environment" };
      return { provider, config, dir, upstream: new URL(url).pathname.replace(/\/+$/, "") === "" ? `${url}/v1` : url, key: "OPENAI_API_KEY" };
    }
    const host = plain(config["OPENAI_HOST"] ?? "https://api.openai.com"), path = config["OPENAI_BASE_PATH"] ?? "v1/chat/completions";
    if (host === null || typeof path !== "string" || /[?#\s]/.test(path)) return { unknown: "Goose's config.yaml sets an OPENAI_HOST or OPENAI_BASE_PATH that is not a plain URL" };
    const segments = path.split("/").filter((part) => part !== "");
    // The meter stands for the part before chat/completions, as on an override (gooseOpenAiEndpoint).
    if (segments.includes("..") || segments.slice(-2).join("/") !== "chat/completions") return { unknown: "Goose's config.yaml sets an OPENAI_BASE_PATH that does not end in chat/completions" };
    return { provider, config, dir, upstream: [host, ...segments.slice(0, -2)].join("/"), key: "OPENAI_API_KEY" };
  }
  const found = declared(provider, dir, config, (name) => (passed(name) ? child[name] : undefined));
  if (found === null) {
    return { unknown: `Goose's config.yaml selects the provider ${JSON.stringify(provider)}, which is neither one of Goose's openai, ${Object.keys(HOSTS).join(", ")} providers nor a provider defined in JSON; codemux does not read its endpoint` };
  }
  return "unknown" in found ? found : { provider, config, dir, upstream: found.upstream, key: found.key, declared: found };
}

/** The endpoint Goose's own configuration sends this run's model requests to. */
export function gooseRoute(request: RunRequest | undefined, environment: NodeJS.ProcessEnv): GooseRoute {
  const own = selected(request, environment);
  return own === null || "unknown" in own ? own : { upstream: own.upstream };
}

/** The variables that point a built-in provider at `target`: the meter, or on a hermetic run the endpoint itself. */
function hostEnv(own: Selected, target: string): Record<string, string> {
  if (own.declared !== undefined) return {};
  if (own.variable !== undefined) return { [own.variable]: target };
  const url = new URL(target);
  return { OPENAI_HOST: url.origin, OPENAI_BASE_PATH: `${url.pathname.replace(/^\/+|\/+$/g, "")}/chat/completions`.replace(/^\//, "") };
}

/** What points Goose at the meter through the environment alone (a built-in provider). */
export function gooseDeliveryEnv(local: string, environment: NodeJS.ProcessEnv, passed: readonly string[] = []): Record<string, string> {
  const own = selected({ agent: "goose", prompt: "", passthroughEnv: [...passed] }, environment);
  return own === null || "unknown" in own ? {} : hostEnv(own, local);
}

export interface GooseOwnProvider {
  /** Variables for the run: the provider, and on a hermetic run its model and endpoint. */
  env: Record<string, string>;
  finalize: () => void;
}

function sweep(dir: string): void {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(GOOSE_RUN_PROVIDER_PREFIX) || !name.endsWith(".json")) continue;
    try { if (Date.now() - statSync(join(dir, name)).mtimeMs > STALE_MS) unlinkSync(join(dir, name)); } catch { /* another launch removed it */ }
  }
}

function writePrivate(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o600, flag: "wx" });
  chmodSync(path, 0o600);
}

/**
 * Prepares what a run on Goose's own configuration carries beyond the
 * environment of a built-in provider: the run's own definition of a
 * declared provider, and for a hermetic run the provider, model, endpoint
 * and key. `local` is the meter's URL when the run has one. `privateRoot`
 * is the hermetic run's private root (GOOSE_PATH_ROOT). Null when the run
 * needs nothing. Refuses a hermetic run whose key cannot be carried.
 */
export function prepareGooseOwn(request: RunRequest, environment: NodeJS.ProcessEnv,
  options: { local?: string; privateRoot?: string; printOnly?: boolean }): GooseOwnProvider | null {
  const own = selected(request, environment);
  const hermetic = options.privateRoot !== undefined;
  if (own === null || "unknown" in own) {
    // The adapter refuses a hermetic run on no configuration at all before this is reached.
    if (hermetic && own === null) throw new Error("a hermetic preparation was reached without a provider of its own or an override");
    if (hermetic) throw new UsageRefusalError(`goose --hermetic cannot carry the provider of Goose's own configuration: ${(own as { unknown: string }).unknown}`);
    return null;
  }
  if (!hermetic && (own.declared === undefined || options.local === undefined)) return null;
  const target = options.local ?? own.upstream;
  const env: Record<string, string> = {};
  const created: string[] = [];
  const finalize = (): void => { for (const path of created.splice(0)) try { unlinkSync(path); } catch { /* removed with the private root */ } };
  try {
    if (hermetic) {
      Object.assign(env, { GOOSE_PROVIDER: own.provider, GOOSE_DISABLE_KEYRING: "1", ...hostEnv(own, target) });
      const model = request.model ?? own.config["GOOSE_MODEL"];
      if (typeof model === "string" && model !== "") env.GOOSE_MODEL = model;
      const passed = own.key !== null && request.passthroughEnv?.includes(own.key) === true && Boolean(environment[own.key]);
      if (own.key !== null && !passed) {
        // The one entry of the operator's secrets file, file to file; the keyring is never read.
        const secrets = yamlRecord(join(own.dir, "secrets.yaml"));
        const value = secrets === null || secrets === "unreadable" ? undefined : secrets[own.key];
        if (typeof value !== "string" || value === "") {
          throw new UsageRefusalError(`goose --hermetic cannot carry the key ${own.key}: it is neither passed with --pass-env ${own.key} nor in Goose's secrets.yaml, and codemux does not read the keyring`);
        }
        if (options.printOnly !== true) {
          mkdirSync(join(options.privateRoot!, "config"), { recursive: true, mode: 0o700 });
          writePrivate(join(options.privateRoot!, "config", "secrets.yaml"), dump({ [own.key]: value }));
        }
      }
    }
    if (own.declared !== undefined) {
      const id = `${GOOSE_RUN_PROVIDER_PREFIX}${randomBytes(6).toString("hex")}`;
      const definition: Json = { ...structuredClone(own.declared.definition), name: id, base_url: target };
      if (own.declared.engine === "openai") definition["base_path"] = `${new URL(target).pathname.replace(/^\/+|\/+$/g, "")}/chat/completions`.replace(/^\//, "");
      const dir = join(hermetic ? join(options.privateRoot!, "config") : own.dir, "custom_providers");
      if (options.printOnly !== true) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (!hermetic) sweep(dir);
        writePrivate(join(dir, `${id}.json`), JSON.stringify(definition));
        if (!hermetic) created.push(join(dir, `${id}.json`));
      }
      env.GOOSE_PROVIDER = id;
    }
  } catch (error) { finalize(); throw error; }
  return { env, finalize };
}

/** Whether Goose's own configuration selects a provider a hermetic run could carry. */
export function gooseOwnConfigured(environment: NodeJS.ProcessEnv, request?: RunRequest): boolean {
  return selected(request, environment) !== null;
}
