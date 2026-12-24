/**
 * What the provider meter forwards, and how it reads a request body.
 *
 * The meter stands in for one endpoint: the override's base URL, or the
 * harness's own login endpoint. It can hold the operator's key
 * (src/project-command-keys.ts), and then every request it forwards
 * carries that key. So it forwards only what a model client needs, and
 * refuses the rest before anything reaches the endpoint (review 20):
 *
 * - the path stays under the base URL's own path. A request for
 *   `<meter>/admin/keys` with a base of `https://gw.example/openai/v1`
 *   is refused; it never becomes `https://gw.example/admin/keys`;
 * - a POST the meter reads as a model request, on that wire's own path:
 *   `/chat/completions` and `/completions` (chat), `/responses`,
 *   `/messages` (Anthropic), `:generateContent` and
 *   `:streamGenerateContent` (Gemini);
 * - Codex's compaction call, POST `/responses/compact`: a model request
 *   on the Responses wire. Its body is not changed, and a response whose
 *   usage the meter cannot read is recorded as uncounted
 *   (`isCompaction`); it does not end a spend limit's guarantee;
 * - a POST that only counts tokens: `/messages/count_tokens` (Claude
 *   Code) and `:countTokens` (Gemini CLI, Antigravity);
 * - a GET of the model listing, a path that ends in `/models` (Goose
 *   lists it before its first request, src/goose-experiment-run.ts; the
 *   live Anthropic fixture serves it to Claude Code; Codex fetches its
 *   catalog there), and of one model, `/models/<id>`.
 *
 * Every other method and path is refused with a 4xx that names the
 * request: a file, batch, key or account endpoint, an embedding (no
 * harness fixture calls one in a model loop), a PUT, PATCH or DELETE.
 * The meter writes one stderr line per refused method and path
 * (proxy.ts), so an operator can see why a harness failed.
 */
import { brotliDecompressSync, gunzipSync, inflateSync, zstdDecompressSync } from "node:zlib";
import { countsOnly, type MeterWire } from "./policy.js";

export const MAX_REQUEST_BYTES = 64 * 1024 * 1024;

/** The request body encodings the meter can read. A compressed body it
 * could not read would pass every cap unseen, so any other encoding is
 * refused. */
const DECODERS: Readonly<Record<string, (bytes: Uint8Array) => Uint8Array>> = {
  gzip: (bytes) => gunzipSync(bytes, { maxOutputLength: MAX_REQUEST_BYTES }),
  "x-gzip": (bytes) => gunzipSync(bytes, { maxOutputLength: MAX_REQUEST_BYTES }),
  deflate: (bytes) => inflateSync(bytes, { maxOutputLength: MAX_REQUEST_BYTES }),
  br: (bytes) => brotliDecompressSync(bytes, { maxOutputLength: MAX_REQUEST_BYTES }),
  zstd: (bytes) => zstdDecompressSync(bytes, { maxOutputLength: MAX_REQUEST_BYTES }),
};

/** Decodes a request body by its Content-Encoding, outermost coding
 * last in the header and so first to undo. Null when a coding is not
 * supported or the bytes do not decode. */
export function decodeRequestBody(bytes: Uint8Array, encoding: string | null): Uint8Array | null {
  const codings = (encoding ?? "").split(",").map((coding) => coding.trim().toLowerCase()).filter((coding) => coding !== "" && coding !== "identity");
  let decoded = bytes;
  try {
    for (const coding of codings.reverse()) {
      const decode = DECODERS[coding];
      if (decode === undefined) return null;
      decoded = decode(decoded);
    }
  } catch { return null; }
  return decoded;
}

/** A request the meter answers itself and never forwards. */
export interface MeterRefusal {
  status: 400 | 403 | 405;
  /** The last one: a stand-in key outside a credential header (held-key.ts). */
  code: "codemux_path_outside_endpoint" | "codemux_unrecognized_request" | "codemux_request_not_forwarded" | "codemux_stand_in_key_misplaced";
  message: string;
}

/** The base URL's path as the URL parser normalizes it, without a trailing slash. */
export function meterBasePath(upstream: URL): string {
  return upstream.pathname.replace(/\/+$/, "");
}

/** Refuses a path that is not under the base URL's path. `pathname` comes
 * from the URL parser, which has already resolved `..` and `%2e%2e`
 * segments, so `<base>/../x` arrives as a path outside the base. What the
 * parser leaves alone is refused here: an encoded slash or backslash (an
 * endpoint that decodes it would resolve `..%2f` itself), an encoded dot
 * segment, a segment that does not decode, and a path that starts with
 * two slashes (the `//host` form). */
export function pathRefusal(pathname: string, basePath: string): MeterRefusal | null {
  const refuse = (why: string): MeterRefusal => ({ status: 403, code: "codemux_path_outside_endpoint",
    message: `codemux provider meter: ${why}; the meter forwards only paths under the endpoint's base path ${basePath === "" ? "/" : basePath}` });
  if (pathname.startsWith("//")) return refuse("the request path starts with two slashes");
  for (const segment of pathname.split("/")) {
    let decoded: string;
    try { decoded = decodeURIComponent(segment); } catch { return refuse("the request path has a segment that does not decode"); }
    if (decoded === "." || decoded === ".." || /[/\\\0]/.test(decoded)) return refuse("the request path has an encoded slash or dot segment");
  }
  if (pathname !== basePath && !pathname.startsWith(`${basePath}/`)) return refuse("the request path is outside the endpoint");
  return null;
}

/** The path each wire's model requests are sent to. */
const WIRE_PATHS: Readonly<Record<MeterWire, RegExp>> = {
  "openai-chat": /\/completions\/?$/,
  "openai-responses": /\/responses(?:\/compact)?\/?$/,
  anthropic: /\/messages\/?$/,
  gemini: /:(?:generateContent|streamGenerateContent)$/,
  ollama: /\/api\/(?:chat|generate)\/?$/,
  cohere: /\/v[12]\/chat\/?$/,
};
/** Whether a path is a model request of one of the wires the meter reads. */
export function isModelRequestPath(pathname: string): boolean {
  return Object.values(WIRE_PATHS).some((pattern) => pattern.test(pathname));
}
/** The model listing, or one model of it (an id may hold one slash). */
const MODEL_LISTING = /\/models(?:\/[^/]+){0,2}\/?$/;

/** Codex's compaction call (above). */
export function isCompaction(pathname: string): boolean {
  return /\/responses\/compact\/?$/.test(pathname);
}

/** Whether a request's method and path could be forwarded at all,
 * before its body is read. */
export function methodRefusal(method: string, pathname: string): MeterRefusal | null {
  if (method === "POST" || (method === "GET" && MODEL_LISTING.test(pathname))) return null;
  if (method === "GET") {
    return { status: 403, code: "codemux_request_not_forwarded", message:
      `codemux provider meter: GET ${pathname} is not forwarded; the only GETs the meter forwards are the model listing and one model of it (/models, /models/<id>)` };
  }
  return { status: 405, code: "codemux_request_not_forwarded", message:
    `codemux provider meter: ${method} ${pathname} is not forwarded; the meter forwards model requests (POST), token counts (POST) and the model listing (GET)` };
}

/** Whether a POST is one the meter forwards: a model request it read, on
 * its wire's own path, or a token count. */
export function postRefusal(pathname: string, wire: MeterWire | null): MeterRefusal | null {
  if (wire === null ? countsOnly(pathname) : WIRE_PATHS[wire].test(pathname)) return null;
  return { status: 400, code: "codemux_unrecognized_request", message:
    `codemux provider meter: POST ${pathname} is not a model request the meter can read, so it cannot be capped or priced, ` +
    "and it is not forwarded; the meter forwards chat completions, completions, Responses and their compaction, Anthropic Messages and Gemini generation requests, and token counts" };
}

export function refusalResponse(refusal: MeterRefusal): Response {
  return new Response(JSON.stringify({ error: { type: "invalid_request_error", param: null, code: refusal.code, message: refusal.message } }),
    { status: refusal.status, headers: { "content-type": "application/json", ...(refusal.status === 405 ? { allow: "GET, POST" } : {}) } });
}
