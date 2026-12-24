/** The `--events-out` recorder (src/events-out.ts) on its own: what it
 * writes for a stream cut anywhere, what stays on disk when nothing ends
 * the run, what it removes, and which paths it refuses. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closeSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EVENT_TYPES } from "../src/events-out-classify.js";
import { checkedEventsOutPath, EventsRecorder, NATIVE_SUFFIX, runSecrets } from "../src/events-out.js";
import { getAdapter } from "../src/adapters/index.js";
import { abandonEvents, eventsSink } from "../src/launch/events-out.js";
import type { ByteTap } from "../src/process-capture.js";
import type { StdoutSink } from "../src/process-runner.js";
import type { RunContext } from "../src/run-context.js";
import { REDACTED_SECRET, secretRedactor } from "../src/secret-redaction.js";
import { UsageRefusalError } from "../src/validation.js";

const scratch = join(import.meta.dir, "../scratch/fix");
let dir: string;
beforeEach(() => { mkdirSync(scratch, { recursive: true }); dir = mkdtempSync(join(scratch, "events-out-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const fixed = () => new Date("2026-12-24T00:00:00.000Z");
const events = (path: string): Record<string, unknown>[] =>
  readFileSync(path, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, unknown>);
const CLAUDE = readFileSync(join(import.meta.dir, "fixtures/claude-2.1.337-held-results.ndjson"));

describe("the two files", () => {
  test("the native file is the stream byte for byte, however the chunks are cut", () => {
    for (const size of [1, 7, 4096, CLAUDE.byteLength]) {
      const path = join(dir, `cut-${size}.jsonl`);
      const recorder = new EventsRecorder(path, "claude", undefined, fixed);
      for (let at = 0; at < CLAUDE.byteLength; at += size) recorder.tapBytes(CLAUDE.subarray(at, at + size));
      const report = recorder.finish();
      recorder.close();
      expect(readFileSync(path + NATIVE_SUFFIX).equals(CLAUDE), `chunks of ${size}`).toBe(true);
      expect(report.native_bytes).toBe(CLAUDE.byteLength);
      expect(events(path).map((event) => event["type"])).toEqual(events(join(dir, "cut-1.jsonl")).map((event) => event["type"]));
    }
  });

  test("a multi-byte character cut between two chunks arrives whole", () => {
    const line = Buffer.from(`${JSON.stringify({ type: "assistant", session_id: "s", message: { role: "assistant", content: [{ type: "text", text: "naïve — 日本" }] } })}\n`);
    const cut = line.indexOf(Buffer.from("日")) + 1;
    const path = join(dir, "utf8.jsonl");
    const recorder = new EventsRecorder(path, "claude", secretRedactor(["a-secret-that-is-absent"]), fixed);
    recorder.tapBytes(line.subarray(0, cut));
    recorder.tapBytes(line.subarray(cut));
    recorder.finish();
    recorder.close();
    expect(readFileSync(path + NATIVE_SUFFIX).equals(line)).toBe(true);
    expect(events(path)[0]).toMatchObject({ type: "message", text: "naïve — 日本" });
  });

  test("every normalized line has the schema's fields, and both files are mode 0600", () => {
    const path = join(dir, "schema.jsonl");
    const recorder = new EventsRecorder(path, "claude", undefined, fixed);
    recorder.tapBytes(CLAUDE);
    const report = recorder.finish();
    recorder.close();
    const written = events(path);
    expect(written.length).toBeGreaterThan(5);
    for (const event of written) {
      expect(EVENT_TYPES as readonly string[]).toContain(event["type"] as string);
      expect(event["timestamp"]).toBe("2026-12-24T00:00:00.000Z");
      expect(event["harness"]).toBe("claude");
      expect("raw" in event).toBe(true);
      expect(Object.keys(event).slice(0, 3)).toEqual(["type", "timestamp", "harness"]);
    }
    const counted: Record<string, number> = {};
    for (const event of written) counted[event["type"] as string] = (counted[event["type"] as string] ?? 0) + 1;
    expect(report.counts).toEqual(counted);
    expect(report).toMatchObject({ path, native_path: path + NATIVE_SUFFIX, contents: "full" });
    for (const file of [path, path + NATIVE_SUFFIX]) expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("a run that is killed leaves every finished line on disk, and no part of the unfinished one", () => {
    const path = join(dir, "killed.jsonl");
    const recorder = new EventsRecorder(path, "claude", undefined, fixed);
    const text = CLAUDE.toString("utf8");
    const third = text.split("\n").slice(0, 3).join("\n") + "\n";
    recorder.tapBytes(Buffer.from(third + text.split("\n")[3]!.slice(0, 40)));
    // Nothing finished or closed the recorder: this is what a SIGKILL of codemux leaves.
    expect(readFileSync(path + NATIVE_SUFFIX, "utf8")).toBe(third);
    const partial = events(path);
    expect(partial.length).toBeGreaterThanOrEqual(3);
    expect(partial.every((event) => typeof event["type"] === "string")).toBe(true);
    // A run that ends without the newline (the harness was killed) still gets its last bytes.
    const report = recorder.finish();
    recorder.close();
    expect(readFileSync(path + NATIVE_SUFFIX, "utf8")).toBe(third + text.split("\n")[3]!.slice(0, 40));
    expect(events(path).at(-1)).toMatchObject({ type: "output" });
    expect(report.counts.output).toBe(1);
  });

  test("a non-JSON stream is output events, and the answer codemux read is one message at the end", () => {
    const path = join(dir, "aider.jsonl");
    const recorder = new EventsRecorder(path, "aider", undefined, fixed);
    recorder.tapBytes(Buffer.from("Aider v0.86.2\n\nTokens: 2 sent\n"));
    const report = recorder.finish({ reply: "the answer", stdout: "" });
    recorder.close();
    expect(events(path).map((event) => event["type"])).toEqual(["output", "output", "message"]);
    expect(events(path).at(-1)).toMatchObject({ type: "message", role: "assistant", text: "the answer", source: "codemux", raw: null });
    expect(report.contents).toBe("final-only");
  });

  test("a harness declared full whose stream held no event line reports final-only", () => {
    const path = join(dir, "legacy.jsonl");
    const recorder = new EventsRecorder(path, "qwen", undefined, fixed);
    recorder.tapBytes(Buffer.from("plain answer\n"));
    expect(recorder.finish({ reply: "plain answer", stdout: "" }).contents).toBe("final-only");
    recorder.close();
  });

  test("a write that fails stops the files and is reported, without an exception", () => {
    const path = join(dir, "full-disk.jsonl");
    const recorder = new EventsRecorder(path, "claude", undefined, fixed);
    closeSync((recorder as unknown as { nativeFd: number }).nativeFd);
    recorder.tapBytes(CLAUDE);
    const report = recorder.finish();
    expect(report.write_error).toBeString();
    recorder.close();
  });
});

describe("redaction", () => {
  const SECRET = "sk-events-out-secret-0123456789";
  test("a known secret is replaced in both files, and every other byte is kept", () => {
    const line = (text: string): string => `${JSON.stringify({ type: "assistant", session_id: "s", message: { role: "assistant", content: [{ type: "text", text }] } })}\n`;
    const path = join(dir, "redacted.jsonl");
    const recorder = new EventsRecorder(path, "claude", secretRedactor([SECRET]), fixed);
    const stream = line("before") + line(`the key is ${SECRET}.`) + line("after");
    // The secret is cut across two chunks.
    const cut = stream.indexOf(SECRET) + 5;
    recorder.tapBytes(Buffer.from(stream.slice(0, cut)));
    recorder.tapBytes(Buffer.from(stream.slice(cut)));
    recorder.finish({ reply: `final ${SECRET}`, stdout: "" });
    recorder.close();
    const native = readFileSync(path + NATIVE_SUFFIX, "utf8");
    const normalized = readFileSync(path, "utf8");
    expect(native).toBe(stream.replace(SECRET, REDACTED_SECRET));
    expect(normalized).not.toContain(SECRET);
    expect(events(path)[1]).toMatchObject({ type: "message", text: `the key is ${REDACTED_SECRET}.` });
  });

  test("a line that is not UTF-8 keeps its bytes around the secret", () => {
    const path = join(dir, "latin.jsonl");
    const recorder = new EventsRecorder(path, "aider", secretRedactor([SECRET]), fixed);
    const bytes = Buffer.concat([Buffer.from([0xff, 0xfe, 0x20]), Buffer.from(SECRET), Buffer.from([0x20, 0xc3, 0x0a])]);
    recorder.tapBytes(bytes);
    recorder.finish();
    recorder.close();
    expect(readFileSync(path + NATIVE_SUFFIX).equals(Buffer.concat([Buffer.from([0xff, 0xfe, 0x20]), Buffer.from(REDACTED_SECRET), Buffer.from([0x20, 0xc3, 0x0a])]))).toBe(true);
  });

  test("the secrets of a run: the override's key, its URL query credentials, and credential variables", () => {
    const secrets = runSecrets({ apiKey: "override-key-123456", baseUrl: "https://provider.invalid/v1?api_key=query-credential-1234" },
      { OPENAI_API_KEY: "environment-key-12345", HOME: "/home/someone", SHORT_API_KEY: "short" });
    expect(secrets).toContain("override-key-123456");
    expect(secrets).toContain("query-credential-1234");
    expect(secrets).toContain("environment-key-12345");
    expect(secrets).not.toContain("/home/someone");
    expect(secrets).not.toContain("short");
  });

  test("review a34: a provider key or query credential under eight characters is not a pattern, so the envelope stays JSON", () => {
    const secrets = runSecrets({ apiKey: "1234", baseUrl: "https://provider.invalid/v1?api_key=none" }, {});
    expect(secrets).toEqual([]);
    const envelope = JSON.stringify({ result: "none of these", usage: { input_tokens: 1234 }, codemux: { model: "gpt-1234" } });
    const redact = secretRedactor(secrets);
    expect(redact.active ? redact.text(envelope) : envelope).toBe(envelope);
    // Eight characters is the first length that is replaced.
    expect(runSecrets({ apiKey: "12345678" }, {})).toEqual(["12345678"]);
  });
});

describe("path rules", () => {
  const refusal = (given: string, options: Parameters<typeof checkedEventsOutPath>[1]): string => {
    try { checkedEventsOutPath(given, options); } catch (error) {
      expect(error).toBeInstanceOf(UsageRefusalError);
      return (error as Error).message;
    }
    return "accepted";
  };
  const layout = () => {
    const cwd = join(dir, "work"); const temp = join(dir, "tmp"); const home = join(dir, "home"); const out = join(dir, "out");
    for (const made of [cwd, temp, join(home, ".harness"), join(home, "events"), out]) mkdirSync(made, { recursive: true });
    return { cwd, temp, home, out };
  };

  test("an existing file at either name, a missing directory and an empty value are refused", () => {
    const { cwd, out } = layout();
    writeFileSync(join(out, "taken.jsonl"), "");
    writeFileSync(join(out, `sibling.jsonl${NATIVE_SUFFIX}`), "");
    symlinkSync(join(out, "elsewhere"), join(out, "link.jsonl"));
    expect(refusal(join(out, "taken.jsonl"), { sandboxed: false, cwd })).toContain("exists already; name a new file");
    expect(refusal(join(out, "sibling.jsonl"), { sandboxed: false, cwd })).toContain(`sibling.jsonl${NATIVE_SUFFIX} exists already`);
    // A dangling link is a planted name too.
    expect(refusal(join(out, "link.jsonl"), { sandboxed: false, cwd })).toContain("exists already");
    expect(refusal(join(out, "missing", "a.jsonl"), { sandboxed: false, cwd })).toContain("does not exist");
    expect(refusal("  ", { sandboxed: false, cwd })).toBe("--events-out requires a file path");
  });

  test("under the strict sandbox, a path the harness can write is refused; outside it is accepted", () => {
    const { cwd, temp, home, out } = layout();
    const options = { sandboxed: true, strict: true, cwd, temp, home };
    expect(refusal(join(cwd, "events.jsonl"), options)).toContain("is inside the working directory, which the sandboxed harness can write");
    mkdirSync(join(cwd, "deep"));
    expect(refusal(join(cwd, "deep", "events.jsonl"), options)).toContain("inside the working directory");
    expect(refusal(join(temp, "events.jsonl"), options)).toContain("inside the temporary directory");
    expect(refusal(join(home, ".harness", "events.jsonl"), options)).toContain(`inside ${join(home, ".harness")}`);
    // A link into the working directory names the same place.
    symlinkSync(cwd, join(out, "into-work"));
    expect(refusal(join(out, "into-work", "events.jsonl"), options)).toContain("inside the working directory");
    expect(checkedEventsOutPath(join(home, "events", "run.jsonl"), options)).toEndWith("/home/events/run.jsonl");
    expect(checkedEventsOutPath(join(out, "run.jsonl"), options)).toEndWith("/out/run.jsonl");
    // A relative path is taken from the process's directory, not the run's.
    expect(checkedEventsOutPath(join(out, "..", "out", "relative.jsonl"), options)).toEndWith("/out/relative.jsonl");
  });

  test("without the sandbox the path is accepted wherever it is", () => {
    const { cwd, temp, home } = layout();
    expect(checkedEventsOutPath(join(cwd, "events.jsonl"), { sandboxed: false, cwd, temp, home })).toEndWith("/work/events.jsonl");
  });

  test("the recorder itself refuses a name that appeared after the check", () => {
    const { out } = layout();
    const path = join(out, "raced.jsonl");
    writeFileSync(path + NATIVE_SUFFIX, "planted");
    expect(() => new EventsRecorder(path, "claude")).toThrow();
    // The normalized file it had created first is removed; the planted file is untouched.
    expect(readFileSync(path + NATIVE_SUFFIX, "utf8")).toBe("planted");
    expect(existsSync(path)).toBe(false);
  });
});

describe("the sink in front of the runner", () => {
  const adapter = () => getAdapter("droid", { PATH: "" });
  test("without the option, the adapter's own sink is handed over unchanged", () => {
    const own: StdoutSink = { push() {}, finish: () => "", keptBytes: () => 0 };
    const context = { stdoutSink: own } as RunContext;
    expect(eventsSink(adapter(), { agent: "droid", prompt: "p" }, context)).toBe(own);
    expect(eventsSink(adapter(), { agent: "droid", prompt: "p" }, {} as RunContext)).toBeUndefined();
    // A launch that only prints its sandbox command creates no file.
    const path = join(dir, "print-only.jsonl");
    expect(eventsSink(adapter(), { agent: "droid", prompt: "p", eventsOut: path }, context, true)).toBe(own);
    expect(existsSync(path)).toBe(false);
  });

  test("every member of the adapter's sink is reached through the wrapper, and the context keeps the adapter's sink", () => {
    const calls: string[] = [];
    const own: StdoutSink = {
      start: () => { calls.push("start"); },
      closeProtocol: () => { calls.push("closeProtocol"); },
      terminateProtocol: (options) => { calls.push(`terminateProtocol:${options?.timedOut}`); },
      completeAfterEndMs: 5, failedAfterEndMs: 7,
      push: (chunk) => { calls.push(`push:${chunk}`); },
      finish: (options) => { calls.push(`finish:${options?.timedOut}`); return "folded"; },
      keptBytes: () => 42,
    };
    const context = { stdoutSink: own } as RunContext;
    const path = join(dir, "wrapped.jsonl");
    const sink = eventsSink(adapter(), { agent: "droid", prompt: "p", eventsOut: path }, context) as StdoutSink & ByteTap;
    expect(context.stdoutSink).toBe(own);
    sink.start!(() => {}, () => {}, () => {});
    sink.tapBytes(Buffer.from('{"type":"message","role":"assistant","text":"hi"}\n'));
    sink.push("decoded");
    void sink.closeProtocol!();
    sink.terminateProtocol!({ timedOut: true });
    expect(sink.finish({ timedOut: false })).toBe("folded");
    expect([sink.keptBytes(), sink.completeAfterEndMs, sink.failedAfterEndMs]).toEqual([42, 5, 7]);
    expect(calls).toEqual(["start", "push:decoded", "closeProtocol", "terminateProtocol:true", "finish:false"]);
    expect(events(path)).toHaveLength(1);
    expect(abandonEvents(context, "the failure")).toBe("the failure");
    expect(context.eventsRecorder).toBeUndefined();
  });

  test("an adapter with no sink gets a whole-stream capture: finish returns every chunk, in order", () => {
    const context = {} as RunContext;
    const sink = eventsSink(adapter(), { agent: "droid", prompt: "p", eventsOut: join(dir, "capture.jsonl") }, context)!;
    expect(context.stdoutSink).toBeUndefined();
    expect("start" in sink || "closeProtocol" in sink || "terminateProtocol" in sink).toBe(false);
    sink.push("one "); sink.push("twö");
    expect(sink.keptBytes()).toBe(8);
    expect(sink.finish()).toBe("one twö");
    abandonEvents(context, null);
  });

  test("abandonEvents writes the unfinished line and closes both files", () => {
    const context = {} as RunContext;
    const path = join(dir, "abandoned.jsonl");
    const sink = eventsSink(adapter(), { agent: "droid", prompt: "p", eventsOut: path }, context) as StdoutSink & ByteTap;
    const recorder = context.eventsRecorder as unknown as { nativeFd: number | null; normalizedFd: number | null };
    sink.tapBytes(Buffer.from("cut in the mid"));
    const failure = new Error("the launch failed");
    expect(abandonEvents(context, failure)).toBe(failure);
    expect([recorder.nativeFd, recorder.normalizedFd]).toEqual([null, null]);
    expect(readFileSync(path + NATIVE_SUFFIX, "utf8")).toBe("cut in the mid");
    expect(events(path)).toHaveLength(1);
    expect(abandonEvents(undefined, failure)).toBe(failure);
  });
});
