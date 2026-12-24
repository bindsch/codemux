/**
 * A tool loop for a harness that cannot call tools itself.
 *
 * Some harnesses have no MCP client (aider 0.86.2). Codemux then runs the
 * tool calls on the harness's behalf. This loopback HTTP listener stands
 * in for an OpenAI-compatible provider endpoint for one run or session.
 * For every chat-completions request the harness sends it:
 *
 * 1. adds the tools of the attached source to the request;
 * 2. sends the request to the real endpoint, never as a stream;
 * 3. when the model answers with tool calls, calls each tool, appends the
 *    assistant message and one tool message per call, and sends again;
 * 4. returns the first answer without tool calls to the harness, as a
 *    stream when the harness asked for one.
 *
 * A 2xx body without a completion message is a failure, answered 502
 * with the provider's message (provider-answer.ts). A 2xx body is read
 * with a byte bound and an idle and a total time bound (response-body.ts):
 * a larger one is answered 502 `codemux_response_too_large`, and one that
 * stalls or does not end is answered 502 `codemux_upstream_timeout` after
 * the retries a request with tool results gets.
 *
 * One request has one answer. The loop runs the tool calls of a single
 * choice, so a request with `n` other than 1 is refused with 400, and an
 * answer with more than one choice is a failure, answered 502: the tool
 * calls of a second choice would never run.
 *
 * The harness sees an ordinary completion. The loop forwards the
 * harness's own headers, its credential among them, so it forwards only
 * what the provider meter would (provider-meter/admission.ts): a path
 * under the endpoint's base path, as a chat-completions POST or a GET of
 * the model listing. A request for `<gate>/admin/keys` with an endpoint
 * of `https://host/v1` is refused with 403; it never becomes
 * `https://host/admin/keys`. Every other method and path is refused too.
 *
 * A request that already carries tool results is sent again when the
 * endpoint answers 429 or 5xx, or when the connection fails before the
 * answer is read: if that failure went back to the harness, the harness
 * would start over and the tools would run a second time. A GET of the
 * model listing is sent again the same way. The first request of a
 * harness call is not: the harness retries it itself.
 *
 * A first request, or a GET of the model listing, that ends on a failed
 * connection is answered 502 and is not kept as the loop's failure
 * (`failureError`): no tool ran for it, so the harness may ask again and
 * finish as if it had asked once. Every other error is kept: an error of
 * the tool source or the observer, and a connection that failed after the
 * retries of a request with tool results, because the harness then starts
 * over and the tools run a second time. So is every error answer to a
 * harness request whose tools already ran (review 24): a 429 or 5xx that
 * outlasted the retries, a timeout, an unreadable answer, the round
 * limit. After such a failure (`toolsRanFailure`) no further chat
 * request is sent or runs a tool: each is answered 502, so a harness
 * that retries cannot repeat a completed tool action. A failure before
 * any tool ran (a tool source that could not start) does not block the
 * harness's next request.
 *
 * Limits: only the chat-completions wire is handled; the harness's own
 * history keeps the final answers only, so a later request of the same
 * run does not repeat earlier tool calls; a request that brings tools of
 * its own is refused, because the loop could not run them.
 */
import { createHash, randomBytes } from "node:crypto";
import { isRedirect } from "../http-redirect.js";
import { parseJsonKeepingNumbers, stringifyKeepingNumbers } from "../json-numbers.js";
import { queryCredentials, secretRedactor, type SecretRedactor } from "../secret-redaction.js";
import { basePathSuffix, forwardedSearch } from "../loopback-base-url.js";
import { meterBasePath, methodRefusal, pathRefusal, type MeterRefusal } from "../provider-meter/admission.js";
import { completionFailure, eventStreamFailure, isEventStream } from "./provider-answer.js";
import { readResponseText, ResponseTimeoutError, ResponseTooLargeError, type ResponseBodyLimits } from "./response-body.js";

type Json = Record<string, any>;

/** One tool as the model is told about it. */
export interface LoopTool {
  name: string;
  description?: string;
  /** The JSON schema of the arguments. */
  parameters: Json;
}

export interface LoopToolSource {
  /** The tools, read once before the first model request. */
  tools(): Promise<readonly LoopTool[]>;
  /** Runs one call and returns the text the model receives. `rawArguments`
   * is the model's argument string, which may not be valid JSON. `signal`
   * aborts when the harness closes its request: the source then stops the
   * running call. It is one object per harness request, the same one the
   * observer's `request` gets. */
  call(name: string, rawArguments: string, callId: string, signal?: AbortSignal): Promise<string>;
}

/** What an evidence recorder sees of the loop (aider-experiment-run.ts). */
export interface LoopObserver {
  /** The exact body about to be sent to the endpoint. A throw refuses the
   * request. `exchange` is the signal of the harness request the body
   * belongs to, the one its tool calls were run with. */
  request(bytes: Uint8Array, exchange?: AbortSignal): unknown;
  /** The endpoint answered 2xx for that body. */
  accepted(token: unknown, response: Json): void;
}

export interface ChatToolLoopOptions {
  maxRounds?: number;
  observer?: LoopObserver;
  send?: (request: Request) => Promise<Response>;
  /** Waits between attempts of a request that carries tool results, and
   * of a GET of the model listing, in milliseconds; the endpoint's Retry-After is used when it is longer. */
  retryDelaysMs?: readonly number[];
  /** The bounds on one 2xx body: bytes, idle time, total time (response-body.ts). */
  responseLimits?: ResponseBodyLimits;
}

const HOP_HEADERS = new Set(["host", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade",
  "proxy-connection", "proxy-authorization", "te", "trailer", "accept-encoding", "content-encoding"]);
const DROPPED_RESPONSE_HEADERS = new Set(["connection", "content-length", "content-encoding", "transfer-encoding", "keep-alive"]);
const MAX_REQUEST_BYTES = 64 * 1024 * 1024;
export const DEFAULT_TOOL_LOOP_ROUNDS = 64;
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
const MAX_RETRY_AFTER_MS = 60_000;

function retryAfterMs(response: Response): number {
  const seconds = Number(response.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS) : 0;
}

function errorResponse(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { message: `codemux tool loop: ${message}`, type: "invalid_request_error", param: null, code } }),
    { status, headers: { "content-type": "application/json" } });
}

/** The completion as a stream of the same content, for a harness that
 * asked for one. The completion has one choice without tool calls, with
 * content or a refusal and with a finish reason: the loop refuses any
 * other answer before it gets here, so nothing is invented. A refusal is sent as
 * `delta.refusal`, as the endpoint's own stream sends it: a refused
 * request is never turned into an empty answer. */
export function completionAsStream(completion: Json): string {
  const base = { id: completion.id, object: "chat.completion.chunk", created: completion.created, model: completion.model };
  const choice: Json = Array.isArray(completion.choices) && isRecord(completion.choices[0]) ? completion.choices[0] : {};
  const message: Json = isRecord(choice.message) ? choice.message : {};
  const index: number = Number.isInteger(choice.index) ? choice.index : 0;
  const refused = typeof message.refusal === "string";
  // The message's own content: text, or null on the wire beside a
  // refusal. The loop refused a message without either (provider-answer.ts).
  const delta: Json = { role: "assistant", content: message.content ?? null };
  if (refused) delta.refusal = message.refusal;
  if (typeof message.reasoning_content === "string") delta.reasoning_content = message.reasoning_content;
  const chunks: Json[] = [{ ...base, choices: [{ index, delta, finish_reason: null }] },
    { ...base, choices: [{ index, delta: {}, finish_reason: choice.finish_reason }] }];
  if (completion.usage !== undefined) chunks.push({ ...base, choices: [], usage: completion.usage });
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
}

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Adds the numeric token counts of one response to the running total,
 * including the counts in nested objects (prompt_tokens_details,
 * completion_tokens_details). Any other value keeps its first reading. */
export function addUsage(total: Json | null, usage: unknown): Json | null {
  if (!isRecord(usage)) return total;
  const sum: Json = total ?? {};
  for (const [key, value] of Object.entries(usage)) {
    if (typeof value === "number") sum[key] = (typeof sum[key] === "number" ? sum[key] : 0) + value;
    else if (isRecord(value) && (sum[key] == null || isRecord(sum[key]))) sum[key] = addUsage(sum[key] ?? null, value);
    else if (sum[key] === undefined) sum[key] = value;
  }
  return sum;
}

/** The answer to the harness for an upstream redirect, which is not
 * passed on (the provider meter's rule, provider-meter/proxy.ts). A
 * harness that followed an absolute Location would talk to the endpoint
 * directly, without the tools and unobserved; a relative one would
 * resolve outside this run's gated path. */
async function redirectRefusal(response: Response, target: string): Promise<Response> {
  await response.body?.cancel().catch(() => undefined);
  let host = "an unnamed location";
  try { host = new URL(response.headers.get("location") ?? "", target).host; } catch { /* unparseable Location */ }
  return errorResponse(502, "codemux_upstream_redirect", `the endpoint answered ${response.status} with a redirect to ${host}; ` +
    "the loop does not follow redirects, so set the provider override base URL to the final endpoint");
}


/** The meter's refusal in the loop's own words and error shape. */
function admissionRefusal(refusal: MeterRefusal, message?: string): Response {
  const response = errorResponse(refusal.status, refusal.code,
    message ?? refusal.message.replace(/^codemux provider meter: /, "").replaceAll("the meter", "the loop"));
  if (refusal.status === 405) response.headers.set("allow", "GET, POST");
  return response;
}

/** The answer to a request the harness has closed. Nothing reads it. */
/** Waits `ms`, or until `signal` aborts. True when the signal aborted. */
export function abortableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(true);
  return new Promise((resolve) => {
    const abort = (): void => { clearTimeout(timer); resolve(true); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(false); }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** The connection to the endpoint failed, or its answer did not arrive,
 * on a request that carries no tool result. The harness is answered 502
 * and may ask again, so the loop does not keep this as its failure. */
export class UpstreamRequestError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "UpstreamRequestError";
  }
}

function cancelledResponse(): Response {
  return errorResponse(499, "codemux_request_cancelled", "the harness closed the request");
}

export class ChatToolLoop {
  private server: ReturnType<typeof Bun.serve> | null = null;
  private readonly upstream: URL;
  private readonly suffix: string;
  /** The endpoint's path as the URL parser normalizes it: every forwarded path stays under it. */
  private readonly basePath: string;
  /** A path prefix only this run's harness knows: the listener is on
   * loopback, where any local process could otherwise use the run's tools. */
  private readonly gate = `/cmx-${randomBytes(16).toString("hex")}`;
  private toolList: Promise<Json[]> | null = null;
  private readonly served = new Set<string>();
  private rounds = 0;
  private failure: Error | null = null;

  constructor(upstreamBaseUrl: string, private readonly source: LoopToolSource, private readonly options: ChatToolLoopOptions = {}) {
    this.upstream = new URL(upstreamBaseUrl);
    // The endpoint's own path, without its query string: the harness
    // appends its paths to this URL as a string, and a query can hold a
    // key. The loop keeps the query and adds it to each request it
    // forwards, as the provider meter does (loopback-base-url.ts).
    this.suffix = basePathSuffix(upstreamBaseUrl);
    this.basePath = meterBasePath(this.upstream);
    this.redact = secretRedactor(queryCredentials(this.upstream.search));
  }

  /** Starts the listener; returns the base URL the harness is given. */
  start(): string {
    this.server = Bun.serve({ hostname: "127.0.0.1", port: 0, maxRequestBodySize: MAX_REQUEST_BYTES, idleTimeout: 0,
      fetch: (request) => this.handle(request).then((response) => {
        // An error answer after this request's tools ran is the run's
        // failure, whichever branch produced it. A harness that closed
        // its own request is not one.
        this.noteClosedAfterTools(request);
        if (response.status >= 400 && this.ranTools.has(request) && !request.signal.aborted) {
          this.afterTools ??= new Error(`the tool loop answered HTTP ${response.status} to a request whose tools had already run`);
          this.failure ??= this.afterTools;
        }
        if (!this.redact.active) return response;
        return new Response(this.redact.stream(response.body), { status: response.status, statusText: response.statusText, headers: this.redact.headers(response.headers) });
      }, (error) => {
        const failure = error instanceof Error ? error : new Error(String(error));
        // A failed connection before any tool ran is the harness's to
        // retry. Any other error is the run's failure.
        if (!(failure instanceof UpstreamRequestError)) this.failure ??= failure;
        if (!this.noteClosedAfterTools(request) && this.ranTools.has(request)) this.afterTools ??= failure;
        return errorResponse(502, "codemux_tool_loop_failed", this.redact.text(failure.message));
      }) });
    return this.url;
  }

  get url(): string {
    if (this.server === null) throw new Error("the tool loop has not started");
    return `http://127.0.0.1:${this.server.port}${this.gate}${this.suffix}`;
  }

  /** The one model every answer named, else null. */
  get servedModel(): string | null { return this.served.size === 1 ? [...this.served][0]! : null; }
  /** Model requests sent to the endpoint so far. */
  get modelRequests(): number { return this.rounds; }
  /** The first error a request ended with, if any. A failed connection on a request without tool results is not one. */
  get failureError(): Error | null { return this.failure; }
  /** Removes the credentials of the endpoint URL's hidden query from every answer (review 24, secret-redaction.ts). */
  private readonly redact: SecretRedactor;
  /** The first failure of a request whose tools had already run, if any.
   * A run that has one must fail: the harness saw an error for work that
   * was done, and its retry is refused so no tool runs twice. */
  get toolsRanFailure(): Error | null { return this.afterTools; }
  private afterTools: Error | null = null;
  /** The conversations (requestKeys) of requests the harness closed after
   * their tools had run. Closing is not a failure: an interrupted session
   * turn does it, and the next turn sends a longer conversation. The same
   * conversation sent again is a retry that would run the same tool calls
   * a second time, so it is refused and the run fails (review 25). */
  private readonly closedAfterTools = new Set<string>();
  /** The digest of the messages each chat request arrived with. */
  private readonly requestKeys = new WeakMap<Request, string>();

  private noteClosedAfterTools(request: Request): boolean {
    if (!this.ranTools.has(request) || !request.signal.aborted) return false;
    const key = this.requestKeys.get(request);
    if (key !== undefined) this.closedAfterTools.add(key);
    return true;
  }

  /** Harness requests for which at least one tool call was started. */
  private readonly ranTools = new WeakSet<Request>();

  async stop(): Promise<void> {
    await this.server?.stop(true);
    this.server = null;
  }

  stopSync(): void {
    void this.server?.stop(true);
    this.server = null;
  }

  private headers(request: Request): Headers {
    const headers = new Headers();
    request.headers.forEach((value, name) => { if (!HOP_HEADERS.has(name.toLowerCase())) headers.append(name, value); });
    headers.set("accept-encoding", "identity");
    return headers;
  }

  private tools(): Promise<Json[]> {
    if (this.toolList !== null) return this.toolList;
    const list: Promise<Json[]> = this.source.tools().then((tools) => tools.map((tool) => ({ type: "function",
      function: { name: tool.name, ...(tool.description === undefined ? {} : { description: tool.description }), parameters: tool.parameters } })));
    // A failed read is not kept: the next model request asks the source again.
    list.catch(() => { if (this.toolList === list) this.toolList = null; });
    return this.toolList = list;
  }

  private async handle(request: Request): Promise<Response> {
    const incoming = new URL(request.url);
    if (!incoming.pathname.startsWith(`${this.gate}/`) && incoming.pathname !== this.gate) return new Response("not found\n", { status: 404 });
    // Read once: the tool source and the observer know the harness request by this object.
    const signal = request.signal;
    const pathname = incoming.pathname.slice(this.gate.length) || "/";
    // The meter's admission rules, before anything is read or sent: the
    // path stays under the endpoint's base path, and only a POST of a
    // chat completion or a GET of the model listing goes on.
    const outside = pathRefusal(pathname, this.basePath);
    if (outside !== null) return admissionRefusal(outside);
    const method = methodRefusal(request.method, pathname);
    const chat = request.method === "POST" && pathname.endsWith("/chat/completions");
    if (method !== null || (request.method === "POST" && !chat)) {
      return admissionRefusal(method?.status === 403 ? method : { status: method?.status ?? 400, code: method?.code ?? "codemux_unrecognized_request", message: "" },
        method?.status === 403 ? undefined : `${request.method} ${pathname} is not forwarded; the loop forwards chat-completions requests (POST) and the model listing (GET /models, /models/<id>)`);
    }
    // A string join, never a URL resolution: the path stays on the endpoint's host.
    const target = `${this.upstream.origin}${pathname}${forwardedSearch(this.upstream.search, incoming.search)}`;
    const send = this.options.send ?? ((upstream: Request) => fetch(upstream));
    const headers = this.headers(request);
    if (!chat) {
      // A GET of the model listing: the only other request that is forwarded.
      // It is sent again like a request with tool results: a failure here
      // would otherwise end a run before its first model request.
      const delays = this.options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
      let response: Response;
      for (let attempt = 0; ; attempt++) {
        let wait: number;
        try {
          response = await send(new Request(target, { method: "GET", headers, redirect: "manual", signal }));
          if (attempt >= delays.length || (response.status !== 429 && response.status < 500)) break;
          wait = Math.max(delays[attempt]!, retryAfterMs(response));
          await response.body?.cancel();
        } catch (error) {
          if (attempt >= delays.length || signal.aborted) throw new UpstreamRequestError(error);
          wait = delays[attempt]!;
        }
        if (await abortableDelay(wait, signal)) return cancelledResponse();
      }
      if (isRedirect(response)) return redirectRefusal(response, target);
      const passed = new Headers();
      response.headers.forEach((value, name) => { if (!DROPPED_RESPONSE_HEADERS.has(name.toLowerCase())) passed.append(name, value); });
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers: passed });
    }
    // After a kept failure nothing more is sent and no tool runs again.
    if (this.afterTools !== null) {
      return errorResponse(502, "codemux_tool_loop_failed", `an earlier request of this run failed after its tools ran, so no further request is sent: ${this.afterTools.message}`);
    }
    if ((request.headers.get("content-encoding") ?? "identity").trim().toLowerCase() !== "identity") {
      return errorResponse(415, "codemux_unreadable_request", "a compressed request body cannot be read");
    }
    let body: Json;
    try {
      const parsed: unknown = parseJsonKeepingNumbers(await request.text());
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || !Array.isArray((parsed as Json).messages)) throw new Error("no messages");
      body = parsed as Json;
    } catch { return errorResponse(400, "codemux_unreadable_request", "the request body is not a chat-completions request"); }
    const key = createHash("sha256").update(JSON.stringify(body.messages)).digest("hex");
    if (this.closedAfterTools.has(key)) {
      this.afterTools = new Error("the harness closed a request whose tools had already run and then sent the same conversation again");
      this.failure ??= this.afterTools;
      return errorResponse(502, "codemux_tool_loop_failed", `no tool runs a second time: ${this.afterTools.message}`);
    }
    this.requestKeys.set(request, key);
    if (Array.isArray(body.tools) && body.tools.length > 0 || body.functions !== undefined) {
      return errorResponse(400, "codemux_harness_tools", "the harness sent tools of its own, which the loop cannot run");
    }
    // One choice per request: the loop runs the tool calls of one choice
    // and returns one answer, so it never asks the endpoint for several.
    if (body.n !== undefined && body.n !== null && body.n !== 1) {
      return errorResponse(400, "codemux_multiple_choices", `the request asks for ${JSON.stringify(body.n)} choices (\`n\`); the loop answers one choice per request`);
    }
    const wantsStream = body.stream === true;
    delete body.stream_options;
    body.stream = false;
    body.tools = await this.tools();
    headers.set("content-type", "application/json");
    let usage: Json | null = null;
    const limit = this.options.maxRounds ?? DEFAULT_TOOL_LOOP_ROUNDS;
    for (let round = 0; round < limit; round++) {
      const bytes = new TextEncoder().encode(stringifyKeepingNumbers(body));
      const delays = round === 0 ? [] : this.options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
      let token: unknown;
      let response: Response;
      let text = "";
      for (let attempt = 0; ; attempt++) {
        token = this.options.observer?.request(bytes, signal);
        this.rounds++;
        let wait: number;
        try {
          response = await send(new Request(target, { method: "POST", headers, body: bytes, redirect: "manual", signal: request.signal }));
          // The body is read here, so a connection lost while it arrives is tried again too.
          if (response.ok) { text = await readResponseText(response, this.options.responseLimits); break; }
          if (attempt >= delays.length || (response.status !== 429 && response.status < 500)) break;
          wait = Math.max(delays[attempt]!, retryAfterMs(response));
          await response.body?.cancel();
        } catch (error) {
          // A body past the byte bound is not asked for again: the same request gets the same body.
          if (error instanceof ResponseTooLargeError) return errorResponse(502, "codemux_response_too_large", error.message);
          // A connection that failed is tried again like a 429, unless the harness closed its request.
          // So is a body that stalled or did not end in time; the last attempt's stall is the answer.
          // A harness that closed its request after a tool ran did not fail the run: the close is noted, not kept as an error.
          if (round > 0 && request.signal.aborted) return cancelledResponse();
          if (attempt >= delays.length || request.signal.aborted) {
            if (error instanceof ResponseTimeoutError && !request.signal.aborted) return errorResponse(502, "codemux_upstream_timeout", error.message);
            // Without tool results the harness can ask again and nothing ran twice.
            throw round === 0 ? new UpstreamRequestError(error) : error;
          }
          wait = delays[attempt]!;
        }
        // A harness that closed its request ends the wait and gets no further send.
        if (await abortableDelay(wait, request.signal)) return cancelledResponse();
      }
      if (isRedirect(response)) return redirectRefusal(response, target);
      if (!response.ok) {
        if (round > 0) console.error(`codemux: tool loop: the endpoint answered ${response.status} to a request that carries tool results`);
        const passed = new Headers();
        response.headers.forEach((value, name) => { if (!DROPPED_RESPONSE_HEADERS.has(name.toLowerCase())) passed.append(name, value); });
        return new Response(response.body, { status: response.status, statusText: response.statusText, headers: passed });
      }
      // A 2xx body is an answer only when it carries a completion message:
      // an error object, a missing choice, or an event stream is a failure
      // that goes to the harness with the provider's own message.
      if (isEventStream(response.headers.get("content-type"), text)) return errorResponse(502, "codemux_upstream_error", eventStreamFailure(text));
      let completion: Json;
      try { completion = JSON.parse(text) as Json; }
      catch { return errorResponse(502, "codemux_unreadable_response", "the endpoint's answer is not JSON"); }
      const refused = completionFailure(completion);
      if (refused !== null) return errorResponse(502, "codemux_upstream_error", refused);
      // The request asked for one choice. A second one could hold tool
      // calls the loop would never run, so the answer is not passed on.
      if (completion.choices.length !== 1) {
        return errorResponse(502, "codemux_upstream_error", `the endpoint answered with ${completion.choices.length} choices to a request for one`);
      }
      this.options.observer?.accepted(token, completion);
      if (typeof completion.model === "string" && completion.model !== "") this.served.add(completion.model);
      usage = addUsage(usage, completion.usage);
      const message: Json = completion.choices[0].message;
      const calls: Json[] = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      if (calls.length === 0) {
        if (usage !== null) completion.usage = usage;
        if (!wantsStream) return Response.json(completion);
        return new Response(completionAsStream(completion), { headers: { "content-type": "text/event-stream" } });
      }
      body.messages.push(message);
      for (const call of calls) {
        // A harness that closed its request (an interrupted session turn)
        // gets no further tool call; the running one is told through the signal.
        if (request.signal.aborted) return cancelledResponse();
        const id = typeof call.id === "string" ? call.id : "";
        const name = typeof call.function?.name === "string" ? call.function.name : "";
        this.ranTools.add(request);
        const text = await this.source.call(name, typeof call.function?.arguments === "string" ? call.function.arguments : "", id, signal);
        body.messages.push({ role: "tool", tool_call_id: id, content: text });
      }
      if (request.signal.aborted) return cancelledResponse();
    }
    return errorResponse(400, "codemux_tool_loop_limit", `the model kept calling tools for ${limit} rounds without an answer`);
  }
}
