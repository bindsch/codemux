/**
 * The provider meter: a loopback HTTP forwarder that stands in for a
 * provider-override endpoint for the length of one run. The harness is
 * given the meter's URL in place of the override base URL; the meter
 * sends every request on to the real endpoint, returns the response bytes
 * as they arrive, and reads a copy of each response for the model the
 * endpoint named and the usage it reported (wire.ts). On request it also
 * applies the caps in policy.ts; under a spend limit a request waits
 * while the requests in flight could reach the limit (spend-admission.ts).
 *
 * What it keeps: one record per forwarded or refused request, in memory,
 * holding the path, status, models, token counts and cost. Never a
 * header, never the key, never a prompt or an answer.
 *
 * Limits: it sees only requests the harness sends to the override base
 * URL; the served model is the endpoint's own statement; and the harness
 * process must be able to reach 127.0.0.1.
 */
import { randomBytes } from "node:crypto";
import { estimateCost } from "../complete/prices.js";
import { isRedirect } from "../http-redirect.js";
import { parseJsonKeepingNumbers, stringifyKeepingNumbers } from "../json-numbers.js";
import { basePathSuffix, forwardedSearch } from "../loopback-base-url.js";
import {
  applyGeminiThinkingOff, applyOutputCap, estimatedPromptTokens, INITIAL_BYTES_PER_TOKEN, limitsRun, refusalBody, requestStreamUsage, requestWire,
  requestedModel, stopMessage, type MeterPolicy, type MeterStop, type MeterWire,
} from "./policy.js";
import { decodeRequestBody, isCompaction, MAX_REQUEST_BYTES, meterBasePath, methodRefusal, pathRefusal, postRefusal, refusalResponse, type MeterRefusal } from "./admission.js";
import { boundedText } from "./bounded-text.js";
import { decodedStream, readErrorBody } from "./error-body.js";
import { responseRedactor, standInUrlRefusal, upstreamHeaders, type HeldKey } from "./held-key.js";
import { tapped } from "./tap.js";
import { unroutedRefusal } from "./routes.js";
import type { SecretRedactor } from "../secret-redaction.js";
import type { MeterRecord, MeterSummary } from "./records.js";
import { requestReservation, responsePrice, SpendReservations } from "./spend-admission.js";
import { readResponse, type MeterUsage, type ResponseReading } from "./wire.js";

export { boundedText, decodeRequestBody };
export type { MeterRecord, MeterSummary };

const HOP_HEADERS = new Set(["host", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade",
  "proxy-connection", "proxy-authorization", "te", "trailer", "accept-encoding"]);
const DROPPED_RESPONSE_HEADERS = new Set(["connection", "content-length", "content-encoding", "transfer-encoding", "keep-alive"]);
const MAX_RECORDS = 10_000;

type Json = Record<string, unknown>;

/** The upstream request, with the response body as the endpoint sent it.
 * The runtime would otherwise decode some codings and not others without
 * saying which, and the meter must know what the bytes are. */
const sendUndecoded = (request: Request): Promise<Response> => fetch(request, { decompress: false } as RequestInit);

/** The response's Content-Encoding when it names a coding, else null. */
function responseCoding(response: Response): string | null {
  const stated = (response.headers.get("content-encoding") ?? "").trim();
  return stated.split(",").some((coding) => coding.trim() !== "" && coding.trim().toLowerCase() !== "identity") ? stated : null;
}

/** How long finish() waits for response copies that are still open. */
export const METER_DRAIN_MS = 5_000;

export class ProviderMeter {
  private server: ReturnType<typeof Bun.serve> | null = null;
  private readonly upstream: URL;
  private readonly records: MeterRecord[] = [];
  /** Model requests that were forwarded and are not settled yet: waiting
   * for the upstream's headers, or with a response copy still being read. */
  private readonly open = new Map<MeterRecord, MeterWire>();
  private idle: (() => void) | null = null;
  private finished = false;
  /** Ends the upstream model requests open when finish() returns. A caller's disconnect does not: the body is read to its end (tap.ts, review 29). */
  private readonly ending = new AbortController();
  private spentUsd = 0;
  // Totals over every request, kept apart from the bounded record list.
  private readonly servedModels = new Set<string>();
  private servedModelConflict = false;
  private contextRefusals = 0;
  private modelRequests = 0;
  private pricedRequests = 0;
  private droppedRecords = 0;
  private stop: MeterStop | null = null;
  /** Under a spend limit: what the requests in flight may still cost. */
  private readonly reservations = new SpendReservations();
  private bytesPerToken = INITIAL_BYTES_PER_TOKEN;
  private readonly suffix: string;
  private readonly noted = new Set<string>();
  /** The endpoint's own path: no request is forwarded outside it. */
  private readonly basePath: string;
  /** Removes the held key and the hidden query's credentials from every response (held-key.ts). */
  private readonly redact: SecretRedactor;
  /** A random path prefix given to this run's harness. The listener is on
   * loopback, where any local process that finds the port could otherwise
   * spend the run's budget or change its served-model reading (review of
   * 2026-12-09). The prefix stops a process that does not know the URL,
   * such as one that scans loopback ports. It is not a secret from a
   * process that can read the harness's arguments or environment: Codex
   * receives the URL in argv, which other local users can list. It can send
   * requests through the meter and reads no credential from it: a held
   * key goes only into a credential header of a request that states the
   * run's stand-in, and is removed from every response (held-key.ts). */
  private readonly gate = `/cmx-${randomBytes(16).toString("hex")}`;

  constructor(
    upstreamBaseUrl: string,
    private readonly policy: MeterPolicy = {},
    private readonly send: (request: Request) => Promise<Response> = sendUndecoded,
    private readonly maxRecords = MAX_RECORDS,
    /** The operator's key and the stand-in the harness sends in its place (held-key.ts). */
    private readonly held?: HeldKey
  ) {
    this.upstream = new URL(upstreamBaseUrl);
    // The override's own path, without its query string: the meter URL
    // can be in the harness's argv (Codex's default route), where other
    // local users can read it. The meter keeps the query and adds it to
    // each request it forwards (review 15, loopback-base-url.ts).
    this.suffix = basePathSuffix(upstreamBaseUrl);
    this.basePath = meterBasePath(this.upstream);
    this.redact = responseRedactor(held, this.upstream.search);
  }

  /** Starts the listener; returns the base URL the harness is given:
   * the loopback origin with the override's own path, without its query. */
  start(): string {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      maxRequestBodySize: MAX_REQUEST_BYTES,
      // A long model response must not be cut by the idle timeout.
      idleTimeout: 0,
      fetch: (request) => this.handle(request),
    });
    return `http://127.0.0.1:${this.server.port}${this.gate}${this.suffix}`;
  }

  /** Waits for every forwarded model request to settle, closes the
   * listener, and reports. The wait is bounded: an upstream that never
   * answers or never ends its stream must not keep a finished or
   * timed-out run from returning. A request still open at the deadline,
   * whether its headers never came or its copy is still being read, is a
   * request of unknown spend: it is marked unpriced, which under a spend
   * limit ends the run `budget-unpriced`, and whatever it reads afterwards
   * is ignored. The wait is on the live set, not a snapshot of it, so a
   * request forwarded while finish() waits is counted too. */
  async finish(drainMs = METER_DRAIN_MS): Promise<MeterSummary> {
    if (this.open.size > 0) {
      // The timer is cleared: left armed it would hold the process open.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([new Promise<void>((resolve) => { this.idle = resolve; }), new Promise((resolve) => { timer = setTimeout(resolve, drainMs); })]);
      clearTimeout(timer);
      this.idle = null;
    }
    this.finished = true;
    for (const [record, wire] of this.open) this.unpriced(record, wire);
    this.open.clear();
    this.ending.abort();
    this.reservations.wake();
    await this.server?.stop(true);
    this.server = null;
    return this.summary();
  }

  summary(): MeterSummary {
    return {
      records: this.records.map((record) => ({ ...record })),
      servedModel: this.servedModels.size === 1 && !this.servedModelConflict ? [...this.servedModels][0]! : null,
      servedModels: [...this.servedModels],
      ...(this.servedModelConflict ? { servedModelConflict: true as const } : {}),
      spentUsd: this.spentUsd,
      stop: this.stop,
      contextRefusals: this.contextRefusals,
      modelRequests: this.modelRequests,
      pricedRequests: this.pricedRequests,
      ...(this.droppedRecords > 0 ? { droppedRecords: this.droppedRecords } : {}),
    };
  }

  private record(fields: Partial<MeterRecord> & { path: string }): MeterRecord {
    const record: MeterRecord = { wire: null, status: null, requestedModel: null, servedModel: null, usage: null,
      costUsd: null, refused: null, loweredOutputCap: false, complete: false, ...fields };
    // The list is bounded. A run past the bound keeps its totals (spend,
    // stop, served models, counts) and reports how many records are missing.
    if (this.records.length < this.maxRecords) this.records.push(record);
    else this.droppedRecords += 1;
    if (record.wire !== null) this.modelRequests += 1;
    return record;
  }

  /** A forwarded model request settled: finish() may be waiting for the last one. */
  private close(record: MeterRecord): void {
    this.open.delete(record);
    this.reservations.release(record, record.costUsd);
    if (this.open.size === 0) this.idle?.();
  }

  private refuse(record: MeterRecord, wire: MeterWire, code: string, message: string): Response {
    record.status = 400;
    record.complete = true;
    return new Response(refusalBody(wire, code, message), { status: 400, headers: { "content-type": "application/json" } });
  }

  /** Answers a request the meter does not forward (admission.ts). */
  private notForwarded(record: MeterRecord, refusal: MeterRefusal, method: string): Response {
    record.refused = refusal.code === "codemux_unrecognized_request" ? "unrecognized" : "not-forwarded";
    record.status = refusal.status;
    record.complete = true;
    // Not counted as a model request: nothing was sent on its account.
    if (record.wire !== null) { record.wire = null; this.modelRequests -= 1; }
    // One line per method and path, so an operator sees why a harness failed. The set is bounded.
    const noted = `${method} ${record.path}`;
    if (!this.noted.has(noted) && this.noted.size < 64) {
      this.noted.add(noted);
      (this.policy.note ?? ((line: string) => { process.stderr.write(line); }))(`codemux: provider meter refused ${noted} with HTTP ${refusal.status} (${refusal.code}); it was not sent to the endpoint\n`);
    }
    return refusalResponse(refusal);
  }

  private async handle(request: Request): Promise<Response> {
    const incoming = new URL(request.url);
    if (!incoming.pathname.startsWith(`${this.gate}/`) && incoming.pathname !== this.gate) {
      return new Response("not found\n", { status: 404 });
    }
    const pathname = incoming.pathname.slice(this.gate.length) || "/";
    // Refused before the body is read: a path outside the endpoint, and a method or GET path the meter does not
    // forward (admission.ts). Forwarded unread: all on an observing meter, a control path under a limit (policy.ts).
    const unread = this.policy.forwardUnread === true || this.policy.controlPaths?.test(pathname) === true;
    const early = pathRefusal(pathname, this.basePath) ?? (unread ? null : methodRefusal(request.method, pathname)) ??
      standInUrlRefusal(this.held, `${incoming.pathname}${incoming.search}`);
    if (early !== null) return this.notForwarded(this.record({ path: pathname }), early, request.method);
    // A string join, never a URL resolution: the host is always the endpoint's own.
    let target = `${this.upstream.origin}${pathname}${forwardedSearch(this.upstream.search, incoming.search)}`;
    let bytes: Uint8Array | null = null;
    if (request.method === "POST" || (unread && request.method !== "GET" && request.method !== "HEAD")) bytes = new Uint8Array(await request.arrayBuffer());
    const encoding = request.headers.get("content-encoding");
    let encoded = false;
    if (bytes !== null && encoding !== null && encoding.trim() !== "" && encoding.trim().toLowerCase() !== "identity") {
      // A compressed body is decoded here and forwarded plain, so it is
      // read, capped and charged like any other. One the meter cannot
      // decode is refused: forwarded unread it would pass every cap.
      const decoded = decodeRequestBody(bytes, encoding);
      if (decoded === null) {
        this.record({ path: pathname, status: 415, complete: true });
        return new Response(JSON.stringify({ error: { type: "invalid_request_error", message:
          `codemux provider meter: cannot read a request body with Content-Encoding ${JSON.stringify(encoding)}; ` +
          "the meter reads gzip, deflate, br and zstd, and forwards no request it cannot read" } }),
          { status: 415, headers: { "content-type": "application/json" } });
      }
      bytes = decoded;
      encoded = true;
    }
    let body: Json | null = null;
    if (bytes !== null) {
      try {
        const parsed: unknown = parseJsonKeepingNumbers(Buffer.from(bytes).toString("utf8")); // a rewritten body keeps its numbers as written
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) body = parsed as Json;
      } catch { /* not a JSON request: no model request, refused below */ }
    }
    const shaped = body === null ? null : requestWire(pathname, body);
    const wire = shaped !== null && unread && postRefusal(pathname, shaped) !== null ? null : shaped; // e.g. a Gemini cache creation
    // Several endpoints behind one meter (routes.ts): the request's path and model name the one it goes to.
    const routed = this.policy.route?.(pathname, body);
    if (routed === null) return this.notForwarded(this.record({ path: pathname }), unroutedRefusal(pathname), request.method);
    if (routed !== undefined) target = `${routed}${pathname}${incoming.search}`;
    const compaction = wire !== null && isCompaction(pathname);
    const record = this.record({ path: pathname, wire, ...(compaction ? { uncounted: false } : {}),
      requestedModel: body === null ? null : requestedModel(pathname, body) });
    // The stand-in key becomes the held key in a credential header only; anywhere else the request is refused (held-key.ts).
    const headers = upstreamHeaders(request.headers, bytes, this.held, (lower) => HOP_HEADERS.has(lower) || (encoded && lower === "content-encoding"));
    if (!(headers instanceof Headers)) return this.notForwarded(record, headers, request.method);
    // After a stop nothing is forwarded, whatever its method or shape: a
    // request the meter does not read cannot be priced, and a stopped run
    // has no further use of the endpoint.
    if (this.stop !== null && wire === null) {
      record.refused = this.stop;
      // The meter answered this request itself: the record is final.
      record.status = 400;
      record.complete = true;
      return new Response(JSON.stringify({ error: { message: stopMessage(this.stop, this.policy), type: "invalid_request_error" } }),
        { status: 400, headers: { "content-type": "application/json" } });
    }
    // A POST that is neither a model request on its wire's path nor a
    // token count (embeddings, a file or vendor path) is never forwarded:
    // it could not be capped or priced, and on a held key it would use the
    // operator's key for something other than a model request.
    const unreadable = request.method === "POST" && !unread ? postRefusal(pathname, wire) : null;
    if (unreadable !== null) return this.notForwarded(record, unreadable, request.method);
    if (body !== null && wire !== null) {
      const stopped = (stop: MeterStop): Response => {
        record.refused = stop;
        return this.refuse(record, wire, stop === "context-cap-exceeded" ? "context_length_exceeded" : "codemux_spend_limit", stopMessage(stop, this.policy));
      };
      if (this.stop !== null) return stopped(this.stop);
      const cap = this.policy.maxContextTokens;
      if (cap !== undefined) {
        const estimate = estimatedPromptTokens(bytes!.length, this.bytesPerToken);
        if (estimate > cap) {
          record.refused = "context-cap";
          this.contextRefusals += 1;
          return this.refuse(record, wire, "context_length_exceeded",
            `codemux: the request's prompt is estimated at ${estimate} tokens, above the context cap of ${cap} tokens`);
        }
      }
      let changed = false;
      if (this.policy.maxOutputTokens !== undefined && !compaction) {
        record.loweredOutputCap = applyOutputCap(wire, body, this.policy.maxOutputTokens, this.upstream.hostname);
        changed = record.loweredOutputCap;
      }
      if (this.policy.geminiThinkingOffModels !== undefined) changed = applyGeminiThinkingOff(wire, body, pathname, this.policy.geminiThinkingOffModels) || changed;
      // A stream is asked to report usage where the run needs it: a limit, a cap, or a price the operator stated.
      if (this.policy.budget !== undefined || cap !== undefined || this.policy.priceStated === true) changed = requestStreamUsage(wire, body) || changed;
      if (changed) bytes = new TextEncoder().encode(stringifyKeepingNumbers(body));
      const budget = this.policy.budget;
      if (budget !== undefined) {
        // Requests in flight are not charged yet: this one waits while they could reach the limit (spend-admission.ts).
        const signal = request.signal;
        while (this.stop === null && !this.finished && !signal.aborted && !this.reservations.admits(this.spentUsd, budget.limitUsd)) await this.reservations.changed(signal);
        if (this.stop !== null) return stopped(this.stop);
        if (signal.aborted && !this.finished) return this.refuse(record, wire, "codemux_request_cancelled", "codemux provider meter: the harness closed the request before it was sent");
        // Held from here; nothing below waits before the request is tracked as open.
        if (!this.finished) this.reservations.hold(record, requestReservation(this.policy, wire, body, record.requestedModel, bytes!.length, this.bytesPerToken));
      }
    }
    // The copy is read as text, and a held key is looked for in the bytes:
    // the caller's Accept-Encoding is dropped and the endpoint is asked for
    // an unencoded body.
    headers.set("accept-encoding", "identity");
    if (this.finished) {
      // The run's summary is taken: nothing more is sent on its account.
      record.complete = true;
      return new Response(JSON.stringify({ error: { type: "api_connection_error", message: "codemux provider meter: the run has ended" } }),
        { status: 503, headers: { "content-type": "application/json" } });
    }
    // Tracked from the moment it is forwarded: the provider may bill a
    // request whose response headers the meter has not seen yet.
    if (wire !== null) this.open.set(record, wire);
    let response: Response;
    try {
      response = await this.send(new Request(target, { method: request.method, headers, body: bytes, redirect: "manual", signal: wire === null ? request.signal : this.ending.signal }));
    } catch (error) {
      if (!this.finished) this.unpriced(record, wire);
      this.close(record);
      return new Response(JSON.stringify({ error: { message: this.redact.text(`codemux provider meter: the upstream request failed: ${error instanceof Error ? error.message : String(error)}`), type: "api_connection_error" } }),
        { status: 502, headers: { "content-type": "application/json" } });
    }
    record.status = response.status;
    if (isRedirect(response)) { // a 304 is no redirect and is passed on (http-redirect.ts)
      // A redirect is not passed on: an absolute Location would send the harness past the meter, and a relative one
      // would resolve outside this run's gated path. The override names the endpoint; it must name the final one.
      record.complete = true;
      this.close(record);
      await response.body?.cancel().catch(() => undefined);
      let host = "an unnamed location";
      try { host = new URL(response.headers.get("location") ?? "", target).host; } catch { /* unparseable Location */ }
      return new Response(JSON.stringify({ error: { type: "api_connection_error", message:
        `codemux provider meter: the override endpoint answered ${response.status} with a redirect to ${this.redact.text(host)}; ` +
        "the meter does not follow redirects, so set the provider override base URL to the final endpoint" } }),
        { status: 502, headers: { "content-type": "application/json" } });
    }
    const encodedRefusal = (stated: string, why: string): Response => new Response(JSON.stringify({ error: { type: "api_connection_error", message:
      `codemux provider meter: the endpoint answered with Content-Encoding ${JSON.stringify(stated)} although the request asked for an unencoded body; ${why}` } }),
      { status: 502, headers: { "content-type": "application/json" } });
    const stated = responseCoding(response);
    if (stated !== null && this.redact.active) {
      // Encoded bytes cannot be checked for the held key. The body is
      // decoded as it streams and handled from here on as an unencoded
      // one: read, checked, and returned without its Content-Encoding.
      // Only a coding the meter cannot decode is not returned.
      const plain = response.body === null ? null : decodedStream(response.body, stated);
      if (plain === null && response.body !== null) {
        if (wire !== null && !this.finished) this.unpriced(record, wire); else record.complete = true;
        this.close(record);
        await response.body.cancel().catch(() => undefined);
        return encodedRefusal(stated, "the meter holds a credential of this run (its provider key, or one in the override URL's query) and returns no response it cannot check for that key");
      }
      const kept = new Headers(response.headers);
      kept.delete("content-encoding");
      response = new Response(plain, { status: response.status, statusText: response.statusText, headers: kept });
    }
    const filtered = new Headers();
    // The endpoint was asked for an unencoded body. One that encodes it
    // anyway is not decoded for the caller, except on a held key (above):
    // the bytes go on with their label.
    const coding = responseCoding(response);
    response.headers.forEach((value, name) => {
      const lower = name.toLowerCase();
      if (!DROPPED_RESPONSE_HEADERS.has(lower) || (lower === "content-encoding" && coding !== null)) filtered.append(name, value);
    });
    // The held key is in no header and no body the caller gets back (held-key.ts).
    const responseHeaders = this.redact.headers(filtered);
    if (coding !== null && wire !== null && response.ok) {
      // A model response the meter cannot read: its usage is unknown.
      this.unpriced(record, wire);
      this.close(record);
      if (body !== null) this.policy.observe?.({ path: pathname, wire, request: body, status: response.status, contentType: null, response: Promise.resolve(null) });
      if (!limitsRun(this.policy)) return new Response(response.body, { status: response.status, statusText: response.statusText, headers: responseHeaders });
      // Under a limit or cap the answer is not passed on: the run ends on
      // a clear error, not on a response nothing counted.
      await response.body?.cancel().catch(() => undefined);
      return encodedRefusal(coding, "the meter cannot read it, so a run with a spend limit or a token cap does not use it");
    }
    if (wire === null || !response.ok) {
      if (wire !== null && body !== null) this.policy.observe?.({ path: pathname, wire, request: body, status: response.status, contentType: null, response: Promise.resolve(null) });
      if (wire === null || response.body === null) {
        record.complete = true;
        this.close(record);
        return new Response(this.redact.stream(response.body), { status: response.status, statusText: response.statusText, headers: responseHeaders });
      }
      // An error response may state a charge; its body is read, decoded
      // when it has a coding, and one that cannot be read leaves the spend
      // unknown (error-body.ts).
      const [passed, errorCopy] = tapped(response.body);
      const sent = bytes!.length;
      void readErrorBody(response.headers.get("content-type"), errorCopy, coding)
        .then(({ reading, unreadable, cut }) => { if (!this.finished) this.settleError(record, wire, sent, reading, unreadable, cut === true); })
        .catch(() => { if (!this.finished) this.unpriced(record, wire); })
        .finally(() => { this.close(record); });
      return new Response(this.redact.stream(passed), { status: response.status, statusText: response.statusText, headers: responseHeaders });
    }
    if (response.body === null) {
      // A successful model response without a body reports no usage: its spend is unknown.
      if (!this.finished) this.unpriced(record, wire);
      this.close(record);
      return new Response(null, { status: response.status, statusText: response.statusText, headers: responseHeaders });
    }
    const [forwarded, read] = tapped(response.body);
    let copy = read;
    if (this.policy.observe !== undefined && body !== null) {
      // A second copy for the experiment's reader, bounded like a request body.
      const [metered, observed] = read.tee();
      copy = metered;
      this.policy.observe({ path: pathname, wire, request: body, status: response.status, contentType: response.headers.get("content-type"), response: boundedText(observed) });
    }
    const requestBytes = bytes!.length;
    void readResponse(response.headers.get("content-type"), copy, this.policy.onStreamValue === undefined ? undefined : (value) => this.policy.onStreamValue!(value, body))
      .then(({ reading, complete }) => {
        // Past finish() the summary is taken: a late reading changes nothing.
        if (!this.finished) { if (reading.lengthStop) record.lengthStop = true; this.settle(record, wire, requestBytes, reading.servedModel, reading.billable, complete, reading.servedModelConflict, reading.namedModels); }
      })
      .catch(() => { if (!this.finished) this.unpriced(record, wire); })
      .finally(() => { this.close(record); });
    return new Response(this.redact.stream(forwarded), { status: response.status, statusText: response.statusText, headers: responseHeaders });
  }

  /** A model request whose spend cannot be known ends the spend cap's guarantee. */
  private unpriced(record: MeterRecord, wire: MeterWire | null): void {
    record.complete = false;
    // A compaction call without readable usage is uncounted and does not stop the run; the reading says so (records.ts, uncountedLine).
    if (record.uncounted !== undefined) { record.uncounted = true; return; }
    if (wire !== null && this.policy.budget !== undefined && this.stop === null) this.stop = "budget-unpriced";
  }

  /** An error response whose body was read (error-body.ts). A body the
   * meter could not read leaves the spend unknown. A readable one without
   * a usage statement cost nothing and the record is final. With one, the
   * usage or the charge is counted like a successful response's, whatever
   * the body's error member says; a usage member the meter cannot read
   * leaves the spend unknown. So does an event stream that carried a value and
   * was cut before its end, with or without usage: the final count is not known. */
  private settleError(record: MeterRecord, wire: MeterWire, requestBytes: number, reading: ResponseReading, unreadable: boolean, cut: boolean): void {
    if (unreadable) { this.unpriced(record, wire); return; }
    if (!reading.usageStated) { if (cut && reading.carried) this.unpriced(record, wire); else record.complete = true; return; }
    if (cut) { this.settle(record, wire, requestBytes, reading.servedModel, reading.usage, false, reading.servedModelConflict, reading.namedModels); return; }
    this.settle(record, wire, requestBytes, reading.servedModel, reading.billable, true, reading.servedModelConflict, reading.namedModels);
  }

  private settle(record: MeterRecord, wire: MeterWire, requestBytes: number, servedModel: string | null,
    usage: MeterUsage | null, complete: boolean, modelConflict = false, named: readonly string[] = servedModel === null ? [] : [servedModel]): void {
    record.servedModel = servedModel;
    // A conflict stays in the run's totals: every name is kept, and the summary then names no single model.
    for (const name of named) this.servedModels.add(name);
    this.servedModelConflict ||= modelConflict;
    // A charge without counts is recorded as the charge alone (ResponseReading.billable).
    record.usage = usage?.chargeOnly === true ? null : usage; record.complete = complete;
    try { this.policy.onSettled?.(record); } catch { /* a reader's failure is not the request's */ }
    if (usage !== null) {
      const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
      if (prompt > 0) this.bytesPerToken = requestBytes / prompt;
      const cap = this.policy.maxContextTokens;
      if (cap !== undefined && prompt > cap && this.stop === null) this.stop = "context-cap-exceeded";
    }
    const budget = this.policy.budget;
    // Without a spend limit a response is still priced for the run's cost estimate (estimate.ts).
    if (budget === undefined && this.policy.price === undefined) return;
    if (usage === null || !complete) { this.unpriced(record, wire); return; }
    // Usage with a billing dimension the token prices do not cover is
    // priced only by a charge the endpoint reported itself.
    // A response that named two models was served by an unknown one: it
    // is never priced as the requested model.
    const price = usage.reportedCostUsd !== null || !usage.priceKnown || modelConflict ? null : responsePrice(this.policy, servedModel, record.requestedModel);
    const cost = usage.reportedCostUsd ?? (price === null ? null : estimateCost(usage, price));
    if (cost === null || !Number.isFinite(cost)) {
      if (budget !== undefined && this.stop === null) this.stop = "budget-unpriced";
      return;
    }
    record.costUsd = cost;
    this.pricedRequests += 1;
    this.spentUsd += cost;
    if (budget !== undefined && this.spentUsd >= budget.limitUsd && this.stop === null) this.stop = "budget-limit";
  }
}
