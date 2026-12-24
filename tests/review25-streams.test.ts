/** Review 25: a caller that cancels while the tap waits on the endpoint
 * (src/provider-meter/tap.ts), and a stream chunk that ends inside the
 * longer of two secrets that share a prefix (src/secret-redaction.ts).
 * In-memory streams only. */
import { expect, test } from "bun:test";
import { tapped } from "../src/provider-meter/tap.js";
import { REDACTED_SECRET, secretRedactor } from "../src/secret-redaction.js";

const encoder = new TextEncoder();
const tick = (ms = 20): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test("review 25: a cancel while the endpoint read is pending keeps the copy whole, usage included", async () => {
  let endpoint!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { endpoint = controller; } });
  const [forwarded, copy] = tapped(body);
  const copied = new Response(copy).text();
  const reader = forwarded.getReader();
  endpoint.enqueue(encoder.encode("first;"));
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("first;");
  // This read waits on the endpoint; the caller cancels before a chunk arrives.
  const pending = reader.read();
  await tick();
  await reader.cancel();
  expect((await pending).done).toBe(true);
  endpoint.enqueue(encoder.encode("second;"));
  await tick();
  endpoint.enqueue(encoder.encode('{"usage":{"total_tokens":12}}'));
  endpoint.close();
  // Before the fix the copy ended in ERR_INVALID_STATE after "first;".
  expect(await copied).toBe('first;second;{"usage":{"total_tokens":12}}');
});

test("review 25: an endpoint error after the caller canceled ends the copy with that error, once", async () => {
  let endpoint!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { endpoint = controller; } });
  const [forwarded, copy] = tapped(body);
  const copied = new Response(copy).text().then(() => "complete", (error: unknown) => String(error));
  const reader = forwarded.getReader();
  const pending = reader.read();
  await tick();
  await reader.cancel();
  await pending;
  endpoint.error(new Error("endpoint reset"));
  expect(await copied).toContain("endpoint reset");
});

async function through(redact: ReturnType<typeof secretRedactor>, chunks: Uint8Array[]): Promise<string> {
  const body = new ReadableStream<Uint8Array>({ start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); } });
  return new Response(redact.stream(body)).text();
}

test("review 25: a chunk that ends inside the longer of two secrets sharing a prefix leaks no tail", async () => {
  const short = "sk-operator-0123456789";
  const long = `${short}-extended-TAILTAILTAIL`;
  const redact = secretRedactor([short, long]);
  const whole = Buffer.from(`a ${long} b ${short} c`, "utf8");
  const expected = `a ${REDACTED_SECRET} b ${REDACTED_SECRET} c`;
  expect(redact.text(whole.toString("utf8"))).toBe(expected);
  for (let cut = 1; cut < whole.length; cut += 1) {
    const out = await through(redact, [whole.subarray(0, cut), whole.subarray(cut)]);
    expect([cut, out]).toEqual([cut, expected]);
  }
  expect(await through(redact, [...whole].map((byte) => Uint8Array.of(byte)))).toBe(expected);
  // The shorter secret followed by other text is still redacted, at the end of a stream too.
  expect(await through(redact, [Buffer.from(`x ${short}`), Buffer.from("-ext"), Buffer.from("ra")])).toBe(`x ${REDACTED_SECRET}-extra`);
  expect(await through(redact, [Buffer.from(`x ${short}-ext`)])).toBe(`x ${REDACTED_SECRET}-ext`);
});
