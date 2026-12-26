/**
 * What the provider meter may do to a model request besides reading its
 * response. Each action is off unless the launch asked for it:
 *
 * - output cap: lower the request's own output-token field to the cap.
 *   The provider enforces it; the harness does not know, so a cut answer
 *   arrives as a length stop;
 * - context cap: refuse a request whose prompt is estimated above the cap
 *   before it is sent. The estimate is the body's bytes divided by a
 *   bytes-per-token ratio that starts low (three bytes per token, so the
 *   first estimate errs toward refusing) and is replaced, after the first
 *   counted response, by the run's request bytes over the provider's own
 *   prompt counts (PromptRatio);
 * - spend cap: refuse every request once the charged responses reach the
 *   limit, or once a response could not be priced. A response is charged
 *   when it ends, so the response that crosses the limit is paid. A
 *   request that arrives while others are in flight waits until the
 *   charged spend plus a reservation for each of those is below the limit
 *   (spend-admission.ts states the reservation and what it does not cover).
 *
 * A refusal is HTTP 400 in the error shape of the request's wire, so the
 * harness's client does not retry it.
 */
import type { MeterRecord } from "./records.js";
import type { ModelPrice } from "../complete/prices.js";

type Json = Record<string, unknown>;

/** `ollama` is Ollama's own API (/api/chat, /api/generate); `cohere` is Cohere's chat API (/v1/chat, /v2/chat). */
export type MeterWire = "openai-chat" | "openai-responses" | "anthropic" | "gemini" | "ollama" | "cohere";
export type MeterStop = "budget-limit" | "budget-unpriced" | "context-cap-exceeded";

/** One forwarded model request, as the meter saw it. */
export interface MeterExchange {
  path: string;
  wire: MeterWire;
  /** The parsed request body, after any cap the meter applied. */
  request: Json;
  /** The endpoint's HTTP status. */
  status: number;
  contentType: string | null;
  response: Promise<string | null>;
}

export interface MeterPolicy {
  maxOutputTokens?: number;
  maxContextTokens?: number;
  /** The models whose Gemini-wire requests get a thinking budget of 0: a
   * run with `--effort none` on a harness that has no off switch of its
   * own (agy; src/adapters/agy-effort-none.ts). */
  geminiThinkingOffModels?: readonly string[];
  /** Prices one response for the run's cost estimate when no spend limit
   * does: the operator's price, else the table's for the model, else null. */
  price?(model: string | null): ModelPrice | null;
  /** Whether the price is the operator's stated one (else codemux's table). */
  priceStated?: boolean;
  /** Forward, unread, the requests under the endpoint's path that the meter does not read
   * (a cache, file or listing call). Set only on a meter that holds no key and keeps no
   * limit or cap (the own-configuration route without --max-budget-usd, provider-meter/launch.ts):
   * it observes, and the harness reaches what it would reach without the meter. */
  forwardUnread?: boolean;
  /** Paths forwarded unread under a limit: control requests that generate nothing
   * (Gemini's cachedContents). Set only on a meter that holds no key (the
   * own-configuration route, provider-meter/launch.ts). Their cost, if the
   * provider bills one, is outside the limit: cache storage is billed by time. */
  controlPaths?: RegExp;
  /** Several endpoints behind one meter (routes.ts): the base URL a request is
   * forwarded under, or null when no endpoint of the run takes it. The meter
   * is then built on ROUTED_BASE, and the spend counter is the one meter's. */
  route?(pathname: string, body: Record<string, unknown> | null): string | null;
  /** Where the meter writes its one-line notes of refused requests; stderr by default. */
  note?(line: string): void;
  /** A reader for an experiment's evidence (src/experiment-meter-capture.ts):
   * called once for each forwarded model request with the body as sent
   * upstream and a promise of the response text, null when the response
   * was not successful, had no body, or exceeded the meter's bound. */
  observe?(exchange: MeterExchange): void;
  /** A session's readers (src/session/meter.ts): each parsed event of a
   * successful streamed model response as it arrives, with the request's body, and each model
   * request's record once its usage is read. */
  onStreamValue?(value: unknown, request: Json | null): void;
  onSettled?(record: MeterRecord): void;
  budget?: {
    limitUsd: number;
    /** The price of one response: the operator's, else the table's for the model, else null. */
    price(model: string | null): ModelPrice | null;
  };
}

export const INITIAL_BYTES_PER_TOKEN = 3;

/**
 * The run's bytes-per-token ratio: the request bytes of every counted
 * response divided by their prompt tokens. One response's own ratio
 * replaced it before (review a35), so a single unusual request set the
 * estimate of the next one, and concurrent requests overwrote each other.
 * What remains: a response billed for prompt tokens its body did not
 * carry (a Gemini request that names `cachedContent`) still lowers the
 * ratio, by its share of the run's bytes and tokens, and a later request
 * may be refused; it is counted because a prompt the body does not show
 * must err toward refusing. A body that is mostly binary (a base64 image)
 * raises the ratio, so a later oversized request may pass the estimate;
 * the provider's own count then stops the run (`context-cap-exceeded`).
 */
export class PromptRatio {
  value = INITIAL_BYTES_PER_TOKEN;
  private bytes = 0;
  private tokens = 0;

  add(requestBytes: number, promptTokens: number): void {
    if (promptTokens <= 0 || requestBytes <= 0) return;
    this.bytes += requestBytes;
    this.tokens += promptTokens;
    this.value = this.bytes / this.tokens;
  }
}

/** The wire of a JSON model request, by its path and body shape; null for anything else. */
export function requestWire(path: string, body: Json): MeterWire | null {
  // Gemini's token-count and embedding calls carry `contents` too but
  // generate nothing and report no usage: read as a model request they
  // would end a budgeted run as unpriced (review of 2026-12-10).
  if (/:(?:countTokens|embedContent|batchEmbedContents)$/.test(path) || countsOnly(path)) return null;
  if (Array.isArray(body["contents"])) return "gemini";
  // The legacy completions endpoint: a `prompt`, and the chat wire's model, usage, output field and error shape.
  if (body["prompt"] !== undefined && /\/completions\/?$/.test(path) && !/\/chat\/completions\/?$/.test(path)) return "openai-chat";
  // Codex's compaction call is a Responses request, whatever its body names (admission.ts).
  if (/\/responses\/compact\/?$/.test(path) || (body["input"] !== undefined && /\/responses\/?$/.test(path))) return "openai-responses";
  const chatBody = Array.isArray(body["messages"]);
  if (/\/api\/(?:chat|generate)\/?$/.test(path) && (chatBody || body["prompt"] !== undefined)) return "ollama";
  if (/\/v[12]\/chat\/?$/.test(path) && (chatBody || typeof body["message"] === "string")) return "cohere";
  if (!chatBody) return null;
  return /\/chat\/completions\/?$/.test(path) ? "openai-chat" : /\/messages\/?$/.test(path) ? "anthropic" : "openai-chat";
}

/** A POST that only counts tokens: it generates nothing and is not billed. */
export function countsOnly(path: string): boolean {
  return /:countTokens$/.test(path) || /\/messages\/count_tokens\/?$/.test(path);
}

/** Whether the policy limits the run: a spend limit or a token cap. Under
 * one, a POST the meter cannot read as a model request is not forwarded
 * (proxy.ts): it would pass every cap, and its spend would be missing
 * from the total (review round 8). */
export function limitsRun(policy: MeterPolicy): boolean {
  return policy.budget !== undefined || policy.maxOutputTokens !== undefined || policy.maxContextTokens !== undefined;
}

/** The model a request names: its `model` field, or the Gemini path segment. */
export function requestedModel(path: string, body: Json): string | null {
  if (typeof body["model"] === "string" && body["model"] !== "") return body["model"];
  const match = /\/models\/([^/:]+):[A-Za-z]+$/.exec(path);
  return match ? decodeURIComponent(match[1]!) : null;
}

/** A negative value is not a smaller limit: servers read it as "no limit"
 * (Ollama's `num_predict` -1 and -2, llama.cpp's `max_tokens` -1), so it is
 * replaced by the cap on every wire (review 29). */
function lower(holder: Json, field: string, cap: number): boolean {
  const current = holder[field];
  if (typeof current === "number" && Number.isFinite(current) && current >= 0 && current <= cap) return false;
  holder[field] = cap;
  return true;
}

/** Anthropic's smallest thinking budget. */
export const ANTHROPIC_MIN_THINKING_BUDGET = 1024;

/** After `max_tokens` was lowered to `cap` on the Anthropic wire: Anthropic
 * refuses a request whose `thinking.budget_tokens` is not below `max_tokens`
 * ("max_tokens must be greater than thinking.budget_tokens") or is below
 * 1024. A budget at or above the cap is lowered to half the cap, and not
 * below 1024, so the answer keeps the other half. A cap of 1024 or less has
 * no valid budget: the `thinking` field is removed, which on every model
 * that takes a budget means no thinking. A request without a numeric budget
 * (adaptive thinking, none) is left as it is. */
function fitThinkingBudget(body: Json, cap: number): void {
  const thinking = body["thinking"];
  if (typeof thinking !== "object" || thinking === null || Array.isArray(thinking)) return;
  const budget = (thinking as Json)["budget_tokens"];
  if (typeof budget !== "number" || budget < cap) return;
  if (cap <= ANTHROPIC_MIN_THINKING_BUDGET) delete body["thinking"];
  else (thinking as Json)["budget_tokens"] = Math.max(ANTHROPIC_MIN_THINKING_BUDGET, Math.floor(cap / 2));
}

/** Whether the endpoint is OpenAI's own API: `api.openai.com` or a regional
 * host of it (`eu.api.openai.com`). */
export function isOpenAiOwnHost(host: string | undefined): boolean {
  return host !== undefined && /^(?:[a-z0-9-]+\.)?api\.openai\.com$/i.test(host);
}

/** Lowers the request's output-token field to `cap`; never raises one. True
 * when the body changed. `upstreamHost` is the host name the request is
 * forwarded to; it decides only which field a chat request that names none
 * gets. */
export function applyOutputCap(wire: MeterWire, body: Json, cap: number, upstreamHost?: string): boolean {
  if (wire === "openai-responses") return lower(body, "max_output_tokens", cap);
  if (wire === "anthropic") {
    const changed = lower(body, "max_tokens", cap);
    if (changed) fitThinkingBudget(body, cap);
    return changed;
  }
  if (wire === "gemini" || wire === "ollama") {
    // Gemini: generationConfig.maxOutputTokens. Ollama: options.num_predict.
    const [holder, field] = wire === "gemini" ? ["generationConfig", "maxOutputTokens"] : ["options", "num_predict"];
    const existing = body[holder];
    const config: Json = typeof existing === "object" && existing !== null && !Array.isArray(existing) ? existing as Json : {};
    const changed = lower(config, field, cap);
    body[holder] = config;
    return changed;
  }
  if (wire === "cohere") return lower(body, "max_tokens", cap);
  // Chat: a request names one of the two fields, or neither. A field the
  // request names is lowered where it stands, both when both are present.
  // With neither, the field depends on the endpoint. OpenAI's own API takes
  // `max_completion_tokens` on every chat model, and its reasoning models
  // (o1, o3, o4-mini, gpt-5 and later) answer `max_tokens` with HTTP 400
  // (review 15). Any other OpenAI-compatible server gets `max_tokens`, the
  // field all of them read; an older server may not know the newer one. The
  // legacy completions endpoint (a `prompt`, no `messages`) has only
  // `max_tokens`.
  if ("max_completion_tokens" in body || "max_tokens" in body) {
    const completion = "max_completion_tokens" in body ? lower(body, "max_completion_tokens", cap) : false;
    const legacy = "max_tokens" in body ? lower(body, "max_tokens", cap) : false;
    return completion || legacy;
  }
  return lower(body, isOpenAiOwnHost(upstreamHost) && Array.isArray(body["messages"]) ? "max_completion_tokens" : "max_tokens", cap);
}

/** A streamed chat completion reports usage only on request; the caps
 * that read usage ask for it. True when the body changed. */
export function requestStreamUsage(wire: MeterWire, body: Json): boolean {
  if (wire !== "openai-chat" || body["stream"] !== true) return false;
  const existing = body["stream_options"];
  const options: Json = typeof existing === "object" && existing !== null && !Array.isArray(existing) ? existing as Json : {};
  if (options["include_usage"] === true) return false;
  options["include_usage"] = true;
  body["stream_options"] = options;
  return true;
}

export function estimatedPromptTokens(bodyBytes: number, bytesPerToken: number): number {
  return Math.ceil(bodyBytes / bytesPerToken);
}

/** The refusal body in the wire's own error shape. */
export function refusalBody(wire: MeterWire, code: string, message: string): string {
  if (wire === "gemini") return JSON.stringify({ error: { code: 400, message, status: "INVALID_ARGUMENT" } });
  if (wire === "anthropic") return JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } });
  if (wire === "ollama") return JSON.stringify({ error: message });
  if (wire === "cohere") return JSON.stringify({ message });
  return JSON.stringify({ error: { message, type: "invalid_request_error", param: null, code } });
}

export function stopMessage(stop: MeterStop, policy: MeterPolicy): string {
  if (stop === "budget-limit") return `codemux: the run reached its spend limit of ${policy.budget?.limitUsd} USD; no further model request is sent`;
  if (stop === "budget-unpriced") return "codemux: a model response could not be priced, so the spend limit cannot be kept; no further model request is sent";
  return `codemux: the provider accepted a prompt above the context cap of ${policy.maxContextTokens} tokens; no further model request is sent`;
}

/** The model a Gemini-wire request path names: the text between the last
 * `/models/` and the `:method` suffix, which is the last colon's. */
export function geminiPathModel(pathname: string): string | null {
  const at = pathname.lastIndexOf("/models/");
  if (at === -1) return null;
  const rest = pathname.slice(at + "/models/".length);
  const colon = rest.lastIndexOf(":");
  const name = colon === -1 ? rest : rest.slice(0, colon);
  return name === "" ? null : name;
}

/** Turns thinking off in one Gemini-wire request for a model on the list:
 * `generationConfig.thinkingConfig` becomes a thinking budget of 0, the
 * Gemini API's documented off value for a model that takes a budget. The
 * harness's own setting (a level, a dynamic budget, includeThoughts) is
 * replaced whole: a level and a budget are refused together. True when
 * the body changed. */
export function applyGeminiThinkingOff(wire: MeterWire, body: Json, pathname: string, models: readonly string[]): boolean {
  if (wire !== "gemini") return false;
  const model = geminiPathModel(pathname);
  if (model === null || !models.includes(model)) return false;
  const existing = body["generationConfig"];
  const config: Json = typeof existing === "object" && existing !== null && !Array.isArray(existing) ? existing as Json : {};
  config["thinkingConfig"] = { thinkingBudget: 0 };
  body["generationConfig"] = config;
  return true;
}
