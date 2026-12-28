/**
 * The stderr and session-output guards of src/run-secrets.ts, in process:
 * guardWrites over a stand-in stream and guardConsole over a stand-in
 * console. tests/run-secrets.test.ts and tests/review33-split-writes.test.ts
 * run the same guards on the real streams of a child process, whose
 * coverage is not merged.
 */
import { afterEach, expect, test } from "bun:test";
import {
  flushGuardedWrites, guardConsole, guardWrites, GUARDED_WRITE_HOLD_MS, registerRunSecret, registerUrlSecrets,
  registeredRunSecrets, resetRunSecretsForTests, withoutRunSecrets,
} from "../src/run-secrets.js";
import { REDACTED_SECRET } from "../src/secret-redaction.js";

const SECRET = "guard-secret-0123456789";

afterEach(() => { flushGuardedWrites(); resetRunSecretsForTests(); });

/** A stream that records the arguments of every write that reaches it. */
function recorder(): { stream: Pick<NodeJS.WriteStream, "write">; writes: unknown[][]; text(): string } {
  const writes: unknown[][] = [];
  const stream = { write: (...args: unknown[]): boolean => { writes.push(args); return true; } } as Pick<NodeJS.WriteStream, "write">;
  const text = () => writes.map(([chunk]) => typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8")).join("");
  return { stream, writes, text };
}

test("with no secret registered a guarded stream writes every chunk as it was given", () => {
  const { stream, writes } = recorder();
  guardWrites(stream);
  const done = () => {};
  const bytes = Buffer.from("bytes\n");
  expect(stream.write("plain line\n", "utf8", done)).toBe(true);
  stream.write(bytes);
  expect(writes).toEqual([["plain line\n", "utf8", done], [bytes]]);
});

test("a registered secret is removed from a string write and from a byte write, each keeping its type", () => {
  const { stream, writes } = recorder();
  guardWrites(stream);
  registerRunSecret(SECRET);
  stream.write(`written ${SECRET}\n`);
  stream.write(Buffer.from(`bytes ${SECRET}\n`));
  expect(writes[0]).toEqual([`written ${REDACTED_SECRET}\n`]);
  expect(writes[1]![0]).toBeInstanceOf(Uint8Array);
  expect(Buffer.from(writes[1]![0] as Uint8Array).toString("utf8")).toBe(`bytes ${REDACTED_SECRET}\n`);
});

test("a secret split across two writes is removed: the start is kept back until the next write", () => {
  const { stream, writes, text } = recorder();
  guardWrites(stream);
  registerRunSecret(SECRET);
  stream.write("first guard-sec");
  // Only the part before the possible secret is written.
  expect(writes).toEqual([["first "]]);
  stream.write("ret-0123456789 after\n");
  expect(text()).toBe(`first ${REDACTED_SECRET} after\n`);
});

test("a write that is kept back whole writes nothing, and its callback still runs with the next bytes", () => {
  const { stream, writes } = recorder();
  guardWrites(stream);
  registerRunSecret(SECRET);
  // The whole chunk could start the secret: nothing reaches the stream.
  expect(stream.write("guard-sec")).toBe(true);
  expect(writes).toEqual([]);
  const done = () => {};
  stream.write("X", done);
  expect(writes).toEqual([["guard-secX", done]]);
  // A callback is passed on even when the write itself is kept back.
  stream.write("guard-", done);
  expect(writes[1]).toEqual(["", done]);
});

test("a string in another encoding is decoded first and written as bytes", () => {
  const { stream, writes } = recorder();
  guardWrites(stream);
  registerRunSecret(SECRET);
  stream.write(Buffer.from(`hex ${SECRET}`).toString("hex"), "hex");
  expect(writes).toHaveLength(1);
  expect(writes[0]![0]).toBeInstanceOf(Uint8Array);
  expect(Buffer.from(writes[0]![0] as Uint8Array).toString("utf8")).toBe(`hex ${REDACTED_SECRET}`);
});

test("a chunk that is neither a string nor bytes is passed to the stream untouched", () => {
  const { stream, writes } = recorder();
  guardWrites(stream);
  registerRunSecret(SECRET);
  const odd = { not: "a chunk" };
  (stream.write as (chunk: unknown) => boolean)(odd);
  expect(writes).toEqual([[odd]]);
});

test("what a stream keeps back is written after the hold time when no write follows", async () => {
  const { stream, writes } = recorder();
  guardWrites(stream);
  registerRunSecret(SECRET);
  stream.write("continue? guard-sec");
  expect(writes).toEqual([["continue? "]]);
  await Bun.sleep(GUARDED_WRITE_HOLD_MS * 3);
  expect(writes.map(([chunk]) => String(chunk)).join("")).toBe("continue? guard-sec");
});

test("flushGuardedWrites writes what every guarded stream keeps back, at once and only once", async () => {
  const first = recorder(), second = recorder();
  guardWrites(first.stream);
  guardWrites(second.stream);
  registerRunSecret(SECRET);
  first.stream.write("a guard-secret-01");
  second.stream.write(Buffer.from("b guard-s"));
  flushGuardedWrites();
  expect(first.text()).toBe("a guard-secret-01");
  expect(second.text()).toBe("b guard-s");
  // The hold timer was disarmed: nothing is written a second time.
  await Bun.sleep(GUARDED_WRITE_HOLD_MS * 2);
  flushGuardedWrites();
  expect(first.text()).toBe("a guard-secret-01");
  expect(second.text()).toBe("b guard-s");
});

test("a guarded console removes a secret from strings and from an error's stack, and passes other values as they are", () => {
  const calls: { method: string; values: unknown[] }[] = [];
  const target = {
    error: (...values: unknown[]) => { calls.push({ method: "error", values }); },
    warn: (...values: unknown[]) => { calls.push({ method: "warn", values }); },
  };
  guardConsole(target);
  const quiet = new Error("nothing secret");
  const count = { n: 1 };
  // Before the registration the value is not known, and is printed.
  target.error(`before ${SECRET}`);
  registerRunSecret(SECRET);
  const loud = new Error(`the harness said ${SECRET}`);
  target.error(`codemux: ${SECRET}`, count, quiet);
  target.warn(loud);
  expect(calls[0]).toEqual({ method: "error", values: [`before ${SECRET}`] });
  expect(calls[1]!.method).toBe("error");
  expect(calls[1]!.values[0]).toBe(`codemux: ${REDACTED_SECRET}`);
  expect(calls[1]!.values[1]).toBe(count);
  expect(calls[1]!.values[2]).toBe(quiet);
  expect(calls[2]!.method).toBe("warn");
  // The error is printed as its stack text, without the secret.
  expect(typeof calls[2]!.values[0]).toBe("string");
  expect(calls[2]!.values[0]).toContain(`the harness said ${REDACTED_SECRET}`);
  expect(calls[2]!.values[0]).not.toContain(SECRET);
});

test("an error without a stack is judged by its message", () => {
  const seen: unknown[] = [];
  const target = { error: (...values: unknown[]) => { seen.push(...values); }, warn: () => {} };
  guardConsole(target);
  registerRunSecret(SECRET);
  const bare = new Error(`refused ${SECRET}`);
  bare.stack = undefined;
  target.error(bare);
  expect(seen).toEqual([`refused ${REDACTED_SECRET}`]);
});

test("one line of codemux's own output loses its registered secrets", () => {
  expect(withoutRunSecrets(`key ${SECRET}`)).toBe(`key ${SECRET}`);
  registerRunSecret(SECRET);
  expect(withoutRunSecrets(`key ${SECRET} and ${SECRET}`)).toBe(`key ${REDACTED_SECRET} and ${REDACTED_SECRET}`);
});

test("the credentials of a URL's query are registered, and text that is no URL registers nothing", () => {
  registerUrlSecrets(undefined);
  registerUrlSecrets("not a url");
  expect(registeredRunSecrets()).toEqual([]);
  registerUrlSecrets("https://llm.example/v1?api_key=query-key-0123456789&page=2");
  expect(registeredRunSecrets()).toEqual(["query-key-0123456789"]);
});
