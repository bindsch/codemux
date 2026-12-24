/**
 * Removes secrets from text and byte streams that codemux returns to a
 * less trusted reader (review 24). One function serves the provider
 * meter, the completion broker and every other response path, so a
 * spelling one of them misses is missed by none or by all.
 *
 * A secret is matched character by character, and each character in any
 * of these spellings, mixed freely:
 *   - as written (UTF-8);
 *   - as a JSON string escape: `\uXXXX` in either hex case (a surrogate
 *     pair for a character outside the basic plane), or the short escape
 *     the JSON grammar has for that character (`\/`, `\"`, `\\`, `\b`,
 *     `\f`, `\n`, `\r`, `\t`);
 *   - percent-encoded (`%XX` per UTF-8 byte, either hex case), the form
 *     a reflected URL carries;
 *   - for a space, the `+` a form-encoded query writes for it.
 * A reader that parses the JSON, or decodes the URL, therefore never
 * rebuilds the secret from a response that passed through here.
 *
 * Not covered: transformations that are not spellings of the same
 * string, such as base64, a hash, or a second level of escaping. An
 * endpoint that returns the secret transformed that way is outside what
 * a byte filter can decide.
 */

/** What a response shows where a secret was removed. */
export const REDACTED_SECRET = "[codemux: provider key removed]";

/** One position of a spelling: the bytes accepted there. */
type Step = readonly number[];
/** One way to spell one character. */
type Spelling = readonly Step[];

const SHORT_ESCAPES: Readonly<Record<string, string>> = {
  "/": "/", "\"": "\"", "\\": "\\", "\b": "b", "\f": "f", "\n": "n", "\r": "r", "\t": "t",
};

function exact(bytes: Iterable<number>): Spelling {
  return [...bytes].map((byte) => [byte]);
}

function hexDigit(digit: string): Step {
  const lower = digit.toLowerCase().charCodeAt(0);
  const upper = digit.toUpperCase().charCodeAt(0);
  return lower === upper ? [lower] : [lower, upper];
}

/** Every spelling of one character, longest first. */
function spellings(character: string): Spelling[] {
  const utf8 = Buffer.from(character, "utf8");
  const unicode: Step[] = [];
  for (let unit = 0; unit < character.length; unit += 1) {
    unicode.push([0x5c], [0x75], ...character.charCodeAt(unit).toString(16).padStart(4, "0").split("").map(hexDigit));
  }
  const percent: Step[] = [];
  for (const byte of utf8) percent.push([0x25], ...byte.toString(16).padStart(2, "0").split("").map(hexDigit));
  const all: Spelling[] = [unicode, percent];
  const short = SHORT_ESCAPES[character];
  if (short !== undefined) all.push(exact([0x5c, short.charCodeAt(0)]));
  if (character === " ") all.push(exact([0x2b]));
  all.push(exact(utf8));
  return all.sort((left, right) => right.length - left.length);
}

type Match = number | "partial" | "none";

class SecretPattern {
  private readonly characters: Spelling[][];
  /** Bytes that can start the secret. */
  readonly first: ReadonlySet<number>;

  constructor(secret: string) {
    this.characters = [...secret].map(spellings);
    this.first = new Set(this.characters[0]!.flatMap((spelling) => [...spelling[0]!]));
  }

  /** Where a match that starts at `from` ends; "partial" when the data
   * ends inside a possible match; "none" otherwise. */
  match(data: Uint8Array, from: number, character = 0): Match {
    if (character === this.characters.length) return from;
    let partial = false;
    for (const spelling of this.characters[character]!) {
      let at = from;
      let fits = true;
      for (const step of spelling) {
        if (at === data.length) { partial = true; fits = false; break; }
        if (!step.includes(data[at]!)) { fits = false; break; }
        at += 1;
      }
      if (!fits) continue;
      const rest = this.match(data, at, character + 1);
      if (typeof rest === "number") return rest;
      if (rest === "partial") partial = true;
    }
    return partial ? "partial" : "none";
  }
}

/** Removes a fixed set of secrets from what passes through it. */
export interface SecretRedactor {
  /** Whether there is any secret to remove. */
  readonly active: boolean;
  text(value: string): string;
  headers(value: Headers): Headers;
  /** The stream without the secrets. Bytes go on as they arrive; only an
   * end of a chunk that could start a secret waits for the next chunk. */
  stream(body: ReadableStream<Uint8Array> | null): ReadableStream<Uint8Array> | null;
  /** The same reading for a caller that writes pieces itself: `push`
   * returns the cleaned bytes that can go on, and `end` the rest. */
  pieces(): SecretPieces;
}

export interface SecretPieces {
  push(chunk: Uint8Array): Buffer;
  end(): Buffer;
  /** The bytes kept back, as they arrived, and the reader left empty: for
   * a caller that reads them again with other patterns. `end` would decide
   * them as the last bytes and replace a shorter secret whose longer one
   * the next chunk completes (review a34). */
  release(): Buffer;
  /** The count of bytes kept back for the next chunk. */
  readonly pending: number;
}

const MARKER = Buffer.from(REDACTED_SECRET, "utf8");

/** The cleaned bytes of `data` and the count of trailing bytes to keep
 * for the next chunk (zero when `last`). */
function scan(patterns: readonly SecretPattern[], data: Buffer, last: boolean): { out: Buffer[]; held: number } {
  const out: Buffer[] = [];
  let emitted = 0;
  let at = 0;
  while (at < data.length) {
    let end = -1;
    let partial = false;
    for (const pattern of patterns) {
      if (!pattern.first.has(data[at]!)) continue;
      const found = pattern.match(data, at);
      if (typeof found === "number") { if (found > end) end = found; } else if (found === "partial") partial = true;
    }
    // A secret that may still complete here waits for the next chunk, even
    // when a shorter one already matched (review 25): redacting the
    // shorter one now would send the rest of the longer one on unmasked.
    if (partial && !last) {
      if (at > emitted) out.push(data.subarray(emitted, at));
      return { out, held: data.length - at };
    }
    if (end !== -1) {
      if (at > emitted) out.push(data.subarray(emitted, at));
      out.push(MARKER);
      emitted = at = end;
      continue;
    }
    at += 1;
  }
  if (data.length > emitted) out.push(data.subarray(emitted));
  return { out, held: 0 };
}

const whole = (chunk: Uint8Array): Buffer => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
const INACTIVE: SecretRedactor = { active: false, text: (value) => value, headers: (value) => value, stream: (body) => body,
  pieces: () => ({ push: whole, end: () => Buffer.alloc(0), release: () => Buffer.alloc(0), pending: 0 }) };

/** A redactor for the given secrets. Empty strings are ignored. */
export function secretRedactor(secrets: readonly (string | undefined | null)[]): SecretRedactor {
  const kept = [...new Set(secrets.filter((secret): secret is string => typeof secret === "string" && secret !== ""))];
  if (kept.length === 0) return INACTIVE;
  const patterns = kept.map((secret) => new SecretPattern(secret));
  const text = (value: string): string => {
    const { out } = scan(patterns, Buffer.from(value, "utf8"), true);
    return out.length === 1 && out[0] !== MARKER ? value : Buffer.concat(out).toString("utf8");
  };
  const pieces = (): SecretPieces => {
    let held: Buffer = Buffer.alloc(0);
    return {
      push(chunk) {
        const data = held.length === 0 ? whole(chunk) : Buffer.concat([held, chunk]);
        const result = scan(patterns, data, false);
        held = Buffer.from(data.subarray(data.length - result.held));
        return Buffer.concat(result.out);
      },
      end() {
        const rest = Buffer.concat(scan(patterns, held, true).out);
        held = Buffer.alloc(0);
        return rest;
      },
      release() {
        const raw = held;
        held = Buffer.alloc(0);
        return raw;
      },
      get pending() { return held.length; },
    };
  };
  return {
    active: true,
    text,
    headers(value) {
      const clean = new Headers();
      value.forEach((content, name) => { clean.append(name, text(content)); });
      return clean;
    },
    stream(body) {
      if (body === null) return null;
      const reader = pieces();
      return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) { const clean = reader.push(chunk); if (clean.length > 0) controller.enqueue(clean); },
        flush(controller) { const clean = reader.end(); if (clean.length > 0) controller.enqueue(clean); },
      }));
    },
    pieces,
  };
}

const CREDENTIAL_NAME = /key|token|secret|sig|signature|password|passwd|pwd|auth|credential|code|session/i;
/** A query value this long is treated as a credential whatever its name. */
const LONG_VALUE = 16;

/** The values of a URL query that a response must not repeat: every
 * value under a credential-like name, and every long value. A short
 * value under another name (`api-version=2024-10-21`) is kept, because
 * removing it would change ordinary response text.
 *
 * Each value is returned in both readings of its `+`: as the space a
 * form decoder makes of it, and as the plus sign any other reader sees.
 * An endpoint that echoes the request URL as it was sent repeats the
 * second reading, which the first alone does not match (review 27). */
export function queryCredentials(search: string): string[] {
  const found = new Set<string>();
  for (const pair of search.replace(/^\?/, "").split("&")) {
    if (pair === "") continue;
    const cut = pair.indexOf("=");
    const rawName = cut === -1 ? pair : pair.slice(0, cut);
    const rawValue = cut === -1 ? "" : pair.slice(cut + 1);
    if (rawValue === "") continue;
    const readings = [...new Set([formDecoded(rawValue), percentDecoded(rawValue)])];
    if (!CREDENTIAL_NAME.test(formDecoded(rawName)) && !readings.some((value) => value.length >= LONG_VALUE)) continue;
    for (const value of readings) found.add(value);
  }
  return [...found];
}

/** The value a form decoder reads: `+` is a space, as in URLSearchParams. */
function formDecoded(raw: string): string {
  return percentDecoded(raw.replaceAll("+", " "));
}

/** The value with its percent escapes decoded and nothing else changed.
 * An escape that is not valid UTF-8 is replaced, as URLSearchParams does. */
function percentDecoded(raw: string): string {
  const bytes: number[] = [];
  const text = Buffer.from(raw, "utf8");
  for (let at = 0; at < text.length; at += 1) {
    const hex = text[at] === 0x25 ? text.subarray(at + 1, at + 3).toString("latin1") : "";
    if (/^[0-9a-fA-F]{2}$/.test(hex)) { bytes.push(Number.parseInt(hex, 16)); at += 2; } else bytes.push(text[at]!);
  }
  return Buffer.from(bytes).toString("utf8");
}
