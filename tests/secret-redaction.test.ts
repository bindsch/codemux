/** Review 24: key redaction recognized two byte spellings of the key, so
 * a response with `operator-key` passed and a JSON parser rebuilt the
 * key. One shared redactor (src/secret-redaction.ts) now matches every
 * spelling a reader decodes back to the secret. Pure functions; no
 * network. */
import { expect, test } from "bun:test";
import { queryCredentials, REDACTED_SECRET, secretRedactor } from "../src/secret-redaction.js";
import { secretSpellings, yieldsSecret } from "./helpers/secret-spellings.js";

const KEY = "operator-key/0123456789\"q\\z";

async function through(redact: ReturnType<typeof secretRedactor>, chunks: Uint8Array[]): Promise<string> {
  const body = new ReadableStream<Uint8Array>({ start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); } });
  return new Response(redact.stream(body)).text();
}

test("every spelling of the secret is removed from text", () => {
  const redact = secretRedactor([KEY]);
  for (const spelling of secretSpellings(KEY)) {
    const cleaned = redact.text(`{"echo":"before ${spelling.text} after"}`);
    expect([spelling.name, yieldsSecret(cleaned, KEY)]).toEqual([spelling.name, false]);
    expect([spelling.name, cleaned]).toEqual([spelling.name, `{"echo":"before ${REDACTED_SECRET} after"}`]);
  }
});

test("the review's case: a unicode-escaped hyphen no longer rebuilds the key after a JSON parse", () => {
  const redact = secretRedactor(["operator-key"]);
  const cleaned = redact.text('{"reflected":"operator\\u002dkey"}');
  expect((JSON.parse(cleaned) as { reflected: string }).reflected).toBe(REDACTED_SECRET);
});

test("every spelling is removed from a stream at every chunk boundary", async () => {
  const redact = secretRedactor([KEY]);
  for (const spelling of secretSpellings(KEY)) {
    const whole = Buffer.from(`data: {"a":"${spelling.text}"}\n\nrest`, "utf8");
    for (let cut = 1; cut < whole.length; cut += 1) {
      const out = await through(redact, [whole.subarray(0, cut), whole.subarray(cut)]);
      expect([spelling.name, cut, out]).toEqual([spelling.name, cut, `data: {"a":"${REDACTED_SECRET}"}\n\nrest`]);
    }
    // One byte per chunk.
    expect(await through(redact, [...whole].map((byte) => Uint8Array.of(byte)))).toBe(`data: {"a":"${REDACTED_SECRET}"}\n\nrest`);
  }
});

test("text that only starts like the secret passes unchanged, also at the end of a stream", async () => {
  const redact = secretRedactor(["operator-key"]);
  expect(redact.text("operator-ke and operator\\u002dke and %6fperator")).toBe("operator-ke and operator\\u002dke and %6fperator");
  expect(await through(redact, [Buffer.from("tail operator-ke")])).toBe("tail operator-ke");
  expect(await through(redact, [Buffer.from("tail operator\\u00")])).toBe("tail operator\\u00");
});

test("several secrets are removed; headers are cleaned; no secret means no work", () => {
  const redact = secretRedactor(["first-secret", undefined, "", "second-secret"]);
  expect(redact.text("a first-secret b second\\u002dsecret c")).toBe(`a ${REDACTED_SECRET} b ${REDACTED_SECRET} c`);
  const headers = redact.headers(new Headers({ "x-echo": "Bearer first-secret", "x-url": "https://h/?k=second%2Dsecret" }));
  expect(headers.get("x-echo")).toBe(`Bearer ${REDACTED_SECRET}`);
  expect(headers.get("x-url")).toBe(`https://h/?k=${REDACTED_SECRET}`);
  const none = secretRedactor([undefined, ""]);
  expect(none.active).toBe(false);
  expect(none.text("anything")).toBe("anything");
});

test("the credentials of a query: credential-like names and long values, not a short version value", () => {
  expect(queryCredentials("?api-key=secret&api-version=2024-10-21")).toEqual(["secret"]);
  expect(queryCredentials("?sig=abc&token=t&x=0123456789abcdef&empty=")).toEqual(["abc", "t", "0123456789abcdef"]);
  expect(queryCredentials("")).toEqual([]);
});
