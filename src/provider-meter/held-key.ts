/**
 * The key a provider meter holds for a run (src/project-command-keys.ts).
 * The harness, and every command the project starts, has a stand-in. The
 * meter puts the operator's key in its place on the way to the endpoint.
 *
 * Where the key goes (review 22): only into a credential header
 * (`authorization`, `x-api-key`, `api-key`, `x-goog-api-key`), and only
 * when that header's whole value is the stand-in or `Bearer <stand-in>`.
 * An endpoint treats those values as a secret and does not repeat them.
 * A stand-in anywhere else, in another header, in the path or query, in
 * the body, or inside a longer credential value, is refused with HTTP 400
 * and nothing is sent: an endpoint may quote such a value in its answer
 * (an error that names an unknown `anthropic-beta` value), and a command
 * that sent the stand-in there would read the key back.
 *
 * What comes back: the key is removed from every response header and
 * body the meter returns, in every spelling src/secret-redaction.ts
 * knows (as written, JSON-escaped, percent-encoded), and replaced by a
 * fixed marker. So are the credential values of the override URL's
 * query, which the meter hides from the harness and adds upstream. The
 * body is scanned as it streams, in bounded memory. The meter asks the endpoint for an
 * unencoded body; one that arrives with a Content-Encoding anyway is
 * decoded first and returned unencoded, and only a coding the meter
 * cannot decode is not returned (proxy.ts).
 */
import type { MeterRefusal } from "./admission.js";
import { queryCredentials, REDACTED_SECRET, secretRedactor, type SecretRedactor } from "../secret-redaction.js";

export interface HeldKey { standIn: string; key: string }

const CREDENTIAL_HEADERS: ReadonlySet<string> = new Set(["authorization", "x-api-key", "api-key", "x-goog-api-key"]);
/** What a response shows where the endpoint repeated the held key. */
export const REDACTED_KEY = REDACTED_SECRET;

function misplaced(where: string): MeterRefusal {
  return { status: 400, code: "codemux_stand_in_key_misplaced", message:
    `codemux provider meter: the run's stand-in provider key is in ${where}; the meter replaces it with the provider key only as the whole value ` +
    "of an authorization, x-api-key, api-key or x-goog-api-key header (alone or after \"Bearer \"), and forwards no request that carries it anywhere else" };
}

/** Whether text holds the stand-in, as spelled or percent-encoded. */
function carries(text: string, standIn: string): boolean {
  if (text.includes(standIn)) return true;
  try { return decodeURIComponent(text).includes(standIn); } catch { return false; }
}

/** The request's path and query do not carry the stand-in, else the refusal. */
export function standInUrlRefusal(held: HeldKey | undefined, pathAndQuery: string): MeterRefusal | null {
  return held !== undefined && carries(pathAndQuery, held.standIn) ? misplaced("the request's path or query") : null;
}

/** The headers of the upstream request: the caller's without the ones in
 * `dropped`, with the stand-in replaced by the held key where the file
 * comment allows it. A refusal when a header or the decoded request body
 * carries the stand-in anywhere else; nothing is forwarded then. */
export function upstreamHeaders(incoming: Headers, body: Uint8Array | null, held: HeldKey | undefined, dropped: (lower: string) => boolean): Headers | MeterRefusal {
  const headers = new Headers();
  let refusal: MeterRefusal | null = held !== undefined && body !== null &&
    Buffer.from(body.buffer, body.byteOffset, body.byteLength).includes(held.standIn) ? misplaced("the request body") : null;
  incoming.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (held === undefined || !value.includes(held.standIn)) {
      if (!dropped(lower)) headers.append(name, value);
      return;
    }
    const bearer = /^Bearer /i.test(value) ? value.slice(0, 7) : "";
    if (!CREDENTIAL_HEADERS.has(lower) || value.slice(bearer.length) !== held.standIn) {
      refusal ??= misplaced(CREDENTIAL_HEADERS.has(lower) ? `the ${lower} header beside other text` : `the ${lower} header`);
      return;
    }
    headers.append(name, `${bearer}${held.key}`);
  });
  return refusal ?? headers;
}

/** The redactor for everything one meter returns: the held key and the
 * credential values of the endpoint URL's hidden query. */
export function responseRedactor(held: HeldKey | undefined, upstreamSearch: string): SecretRedactor {
  return secretRedactor([held?.key, ...queryCredentials(upstreamSearch)]);
}
