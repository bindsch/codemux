/**
 * JSON parsing and encoding that keeps every number as the sender wrote it.
 *
 * codemux reads a harness's request body, changes a field or two (an
 * output cap, a stream option, the tool list) and sends the body on.
 * `JSON.parse` followed by `JSON.stringify` changes a number JavaScript
 * cannot hold: an integer above 2^53 (a `seed`, a schema's `maximum`)
 * reached the endpoint as a different integer, and a literal past the
 * double range as `null`.
 *
 * `parseJsonKeepingNumbers` returns what `JSON.parse` returns: numbers stay
 * numbers, so every reader of the body works as before. For each number
 * literal that would not come back as written, it remembers the literal
 * beside the object and key that hold it. `stringifyKeepingNumbers` writes
 * that literal back when the key still holds the same number. A field the
 * caller replaced is written as the new value.
 *
 * Most bodies hold no such literal. They take the plain `JSON.parse` path
 * after one regular-expression test.
 */
import { randomBytes } from "node:crypto";

/** Marks a kept literal while it travels through JSON.parse and JSON.stringify as a string.
 * Each call makes its own mark from random bytes, after the text it reads
 * exists, so no string of that text can spell the mark, written plainly or
 * with JSON escapes. A fixed mark let a string that spelled it with an
 * escape come back as a number (review a32). The private-use character
 * keeps the mark out of ordinary text as before. */
function freshMark(): string {
  return `\uE000codemux-number:${randomBytes(8).toString("hex")}:`;
}
/** A literal that can come back changed has 16 digits in a row or an exponent. */
const SUSPECT = /[0-9]{16}|[0-9][eE][+-]?[0-9]/;
const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;

const kept = new WeakMap<object, Map<string, string>>();

/** The text with each number literal that would not come back as written
 * replaced by a marked string, or null when it holds none. Text that is
 * not JSON is returned as scanned; JSON.parse then reports it. */
function markNumbers(text: string, MARK: string): string | null {
  let out = "", from = 0, found = false;
  for (let at = 0; at < text.length; at++) {
    const char = text.charCodeAt(at);
    if (char === 0x22) { // a string: skipped to its closing quote
      for (at++; at < text.length && text.charCodeAt(at) !== 0x22; at++) if (text.charCodeAt(at) === 0x5c) at++;
      continue;
    }
    if (char !== 0x2d && (char < 0x30 || char > 0x39)) continue;
    NUMBER.lastIndex = at;
    const literal = NUMBER.exec(text)?.[0];
    if (literal === undefined) continue;
    if (JSON.stringify(Number(literal)) !== literal && SUSPECT.test(literal)) {
      out += `${text.slice(from, at)}"${MARK}${literal}"`;
      from = at + literal.length;
      found = true;
    }
    at += literal.length - 1;
  }
  return found ? out + text.slice(from) : null;
}

/** `JSON.parse`, remembering the number literals it cannot hold exactly. */
export function parseJsonKeepingNumbers(text: string): unknown {
  const MARK = freshMark();
  const marked = SUSPECT.test(text) ? markNumbers(text, MARK) : null;
  if (marked === null) return JSON.parse(text);
  return JSON.parse(marked, function (this: object, key: string, value: unknown): unknown {
    if (typeof value !== "string" || !value.startsWith(MARK)) return value;
    const literal = value.slice(MARK.length);
    let literals = kept.get(this);
    if (literals === undefined) kept.set(this, literals = new Map());
    literals.set(key, literal);
    return Number(literal);
  });
}

/** `JSON.stringify`, writing each remembered literal back where its key still holds the number it was parsed as. */
export function stringifyKeepingNumbers(value: unknown): string {
  let any = false;
  const MARK = freshMark();
  const text = JSON.stringify(value, function (this: object, key: string, field: unknown): unknown {
    const literal = typeof field === "number" ? kept.get(this)?.get(key) : undefined;
    if (literal === undefined || !Object.is(Number(literal), field)) return field;
    any = true;
    return `${MARK}${literal}`;
  });
  return any ? text.replace(new RegExp(`"${MARK}(-?[0-9.eE+-]+)"`, "g"), "$1") : text;
}
