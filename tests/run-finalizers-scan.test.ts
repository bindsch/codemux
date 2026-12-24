/** Review 24: a cleanup block that called several finalizers in sequence
 * stopped at the first that threw, and the launcher then released its
 * exit backstop, so later homes, provider files or tool servers were
 * never removed. src/run-finalizers.ts runs every step and marks the
 * owner for a retry. The scan refuses a new sequential block in the
 * run-cleanup code. Pure functions and source reads; no harness. */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AiderAdapter } from "../src/adapters/aider.js";
import { BaseAdapter } from "../src/adapters/base.js";
import { DroidAdapter } from "../src/adapters/droid.js";
import { PiAdapter } from "../src/adapters/pi.js";
import { finalizeAll, finalizeAllAsync, finalizersPending } from "../src/run-finalizers.js";

test("every step runs when one throws; the first failure is thrown afterwards", () => {
  const ran: string[] = [];
  const steps = [() => { ran.push("a"); throw new Error("a failed"); }, () => { ran.push("b"); }, () => { ran.push("c"); }];
  expect(() => finalizeAll(null, steps)).toThrow("a failed");
  expect(ran).toEqual(["a", "b", "c"]);
});

test("several failures are reported together", () => {
  let caught: unknown;
  try { finalizeAll(null, [() => { throw new Error("one"); }, () => undefined, () => { throw new Error("two"); }]); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(AggregateError);
  expect((caught as AggregateError).message).toBe("one; two");
  expect((caught as AggregateError).errors).toHaveLength(2);
});

test("the async form awaits each step and runs the rest after a rejection", async () => {
  const ran: string[] = [];
  await expect(finalizeAllAsync(null, [async () => { ran.push("a"); throw new Error("a failed"); }, () => { ran.push("b"); }, async () => { ran.push("c"); }])).rejects.toThrow("a failed");
  expect(ran).toEqual(["a", "b", "c"]);
});

test("a failed pass marks the owner for a retry; a clean pass clears the mark; the base adapter reports it", () => {
  const context = {};
  let fail = true;
  const steps = [() => { if (fail) throw new Error("busy"); }, () => undefined];
  expect(() => finalizeAll(context, steps)).toThrow("busy");
  expect(finalizersPending(context)).toBe(true);
  // What the launcher asks before it releases its exit backstop (src/launch.ts).
  const pending = BaseAdapter.prototype.cleanupRetryPending as (context?: object) => boolean;
  expect(pending.call({}, context)).toBe(true);
  fail = false;
  finalizeAll(context, steps);
  expect(finalizersPending(context)).toBe(false);
  expect(pending.call({}, context)).toBe(false);
  expect(finalizersPending(undefined)).toBe(false);
});

/** A context field whose finalizer records its call and may throw. */
function part(called: string[], name: string, fails = false): { finalize(): void } {
  return { finalize() { called.push(name); if (fails) throw new Error(`${name} cleanup failed`); } };
}

test("the review's cases: Aider, Droid and Pi run every finalizer when the first one throws, and stay retryable", () => {
  const rows: Array<{ name: string; adapter: BaseAdapter; context: (called: string[]) => Record<string, unknown>; expected: string[] }> = [
    { name: "aider", adapter: new AiderAdapter(), expected: ["history", "home", "files"],
      context: (called) => ({ aiderHistoryFile: part(called, "history", true), aiderHermeticHome: part(called, "home"), aiderRunFiles: part(called, "files") }) },
    { name: "droid", adapter: new DroidAdapter(), expected: ["providerSettings", "home"],
      context: (called) => ({ droidProviderSettings: part(called, "providerSettings", true), droidHermeticHome: part(called, "home") }) },
    { name: "pi", adapter: new PiAdapter(), expected: ["budget", "extension", "agentDir"],
      context: (called) => ({ piBudget: { directory: part(called, "budget", true) }, piMcpExtension: { directory: part(called, "extension") }, piProviderAgentDir: part(called, "agentDir") }) },
  ];
  for (const row of rows) {
    const called: string[] = [];
    const context = row.context(called);
    expect(() => row.adapter.cleanupRunSync(context as never)).toThrow("cleanup failed");
    expect([row.name, called]).toEqual([row.name, row.expected]);
    // The launcher keeps its exit backstop, which runs the cleanup once more.
    expect([row.name, row.adapter.cleanupRetryPending(context as never)]).toEqual([row.name, true]);
  }
});

const FINALIZER = /\.(finalize|close|closeSync|stop|stopSync|dispose|cleanup|cleanupSync)\(/;
/** Run-cleanup code: the adapters, the launcher, and the run objects the adapters close. */
function scanned(): string[] {
  const src = join(import.meta.dir, "..", "src");
  const top = readdirSync(src).filter((name) => /(-experiment-run|-model-run|^experiment-.*-run|^aider-tools|^launch)\.ts$/.test(name)).map((name) => join(src, name));
  return [...readdirSync(join(src, "adapters")).filter((name) => name.endsWith(".ts")).map((name) => join(src, "adapters", name)), ...top];
}

/** The innermost blocks that call two or more finalizers as statements of
 * their own. A call inside a `() => ...` step of finalizeAll is not one. */
function sequentialBlocks(source: string): string[] {
  const withoutSteps = source.replace(/\(\)\s*=>\s*[^,\]\n;]+/g, "");
  const found: string[] = [];
  for (const match of withoutSteps.matchAll(/\{([^{}]*)\}/g)) {
    const statements = match[1]!.split(/[;\n]/).filter((statement) => FINALIZER.test(statement) && !/^\s*(\/\/|\*)/.test(statement));
    if (statements.length >= 2) found.push(statements.map((statement) => statement.trim()).join(" | "));
  }
  return found;
}

test("the scan finds a sequential block and accepts the shared helper", () => {
  expect(sequentialBlocks("finally {\n  a?.finalize();\n  b.finalize();\n}")).toHaveLength(1);
  expect(sequentialBlocks("x(): void { this.loop.stopSync(); this.relay.closeSync(); }")).toHaveLength(1);
  expect(sequentialBlocks("x(): void { finalizeAll(context, [() => a?.finalize(), () => b.finalize()]); }")).toHaveLength(0);
  expect(sequentialBlocks("try { a.close(); } finally { b.finalize(); }")).toHaveLength(0);
});

test("no run-cleanup block calls two finalizers in sequence outside finalizeAll", () => {
  const files = scanned();
  expect(files.length).toBeGreaterThan(20);
  const offenders = files.flatMap((file) => sequentialBlocks(readFileSync(file, "utf8")).map((block) => `${file.split("/src/")[1]}: ${block}`));
  expect(offenders).toEqual([]);
});
