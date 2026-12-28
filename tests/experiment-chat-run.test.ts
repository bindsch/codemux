/**
 * ChatExperimentRun (src/experiment-chat-run.ts) over a stand-in relay and
 * a stand-in provider capture: who owns the child's stdin, what the stdout
 * capture keeps, how a relay call gets its native id, and what an
 * interrupted or failed run leaves in the recording. The harness tests
 * (tests/goose-experiment-run.test.ts and its siblings) run the same class
 * over the real relay and capture.
 */
import { expect, test } from "bun:test";
import { DROID_EXPERIMENT_PROFILE } from "../src/droid-experiment-run.js";
import { ChatExperimentRun, withExperimentRecording, type ChatExperimentCapture, type ChatExperimentOptions, type ChatExperimentRelay } from "../src/experiment-chat-run.js";
import type { CapturedCall, CapturedExchange } from "../src/experiment-meter-capture.js";
import { ExperimentFailure } from "../src/experiment-records.js";
import { MAX_CAPTURE_BYTES, type StdoutSink } from "../src/process-runner.js";
import type { RunResult } from "../src/types.js";

interface FakeRelay {
  relay: ChatExperimentRelay;
  /** What the run asked of the relay, in order. */
  log: string[];
  records: { kind: string; fields: Record<string, unknown> }[];
  failures: unknown[];
  listeners: Set<() => void>;
  /** The resolver the run installed, as the relay calls it for a tool call. */
  resolve(call: { name: string; input: unknown }): Promise<string>;
}

function fakeRelay(overrides: Partial<Record<"start" | "preloadInventory" | "close" | "closeSync", () => unknown>> = {}): FakeRelay {
  const log: string[] = [], records: FakeRelay["records"] = [], failures: unknown[] = [], listeners = new Set<() => void>();
  const relay = {
    token: "tok", url: "http://127.0.0.1:9/mcp", spec: { name: "probe" }, recordingPath: "/synthetic/recording.jsonl",
    calls: [], toolDefinitions: [], failureError: undefined as unknown,
    resolveCallId: undefined as unknown, validateResult: undefined as unknown,
    record: (kind: string, fields: Record<string, unknown>) => { records.push({ kind, fields }); },
    onFailure: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    start: async () => { log.push("start"); await overrides.start?.(); },
    preloadInventory: async (protocol: string) => { log.push(`preload ${protocol}`); await overrides.preloadInventory?.(); },
    finish: () => { log.push("finish"); },
    // The first failure is the run's, as in the real relay.
    fail: (error: unknown) => { failures.push(error); relay.failureError ??= error; },
    terminateProtocol: () => { log.push("terminate"); },
    close: async () => { log.push("close"); await overrides.close?.(); },
    closeSync: () => { log.push("closeSync"); overrides.closeSync?.(); },
    noteRunOutcome: () => {},
  };
  return { relay: relay as unknown as ChatExperimentRelay, log, records, failures, listeners,
    resolve: (call) => (relay.resolveCallId as (call: unknown) => Promise<string>)(call) };
}

interface FakeCapture { capture: ChatExperimentCapture; calls: CapturedCall[]; closed: number }
function fakeCapture(extra: Partial<ChatExperimentCapture> = {}): FakeCapture {
  const state: FakeCapture = { calls: [], closed: 0, capture: undefined as never };
  state.capture = { calls: () => state.calls, exchanges: async () => [], snapshot: () => [], close: async () => { state.closed += 1; }, ...extra };
  return state;
}

function build(options: Partial<ChatExperimentOptions> = {}, relay = fakeRelay(), provider = fakeCapture()) {
  const finalized: string[] = [];
  const run = new ChatExperimentRun(DROID_EXPERIMENT_PROFILE, { name: "probe" } as never, "/synthetic/cwd", {}, provider.capture, {
    inner: null, stdin: null, plant: () => { relay.log.push("plant"); }, finalize: () => { finalized.push("finalize"); }, relay: relay.relay, ...options,
  });
  return { run, relay, provider, finalized };
}

/** An inner sink that records what it is given. */
function innerSink(): StdoutSink & { seen: string[]; started: unknown[][]; terminated: unknown[]; closed: number; foldedUsage(): unknown } {
  const sink = {
    seen: [] as string[], started: [] as unknown[][], terminated: [] as unknown[], closed: 0,
    start: (...args: unknown[]) => { sink.started.push(args); },
    push: (chunk: string) => { sink.seen.push(chunk); },
    finish: () => `folded:${sink.seen.join("")}`,
    keptBytes: () => 7,
    closeProtocol: () => { sink.closed += 1; },
    terminateProtocol: (options?: unknown) => { sink.terminated.push(options); },
    foldedUsage: () => ({ input_tokens: 3 }),
  };
  return sink as never;
}

test("a --result-json envelope names the recording; any other stdout is returned as it is", () => {
  const result = (stdout: string): RunResult => ({ stdout, stderr: "", exitCode: 0 } as RunResult);
  const json = { agent: "droid", prompt: "p", resultJson: true } as const;
  const named = withExperimentRecording(result('{"codemux":{"agent":"droid"},"result":"OK"}'), json, "/rec/run.jsonl");
  expect(named.stdout).toBe('{"codemux":{"agent":"droid","recording":"/rec/run.jsonl"},"result":"OK"}\n');
  // Without --result-json the stdout is the harness's own text.
  const plain = result('{"codemux":{}}');
  expect(withExperimentRecording(plain, { agent: "droid", prompt: "p" }, "/rec/run.jsonl")).toBe(plain);
  // Stdout that is no envelope, or is not JSON, is left alone.
  for (const stdout of ['{"result":"OK"}', "null", "not json"]) {
    const given = result(stdout);
    expect(withExperimentRecording(given, json, "/rec/run.jsonl")).toBe(given);
  }
});

test("prepare starts the relay, reads the inventory when the harness needs it, then plants the server entry, once", async () => {
  const plain = build();
  await Promise.all([plain.run.prepare(), plain.run.prepare()]);
  expect(plain.relay.log).toEqual(["start", "plant"]);
  const preloaded = build({ preloadProtocol: "2025-06-18" });
  await preloaded.run.prepare();
  expect(preloaded.relay.log).toEqual(["start", "preload 2025-06-18", "plant"]);
  expect(preloaded.run.recordingPath).toBe("/synthetic/recording.jsonl");
});

test("a plant step that fails fails the relay with the same error, and prepare rejects with it", async () => {
  const error = new Error("EEXIST: mcp.json");
  const failing = build({ plant: () => { throw error; } });
  await expect(failing.run.prepare()).rejects.toBe(error);
  expect(failing.relay.failures).toEqual([error]);
});

test("without an inner sink the run writes the prompt to the child's stdin and ends it", () => {
  const written: string[] = [];
  let ended = 0, aborted = 0;
  const { run, relay } = build({ stdin: "the prompt" });
  run.start((text) => written.push(text), () => { ended += 1; }, () => { aborted += 1; });
  expect([written, ended, aborted]).toEqual([["the prompt"], 1, 0]);
  // A harness that takes its prompt on argv gets an empty stdin.
  const none = build();
  none.run.start((text) => written.push(text), () => { ended += 1; }, () => { aborted += 1; });
  expect([written, ended]).toEqual([["the prompt"], 2]);
  // A relay failure during the run aborts the child, until the protocol is closed.
  expect(relay.listeners.size).toBe(1);
  for (const listener of relay.listeners) listener();
  expect(aborted).toBe(1);
  void run.closeProtocol();
  expect(relay.listeners.size).toBe(0);
});

test("an inner sink with a start owns the child's stdin: the run writes nothing itself", () => {
  const inner = innerSink();
  const { run } = build({ inner, stdin: "the prompt" });
  const write = () => {}, end = () => { throw new Error("the run ended stdin itself"); }, abort = () => {};
  run.start(write, end, abort, "/work");
  expect(inner.started).toEqual([[write, end, abort, "/work"]]);
  expect(run.innerSink).toBe(inner);
});

test("a relay that failed before the child started aborts the child and writes no prompt", () => {
  const { run, relay } = build({ stdin: "the prompt" });
  relay.relay.fail(new Error("the probe server exited"));
  const written: string[] = [];
  let ended = 0, aborted = 0;
  run.start((text) => written.push(text), () => { ended += 1; }, () => { aborted += 1; });
  expect([written, ended, aborted]).toEqual([[], 0, 1]);
});

test("without an inner sink the stdout capture is the run's stdout, up to the capture bound, and stops at finish", () => {
  const { run } = build();
  expect(run.hasOutput).toBe(false);
  run.push("first ");
  run.push("second");
  expect(run.hasOutput).toBe(true);
  expect(run.keptBytes()).toBe(12);
  expect(run.foldedUsage()).toBeNull();
  expect(run.finish({ timedOut: false })).toBe("first second");
  run.push(" late");
  expect(run.capturedOutput).toBe("first second");
  // The scan surface is the capture and the evidence read so far.
  expect(run.scanSurface).toBe("first second\n[]");
  const bounded = build().run;
  bounded.push("x".repeat(MAX_CAPTURE_BYTES - 1));
  bounded.push("yz");
  expect(bounded.capturedOutput.length).toBe(MAX_CAPTURE_BYTES);
  expect(bounded.capturedOutput.endsWith("xy")).toBe(true);
  expect(bounded.keptBytes()).toBe(MAX_CAPTURE_BYTES + 1);
});

test("with an inner sink the fold's result, size and usage are the run's, and the capture is kept beside it", () => {
  const inner = innerSink();
  const { run } = build({ inner });
  run.push('{"type":"message"}');
  expect(inner.seen).toEqual(['{"type":"message"}']);
  expect(run.keptBytes()).toBe(7);
  expect(run.foldedUsage()).toEqual({ input_tokens: 3 } as never);
  expect(run.finish({ timedOut: false })).toBe('folded:{"type":"message"}');
  expect(run.capturedOutput).toBe('{"type":"message"}');
  void run.closeProtocol();
  expect(inner.closed).toBe(1);
});

test("a relay call takes the id of the captured call with the same tool and input, and each id is claimed once", async () => {
  const { relay, provider } = build();
  provider.calls.push({ id: "call_a", name: "probe___bash", input: { command: "gate" } }, { id: "call_other", name: "probe___bash", input: { command: "other" } },
    { id: "call_tool", name: "probe___read", input: { command: "gate" } });
  expect(await relay.resolve({ name: "bash", input: { command: "gate" } })).toBe("call_a");
  expect(await relay.resolve({ name: "bash", input: { command: "other" } })).toBe("call_other");
  // The same call again: the model asked a second time, under a new id.
  provider.calls.push({ id: "call_b", name: "probe___bash", input: { command: "gate" } });
  expect(await relay.resolve({ name: "bash", input: { command: "gate" } })).toBe("call_b");
});

test("two unclaimed captured calls with identical arguments are refused as ambiguous", async () => {
  const { relay, provider } = build();
  provider.calls.push({ id: "call_a", name: "probe___bash", input: { command: "gate" } }, { id: "call_b", name: "probe___bash", input: { command: "gate" } });
  const refused = relay.resolve({ name: "bash", input: { command: "gate" } });
  await expect(refused).rejects.toBeInstanceOf(ExperimentFailure);
  await expect(refused).rejects.toMatchObject({ code: "call_id_unresolved", message: "droid parallel calls with identical arguments are ambiguous" });
});

test("a call that reaches the server before the capture folded its response waits for the capture", async () => {
  const { relay, provider } = build();
  const pending = relay.resolve({ name: "bash", input: { command: "gate" } });
  setTimeout(() => { provider.calls.push({ id: "call_late", name: "probe___bash", input: { command: "gate" } }); }, 60);
  expect(await pending).toBe("call_late");
});

test("a call with no captured identity fails once the run is interrupted, and at once when the relay has failed", async () => {
  const inner = innerSink();
  const { run, relay } = build({ inner });
  const pending = relay.resolve({ name: "bash", input: { command: "gate" } });
  run.terminateProtocol({ timedOut: true });
  await expect(pending).rejects.toMatchObject({ code: "call_id_unresolved", message: "droid MCP request lacks a native call identity" });
  // The interruption reaches the inner sink and the relay.
  expect(inner.terminated).toEqual([{ timedOut: true }]);
  expect(relay.log).toEqual(["terminate"]);
  const failed = build();
  const error = new Error("the probe server exited");
  failed.relay.relay.fail(error);
  await expect(failed.relay.resolve({ name: "bash", input: { command: "gate" } })).rejects.toBe(error);
});

test("a run that timed out is not verified: complete fails, and close keeps the stdout and the unjudged requests in the recording", async () => {
  const exchange: CapturedExchange = { t: 1, status: 200, request: { model: "m", messages: [] }, response: null };
  let asked = 0;
  const provider = fakeCapture({ exchanges: async () => { asked += 1; return []; }, snapshot: () => [exchange] });
  const { run, relay, finalized } = build({}, fakeRelay(), provider);
  run.push("partial output");
  run.finish({ timedOut: true });
  await expect(run.complete({ timedOut: true })).rejects.toMatchObject({ code: "harness_log_missing", message: "droid experiment capture was interrupted" });
  // The capture was not asked to settle, and the relay was not finished.
  expect(asked).toBe(0);
  expect(relay.log).not.toContain("finish");
  await Promise.all([run.close(), run.close()]);
  expect(relay.records).toEqual([
    { kind: "harness_stdout", fields: { bytes_base64: Buffer.from("partial output").toString("base64") } },
    { kind: "droid_provider_exchange_unverified", fields: { ...exchange } },
  ]);
  expect(provider.closed).toBe(1);
  expect(finalized).toEqual(["finalize"]);
  expect(relay.log.filter((entry) => entry === "close")).toEqual(["close"]);
});

test("a capture that cannot close, and a cleanup that fails, are reported through the relay before it closes", async () => {
  const closeError = new Error("the capture's listener is gone"), cleanupError = new Error("EACCES: private home");
  const provider = fakeCapture({ close: async () => { throw closeError; } });
  const relay = fakeRelay();
  const { run } = build({ finalize: () => { throw cleanupError; } }, relay, provider);
  await run.close();
  expect(relay.failures).toEqual([closeError, cleanupError]);
  expect(relay.log.at(-1)).toBe("close");
});

test("a recording that cannot take the stdout record fails the relay and does not stop the close", async () => {
  const relay = fakeRelay();
  const error = new Error("ENOSPC");
  (relay.relay as { record: unknown }).record = () => { throw error; };
  const { run, finalized } = build({}, relay);
  await run.close();
  expect(relay.failures).toEqual([error]);
  expect(finalized).toEqual(["finalize"]);
});

test("the synchronous close, for a signal, closes the relay and removes the run's state even when the relay or the capture fails", async () => {
  const provider = fakeCapture({ close: async () => { throw new Error("the capture's listener is gone"); } });
  const { run, relay, finalized } = build({}, fakeRelay(), provider);
  run.push("out");
  run.closeSync();
  expect(relay.log).toEqual(["closeSync"]);
  expect(finalized).toEqual(["finalize"]);
  expect(relay.records.map((record) => record.kind)).toEqual(["harness_stdout"]);
  // The capture's rejected close is handled: nothing is left unhandled after a turn of the loop.
  await Bun.sleep(5);
  const throwing = build({}, fakeRelay({ closeSync: () => { throw new Error("EBADF"); } }));
  expect(() => throwing.run.closeSync()).toThrow("EBADF");
  expect(throwing.finalized).toEqual(["finalize"]);
});
