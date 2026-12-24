/** Review 30, `--events-out`: the default sandbox lets the harness write
 * the files, so the flag needs the strict sandbox; an overlong line is
 * redacted across its pieces; an overlong last line leaves its event. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { checkedEventsOutPath, DEFAULT_SANDBOX_REFUSAL, EventsRecorder, NATIVE_SUFFIX, scodeCommandIsStrict } from "../src/events-out.js";
import { refuseEventsInsideGrants } from "../src/launch/events-out.js";
import { MAX_CAPTURE_BYTES } from "../src/process-capture.js";
import type { RunContext } from "../src/run-context.js";
import { buildScodeCommand } from "../src/sandbox.js";
import { REDACTED_SECRET, secretRedactor } from "../src/secret-redaction.js";
import { UsageRefusalError } from "../src/validation.js";
import { createRunFakeBinaryEnv, runCli } from "./helpers/cli.js";

const scratch = join(import.meta.dir, "../scratch/fix");
let dir: string;
beforeEach(() => { mkdirSync(scratch, { recursive: true }); dir = mkdtempSync(join(scratch, "review30-events-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const made = (path: string): string => { mkdirSync(path, { recursive: true }); return path; };
const fixed = () => new Date("2026-12-24T00:00:00.000Z");
const events = (path: string): Record<string, unknown>[] =>
  readFileSync(path, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, unknown>);

describe("--events-out under the default sandbox, which lets the harness write most paths", () => {
  test("a path outside the working directory is refused unless the sandbox is strict", () => {
    const cwd = made(join(dir, "work")), out = made(join(dir, "out")), home = made(join(dir, "home")), temp = made(join(dir, "tmp"));
    const path = join(out, "run.jsonl");
    let thrown: unknown;
    try { checkedEventsOutPath(path, { sandboxed: true, cwd, home, temp }); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(UsageRefusalError);
    expect((thrown as Error).message).toBe(DEFAULT_SANDBOX_REFUSAL);
    expect(() => checkedEventsOutPath(path, { sandboxed: true, strict: false, cwd, home, temp })).toThrow(DEFAULT_SANDBOX_REFUSAL);
    expect(checkedEventsOutPath(path, { sandboxed: true, strict: true, cwd, home, temp })).toEndWith("/out/run.jsonl");
    expect(checkedEventsOutPath(path, { sandboxed: false, cwd, home, temp })).toEndWith("/out/run.jsonl");
  });

  test("the strict sandbox is read from scode's own options of the command", () => {
    expect(scodeCommandIsStrict(["scode", "--trust", "standard", "--strict", "--", "harness"])).toBe(true);
    expect(scodeCommandIsStrict(["scode", "--trust", "untrusted", "--", "harness"])).toBe(true);
    expect(scodeCommandIsStrict(["scode", "--trust", "standard", "--", "harness", "--strict", "--trust", "untrusted"])).toBe(false);
    expect(scodeCommandIsStrict(["scode", "--trust", "trusted", "--", "harness"])).toBe(false);
    const work = made(join(dir, "built"));
    const environment = { HOME: join(dir, "home"), PATH: "" };
    expect(scodeCommandIsStrict(buildScodeCommand(["/bin/echo", "x"], work, "medium", {}, "scode", environment))).toBe(false);
    expect(scodeCommandIsStrict(buildScodeCommand(["/bin/echo", "x"], work, "medium", { strict: true }, "scode", environment))).toBe(true);
    expect(scodeCommandIsStrict(buildScodeCommand(["/bin/echo", "x"], work, "medium", { trust: "untrusted" }, "scode", environment))).toBe(true);
  });

  test("a launch whose scode command is not strict is refused before the spawn, and the two files are removed", () => {
    const out = made(join(dir, "out"));
    const path = join(out, "events.jsonl");
    const context: RunContext = { eventsRecorder: new EventsRecorder(path, "claude") };
    let thrown: unknown;
    try { refuseEventsInsideGrants(context, ["scode", "--trust", "standard", "--ro", "--", "harness"]); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(UsageRefusalError);
    expect((thrown as Error).message).toBe(DEFAULT_SANDBOX_REFUSAL);
    expect(existsSync(path) || existsSync(path + NATIVE_SUFFIX)).toBe(false);
    expect(context.eventsRecorder).toBeUndefined();
  });

  test("the command line refuses it for every harness before scode starts, and accepts the strict sandbox's check", async () => {
    const cwd = made(join(dir, "work")), out = made(join(dir, "out"));
    const fake = createRunFakeBinaryEnv({ scode: 'echo "the fake scode must not launch" >&2; exit 97' });
    try {
      for (const agent of ["claude", "droid", "aider", "kimi"]) {
        const path = join(out, `${agent}.jsonl`);
        const { stderr, exitCode } = await runCli(["run", "-a", agent, "--auto", "medium", "--cwd", cwd, "--events-out", path, "-p", "hello"], fake.env);
        expect(exitCode).toBe(64);
        expect(stderr).toContain(DEFAULT_SANDBOX_REFUSAL);
        expect(stderr).not.toContain("the fake scode must not launch");
        expect(existsSync(path) || existsSync(path + NATIVE_SUFFIX)).toBe(false);
      }
      // With the strict sandbox the path rules apply: inside the working directory is still refused.
      const inside = await runCli(["run", "-a", "droid", "--auto", "medium", "--sandbox-strict", "--cwd", cwd, "--events-out", join(cwd, "e.jsonl"), "-p", "hello"], fake.env);
      expect(inside.exitCode).toBe(64);
      expect(inside.stderr).toContain("is inside the working directory, which the sandboxed harness can write");
    } finally { fake.cleanup(); }
  });
});

describe("a line past the capture bound", () => {
  const SECRET = "sk-review30-overlong-secret-0123456789";

  test("a secret cut between two pieces of the line is redacted in the native file", () => {
    const path = join(dir, "overlong.jsonl");
    const recorder = new EventsRecorder(path, "claude", secretRedactor([SECRET]), fixed);
    const half = 19;
    // The first piece passes the bound and ends inside the secret.
    recorder.tapBytes(Buffer.concat([Buffer.alloc(MAX_CAPTURE_BYTES, 0x61), Buffer.from(SECRET.slice(0, half))]));
    recorder.tapBytes(Buffer.from(`${SECRET.slice(half)}tail\nnext line\n`));
    const report = recorder.finish();
    recorder.close();
    const native = readFileSync(path + NATIVE_SUFFIX);
    expect(native.includes(SECRET)).toBe(false);
    expect(native.includes(SECRET.slice(0, half))).toBe(false);
    expect(native.includes(SECRET.slice(half))).toBe(false);
    expect(native.subarray(MAX_CAPTURE_BYTES).toString("utf8")).toBe(`${REDACTED_SECRET}tail\nnext line\n`);
    expect(report.native_bytes).toBe(native.byteLength);
    expect(events(path).map((event) => [event["type"], event["truncated"] ?? null])).toEqual([["other", true], ["output", null]]);
  });

  test("an overlong last line without a newline leaves its truncated event, and its held bytes", () => {
    const path = join(dir, "overlong-last.jsonl");
    const recorder = new EventsRecorder(path, "claude", secretRedactor([SECRET]), fixed);
    const half = 19;
    recorder.tapBytes(Buffer.concat([Buffer.alloc(MAX_CAPTURE_BYTES, 0x61), Buffer.from(SECRET.slice(0, half))]));
    const report = recorder.finish();
    recorder.close();
    expect(events(path)).toEqual([{ type: "other", timestamp: fixed().toISOString(), harness: "claude", truncated: true, raw: null }]);
    expect(report.counts).toEqual({ other: 1 });
    // The start of a secret that never completed is not a secret: it is written at the end.
    expect(report.native_bytes).toBe(MAX_CAPTURE_BYTES + half);
    expect(readFileSync(path + NATIVE_SUFFIX).subarray(MAX_CAPTURE_BYTES).toString("utf8")).toBe(SECRET.slice(0, half));
  });
});
