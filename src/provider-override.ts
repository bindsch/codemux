/**
 * Per-harness provider overrides, driven by environment variables.
 *
 * An operator who wants one harness to talk to a different model provider
 * (an OpenAI-compatible gateway, a subscription endpoint such as Z.AI's)
 * exports three names before invoking codemux:
 *
 *   CODEMUX_<AGENT>_PROVIDER_BASE_URL   provider endpoint, absolute http(s) URL
 *   CODEMUX_<AGENT>_PROVIDER_API_KEY    credential, delivered to the harness only
 *   CODEMUX_<AGENT>_PROVIDER_MODEL      model name the provider serves
 *
 * plus two optional caps, meaningful only alongside the override above:
 *
 *   CODEMUX_<AGENT>_PROVIDER_MAX_OUTPUT_TOKENS   reply budget the harness enforces
 *   CODEMUX_<AGENT>_PROVIDER_MAX_CONTEXT_TOKENS  context window the harness assumes
 *
 * `<AGENT>` is the codemux agent id uppercased (`AIDER`, `OPENCODE`, …). The
 * adapter reads them from codemux's own environment and translates them into
 * whatever the harness consumes: environment variables the adapter provides,
 * or a config file inside a private per-run home the adapter creates and
 * removes. The key is never placed in argv, never printed, and never written
 * outside a 0600 file codemux owns for the length of the run.
 *
 * The override survives `--hermetic`: hermetic runs remove operator
 * configuration, but the override travels through the environment codemux
 * itself provides (adapter-provided keys always pass the sanitizer) or
 * through codemux's own file inside the private home — never through an
 * operator file the hermetic run would close.
 *
 * Resolution lives here, a pure function of the environment, so any spawn
 * codemux makes can call it: `codemux run` through the adapter, and
 * `codemux session` through the same adapter seams for every
 * override-capable harness — a session's spawns carry exactly what a run's
 * would, so the two paths cannot drift.
 *
 * Blank values count as unset, so an exported empty variable is harmless.
 */

import type { ModelPrice } from "./complete/prices.js";
import { meterCarriesCap, routedApiKey, routedBaseUrl, sessionMeterUpstream } from "./provider-meter/route.js";
import { registerRunSecret, registerUrlSecrets } from "./run-secrets.js";
import type { AgentId } from "./types.js";
import { UsageRefusalError, validateModelName } from "./validation.js";

export interface ProviderOverride {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  /** Reply budget, when the harness carries an output-token cap. */
  maxOutputTokens?: number;
  /** Context window, when the harness carries a context-token cap. */
  maxContextTokens?: number;
}

export type ProviderOverrideField = keyof ProviderOverride;

export interface ProviderOverrideEnvNames {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxOutputTokens: string;
  maxContextTokens: string;
}

/** The environment names for one agent's provider override and its caps. */
export function providerOverrideEnvNames(agent: AgentId): ProviderOverrideEnvNames {
  const prefix = `CODEMUX_${agent.toUpperCase()}_PROVIDER_`;
  return {
    baseUrl: `${prefix}BASE_URL`,
    apiKey: `${prefix}API_KEY`,
    model: `${prefix}MODEL`,
    maxOutputTokens: `${prefix}MAX_OUTPUT_TOKENS`,
    maxContextTokens: `${prefix}MAX_CONTEXT_TOKENS`,
  };
}

const MAX_API_KEY_BYTES = 4096;
// A credential must survive an HTTP header: no whitespace, no control
// characters, nothing that could smuggle a second header.
const API_KEY_PATTERN = /^[!-~]+$/;

/**
 * Reads and validates the override for one agent. Returns `null` when no
 * name is set (or every set name is blank). Throws on a half-configured or
 * malformed override — names only in the message, never a value, and never
 * the key.
 *
 * While a run's provider meter is up for this override and this
 * environment object (src/provider-meter/route.ts), the returned base URL
 * is the meter's loopback URL: that is what an adapter must deliver to the
 * harness. The route is found by the identity of `environment`, so a copy
 * of a metered run's environment reads the operator's URL.
 * `routed: false` returns the operator's own URL, for records and
 * comparisons that name the endpoint.
 */
export function readProviderOverride(
  agent: AgentId,
  environment: NodeJS.ProcessEnv = process.env,
  routed = true
): ProviderOverride | null {
  const names = providerOverrideEnvNames(agent);
  const baseUrl = environment[names.baseUrl]?.trim() || undefined;
  const apiKey = environment[names.apiKey]?.trim() || undefined;
  const model = environment[names.model]?.trim() || undefined;
  const maxOutputTokens = readTokenCap(environment[names.maxOutputTokens], names.maxOutputTokens);
  const maxContextTokens = readTokenCap(environment[names.maxContextTokens], names.maxContextTokens);
  if (
    baseUrl === undefined &&
    apiKey === undefined &&
    model === undefined &&
    maxOutputTokens === undefined &&
    maxContextTokens === undefined
  ) {
    return null;
  }
  if (baseUrl === undefined && apiKey === undefined && model === undefined) {
    // A cap alone cannot run: it sizes a provider the override names, so a
    // cap without one is a half-configured override, not a quiet no-op.
    const capName =
      maxOutputTokens !== undefined ? names.maxOutputTokens : names.maxContextTokens;
    throw new UsageRefusalError(
      `${capName} is set but no provider override is; a token cap applies only to ` +
        `a provider override, so also set ${names.baseUrl}, ${names.apiKey} and ${names.model}`
    );
  }

  if (baseUrl !== undefined) {
    // Control and whitespace characters are refused before the URL parser
    // runs (review round 292): WHATWG parsing silently strips tabs and
    // newlines, so a URL like `https://api.exa<TAB>mple.com/v1` parses as
    // the host `api.example.com` while the ORIGINAL string is what this
    // function returns and the adapters write — the configured endpoint
    // could differ from the supplied value, spending the provider
    // credential on a host the operator never named.
    if (/[\u0000-\u001F\u007F-\u009F\s]/.test(baseUrl)) {
      throw new UsageRefusalError(
        `${names.baseUrl} must not contain control or whitespace characters: ` +
          "URL parsing removes them silently, so the endpoint could differ " +
          "from the value supplied"
      );
    }
    // Braces are template syntax in the config files overrides write —
    // OpenCode substitutes {env:…}/{file:…} in config text (the reason
    // opencodeBareModel refuses them in models) and droid and pi expand
    // ${VAR} templates — so a base URL carrying one could splice an
    // environment variable's value or a file's content into a config
    // codemux writes (h4 review).
    if (baseUrl.includes("{") || baseUrl.includes("}")) {
      throw new UsageRefusalError(
        `${names.baseUrl} must not contain braces: OpenCode substitutes ` +
          "{env:…}/{file:…} and droid and pi expand ${VAR} templates in the " +
          "config files this override writes, so a brace could splice " +
          "another value into them"
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new UsageRefusalError(
        `${names.baseUrl} must be an absolute http(s) URL`
      );
    }
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.hash !== ""
    ) {
      throw new UsageRefusalError(
        `${names.baseUrl} must be a plain http(s) URL without credentials or fragment`
      );
    }
  }

  if (apiKey !== undefined) {
    if (Buffer.byteLength(apiKey, "utf8") > MAX_API_KEY_BYTES || !API_KEY_PATTERN.test(apiKey)) {
      throw new UsageRefusalError(
        `${names.apiKey} must be 1 to ${MAX_API_KEY_BYTES} printable ASCII bytes without whitespace`
      );
    }
  }

  if (model !== undefined) {
    try {
      validateModelName(model);
    } catch {
      throw new UsageRefusalError(`${names.model} is not a valid model name`);
    }
  }

  // The key reaches the child in its environment, its argv or a settings file, by harness: registered once, here.
  registerRunSecret(apiKey);
  registerUrlSecrets(baseUrl);
  // On a run whose meter holds the key, the adapter delivers the route's stand-in (src/project-command-keys.ts).
  return { baseUrl: routed ? routedBaseUrl(environment, agent, baseUrl) : baseUrl, apiKey: routed ? routedApiKey(environment, agent, baseUrl, apiKey) : apiKey,
    model, maxOutputTokens, maxContextTokens };
}

/** The operator's price for an override endpoint, in USD per million
 * tokens: `CODEMUX_<AGENT>_PROVIDER_INPUT_USD_PER_MTOK` and
 * `..._OUTPUT_USD_PER_MTOK` together, with an optional
 * `..._CACHED_INPUT_USD_PER_MTOK`. Null when neither required name is
 * set. A spend limit on an override run is counted at this price. */
export function readProviderPrice(agent: AgentId, environment: NodeJS.ProcessEnv = process.env): ModelPrice | null {
  const prefix = `CODEMUX_${agent.toUpperCase()}_PROVIDER_`;
  const read = (suffix: string): number | undefined => {
    const name = `${prefix}${suffix}`;
    const raw = environment[name]?.trim();
    if (raw === undefined || raw === "") return undefined;
    const value = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isFinite(value)) throw new UsageRefusalError(`${name} must be a non-negative decimal number of USD per million tokens`);
    return value;
  };
  const input = read("INPUT_USD_PER_MTOK");
  const output = read("OUTPUT_USD_PER_MTOK");
  const cachedInput = read("CACHED_INPUT_USD_PER_MTOK");
  if (input === undefined && output === undefined && cachedInput === undefined) return null;
  if (input === undefined || output === undefined) {
    throw new UsageRefusalError(`${prefix}INPUT_USD_PER_MTOK and ${prefix}OUTPUT_USD_PER_MTOK must be set together`);
  }
  return { input, output, ...(cachedInput === undefined ? {} : { cachedInput }) };
}

/** The identity form of a base URL — the part that names the endpoint —
 * for everything codemux records or compares: the session registry's
 * `provider_base_url` and the codex session-home key. Some gateways
 * take a key or token in the query (`?key=…`; the validator allows a
 * query but refuses credentials in the user/password parts and a
 * fragment), and the recorded URL is written to disk and echoed in
 * resume refusals, so the identity drops the query and fragment — the
 * spellings on either side of a resume comparison still match after a
 * key rotation. A string cut, never a URL re-render: `URL.toString()`
 * re-spells the rest (a trailing slash on a bare host, case, encoding)
 * and would silently break comparisons against recorded values. */
export function providerIdentityBaseUrl(given: string): string {
  // A session delivers its meter's loopback URL to the harness; the
  // identity is the operator's endpoint behind it (session/session-meter.ts).
  const baseUrl = sessionMeterUpstream(given);
  const cut = baseUrl.search(/[?#]/);
  return cut === -1 ? baseUrl : baseUrl.slice(0, cut);
}

/** Reads one cap: blank counts as unset, anything else must be a positive integer. */
function readTokenCap(raw: string | undefined, name: string): number | undefined {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === "") return undefined;
  // Digits only: no sign, no decimal point, no exponent — a cap the operator
  // cannot state as a whole number of tokens is a typo, not a rounding.
  if (!/^\d+$/.test(trimmed)) {
    throw new UsageRefusalError(`${name} must be a positive integer number of tokens`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new UsageRefusalError(`${name} must be a positive integer number of tokens`);
  }
  return value;
}

/**
 * Whether one harness can carry one of the caps: `true` when it can, or a
 * string naming the evidence-backed reason it cannot, which becomes the
 * refusal. A cap a harness cannot carry fails the run loudly before launch
 * — never a silent no-op, because a cap the operator set and codemux
 * dropped is a wrong-size request, not a missing feature.
 */
export type ProviderCapSupport = true | string;

export function assertProviderCap(
  agent: AgentId,
  override: ProviderOverride | null,
  cap: "maxOutputTokens" | "maxContextTokens",
  support: ProviderCapSupport,
  /** The adapter serves `run` or `check`, whose launches carry a provider meter. */
  metered = false
): void {
  if (override === null || override[cap] === undefined || support === true) return;
  // The run's provider meter enforces a cap the harness cannot carry.
  if (metered && meterCarriesCap(agent, cap)) return;
  const names = providerOverrideEnvNames(agent);
  throw new UsageRefusalError(`${names[cap]} cannot be honored: ${support}`);
}

/**
 * The subset of an override an adapter requires. `readProviderOverride`
 * already validated shapes; this only reports missing names, so a
 * half-configured override fails loudly instead of silently reaching the
 * harness's native provider.
 */
export function requireProviderOverride(
  agent: AgentId,
  override: ProviderOverride | null,
  required: readonly ("baseUrl" | "apiKey" | "model")[]
): ProviderOverride {
  if (override === null) {
    const names = providerOverrideEnvNames(agent);
    const missing = required.map((field) => names[field]).join(", ");
    throw new UsageRefusalError(`provider override requires ${missing} in the environment`);
  }
  const names = providerOverrideEnvNames(agent);
  const missing = required
    .filter((field) => override[field] === undefined)
    .map((field) => names[field]);
  if (missing.length > 0) {
    throw new UsageRefusalError(`provider override is missing ${missing.join(", ")}`);
  }
  return override;
}
