import { afterEach, describe, expect, test } from "bun:test";
import { CopilotAdapter } from "../src/adapters/copilot.js";
import {
  assertCopilotRecordBudget, copilotObservedResult, copilotRecordBudgetTried, copilotStoppedResult, CopilotSpendWatch, withCopilotSpend,
} from "../src/adapters/copilot-spend.js";
import { CopilotExperimentHttp } from "../src/copilot-experiment-http.js";
import { RUN_NARROW } from "../src/parity/declarations-narrow-run.js";
import type { RunRequest, RunResult } from "../src/types.js";
import { isUnproven, TRY_UNPROVEN_ENV, UNPROVEN_CARRIERS } from "../src/unproven-carriers.js";

/** One `assistant.usage` event of Copilot 1.0.85, recorded on 2026-12-24 from an observed run against a stand-in
 * for the GitHub and Copilot APIs (the first of two requests; the event ids are replaced). */
const RECORDED = '{"type":"assistant.usage","data":{"model":"gpt-5-mini","inputTokens":1200,"outputTokens":2,"cacheReadTokens":0,"cacheWriteTokens":0,"reasoningTokens":0,"cost":0.0,"duration":17,"timeToFirstTokenMs":11.091451,"outputTtftMs":11.091785999999999,"interTokenLatencyMs":0.2810595,"initiator":"user","interactionType":"conversation-agent","isByok":false,"isAuto":false,"maxPromptTokens":128000,"transport":"http","apiCallId":"chatcmpl-ownlogin","rte":false,"apiEndpoint":"/chat/completions","quotaSnapshots":{},"reasoningEffort":"medium","availableToolCount":16,"toolTokenCount":4064,"frontierSource":"estimated","cacheDetailsReported":false,"numToolCalls":1,"toolCounts":{"view":1},"finishReason":"tool_calls","contentFilterTriggered":false},"ephemeral":true,"id":"00000000-0000-4000-8000-000000000001","timestamp":"2026-12-24T16:11:04.732Z","parentId":"00000000-0000-4000-8000-000000000002"}';
const recorded = (): Record<string, unknown> => JSON.parse(RECORDED);
const usage = (data: Record<string, unknown>, agentId?: string): Record<string, unknown> => ({ type: "assistant.usage", data, ...(agentId ? { agentId } : {}) });
const message = { type: "assistant.message", data: { content: "OK" } };
const STATED = { input: 1, output: 2 };
const request = (extra: Partial<RunRequest> = {}): RunRequest => ({ agent: "copilot", prompt: "p", maxBudgetUsd: 1, ...extra }) as RunRequest;
const raw = (extra: Partial<RunResult> = {}): RunResult => ({ success: true, exitCode: 0, stdout: "", stderr: "", ...extra }) as RunResult;

const saved = process.env[TRY_UNPROVEN_ENV];
afterEach(() => { if (saved === undefined) delete process.env[TRY_UNPROVEN_ENV]; else process.env[TRY_UNPROVEN_ENV] = saved; });

describe("the limit of a Copilot run on its own login, from Copilot's usage events", () => {
  test("a recorded event is priced at the list price of the model it names, and at a stated price", () => {
    const list = new CopilotSpendWatch(1, null);
    list.note(recorded()); list.note(message);
    // gpt-5-mini: 0.25 and 2 USD per million tokens.
    expect(list.budget()).toEqual({ limit_usd: 1, spent_usd: 0.000304, cost_source: "price-table", requests: 1 });
    expect(list.usage).toMatchObject({ input_tokens: 1200, output_tokens: 2, cached_input_tokens: 0, total_tokens: 1202 });
    expect(list.stopped).toBeNull();
    expect(list.final(true)).toBeNull();
    const stated = new CopilotSpendWatch(1, STATED);
    stated.note(recorded());
    expect(stated.budget()).toEqual({ limit_usd: 1, spent_usd: 0.001204, cost_source: "stated-price", requests: 1 });
  });

  test("the request that crosses the limit stops the run once, and later events are not counted", () => {
    const watch = new CopilotSpendWatch(0.002, STATED);
    let stops = 0;
    const stop = (): void => { stops++; };
    watch.note(recorded(), stop);
    expect(watch.stopped).toBeNull();
    watch.note(recorded(), stop);
    expect(watch.stopped).toBe("budget-limit");
    watch.note(recorded(), stop);
    expect(stops).toBe(1);
    expect(watch.budget()).toMatchObject({ spent_usd: 0.002408, requests: 2 });
    expect(watch.diagnostic("budget-limit")).toContain("reached its spend limit of 0.002 USD (0.002408 USD at the stated price over 2 model request(s)); copilot was stopped");
  });

  test("a subagent's request counts, and the cached input is priced apart from the fresh input", () => {
    const watch = new CopilotSpendWatch(1, { input: 1, output: 2, cachedInput: 0.1 });
    watch.note(usage({ model: "gpt-5-mini", inputTokens: 1000, outputTokens: 10, cacheReadTokens: 400, cacheWriteTokens: 0 }, "sub-1"));
    expect(watch.requests).toBe(1);
    expect(watch.usage).toMatchObject({ input_tokens: 600, cached_input_tokens: 400, output_tokens: 10 });
    expect(watch.usd).toBe(Number((600e-6 + 400e-7 + 20e-6).toFixed(6)));
  });

  test("an event that cannot be priced stops the run as budget-unpriced", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ model: "no-such-model-in-the-table", inputTokens: 5, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, "no-such-model-in-the-table"],
      [{ inputTokens: 5, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, "a model the usage event does not name"],
      [{ model: "gpt-5-mini", finishReason: "stop" }, "lacks consistent token counts"],
      [{ model: "gpt-5-mini", inputTokens: 5, outputTokens: 1 }, "lacks consistent token counts"],
      [{ model: "gpt-5-mini", inputTokens: 5, outputTokens: 1, cacheReadTokens: 9, cacheWriteTokens: 0 }, "lacks consistent token counts"],
      [{ model: "gpt-5-mini", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, "counts no token"],
    ];
    for (const [data, text] of cases) {
      const watch = new CopilotSpendWatch(1, null);
      let stops = 0;
      watch.note(usage(data), () => { stops++; });
      expect(watch.stopped).toBe("budget-unpriced");
      expect(stops).toBe(1);
      expect(watch.diagnostic("budget-unpriced")).toContain(text);
      expect(watch.diagnostic("budget-unpriced")).toContain("the spend limit cannot be kept; copilot was stopped");
    }
    // An event without data at all.
    const bare = new CopilotSpendWatch(1, STATED);
    bare.note({ type: "assistant.usage" });
    expect(bare.stopped).toBe("budget-unpriced");
  });

  test("a run that ends with a message no usage event stands for was not kept under its limit", () => {
    const watch = new CopilotSpendWatch(1, STATED);
    watch.note(recorded()); watch.note(message); watch.note(message);
    expect(watch.stopped).toBeNull();
    expect(watch.final(true)).toBe("budget-unpriced");
    expect(watch.diagnostic("budget-unpriced")).toContain("2 assistant message(s) and 1 usage event(s)");
    const silent = new CopilotSpendWatch(1, STATED);
    expect(silent.final(true)).toBe("budget-unpriced");
    expect(silent.final(false)).toBeNull();
  });

  test("the stopped run's result is codemux's envelope with the budget block, or nothing on a plain run", () => {
    const watch = new CopilotSpendWatch(0.001, STATED);
    watch.note(recorded());
    const json = copilotStoppedResult(raw({ success: false, exitCode: 143 }), request({ resultJson: true, model: "gpt-5-mini" }), watch, "gpt-5-mini-served");
    expect(json.success).toBe(false);
    expect(json.exitCode).toBe(1);
    const envelope = JSON.parse(json.stdout);
    expect(envelope.codemux).toMatchObject({ agent: "copilot", failure_code: "budget-limit", served_model: "gpt-5-mini-served",
      budget: { limit_usd: 0.001, spent_usd: 0.001204, cost_source: "stated-price", requests: 1 }, usage: { input_tokens: 1200, output_tokens: 2 } });
    expect(json.stderr).toContain("copilot was stopped");
    const plain = copilotStoppedResult(raw(), request({ resultJson: false }), watch, null);
    expect(plain.stdout).toBe("");
    expect(plain.exitCode).toBe(1);
  });

  test("a run that ended by itself gets the budget block, and fails when its last request crossed the limit", () => {
    const within = new CopilotSpendWatch(1, STATED);
    within.note(recorded()); within.note(message);
    const envelope = `${JSON.stringify({ content: "OK", codemux: { agent: "copilot", failure_code: null } })}\n`;
    const kept = withCopilotSpend(raw({ stdout: envelope }), request({ resultJson: true }), within);
    expect(kept.success).toBe(true);
    expect(JSON.parse(kept.stdout).codemux).toMatchObject({ failure_code: null, budget: { spent_usd: 0.001204, requests: 1 } });
    const plain = withCopilotSpend(raw({ stdout: "OK\n" }), request({ resultJson: false }), within);
    expect(plain.stdout).toBe("OK\n");
    // A watch that was given no stop function did not stop the run; the verdict is read at the end.
    const crossed = new CopilotSpendWatch(0.001, STATED);
    crossed.note(recorded()); crossed.note(message);
    crossed.stopped = null;
    const failed = withCopilotSpend(raw({ stdout: envelope }), request({ resultJson: true }), crossed);
    expect(failed.success).toBe(false);
    expect(failed.exitCode).toBe(1);
    expect(JSON.parse(failed.stdout).codemux.failure_code).toBe("budget-limit");
    expect(failed.stderr).toContain("the last request crossed it");
  });

  test("an observed run without a watch is processed as before, and a plain run under a limit prints its answer", () => {
    const seen: Array<boolean | undefined> = [];
    const process = (shaped: RunRequest): RunResult => { seen.push(shaped.resultJson); return raw({ stdout: "OK\n" }); };
    const evidence = { servedModel: "served" };
    const usageBlock = { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0, total_tokens: 2, cost_usd: null };
    expect(copilotObservedResult(raw(), request({ resultJson: true, maxBudgetUsd: undefined }), { usage: usageBlock, evidence }, process).stdout).toBe("OK\n");
    const watch = new CopilotSpendWatch(1, STATED);
    watch.note(recorded()); watch.note(message);
    expect(copilotObservedResult(raw(), request(), { usage: usageBlock, evidence, spend: watch }, process).success).toBe(true);
    expect(seen).toEqual([true, false]);
    const stopped = new CopilotSpendWatch(0.001, STATED);
    stopped.note(recorded());
    const result = copilotObservedResult(raw(), request({ resultJson: true }), { evidence, spend: stopped }, () => { throw new Error("not processed"); });
    expect(JSON.parse(result.stdout).codemux).toMatchObject({ failure_code: "budget-limit", served_model: "served" });
  });

  test("a limit the watch cannot keep is refused before the launch", () => {
    expect(() => assertCopilotRecordBudget(request({ experimentMcp: "/x.json" } as Partial<RunRequest>), STATED, false)).toThrow("which an --experiment-mcp run does not use");
    expect(() => assertCopilotRecordBudget(request(), STATED, true)).toThrow("and refuses --sandbox-no-net, --sandbox-provider-net and --sandbox-trust untrusted");
    expect(() => assertCopilotRecordBudget(request(), null, false)).toThrow("which need a price");
    expect(() => assertCopilotRecordBudget(request({ model: "no-such-model-in-the-table" }), null, false)).toThrow("which need a price");
    expect(() => assertCopilotRecordBudget(request({ model: "gpt-5-mini" }), null, false)).not.toThrow();
    expect(() => assertCopilotRecordBudget(request(), STATED, false)).not.toThrow();
  });

  test("the carrier is unproven: refused as before without CODEMUX_TRY_UNPROVEN, and the cell stays a gap", () => {
    expect(isUnproven("run.max-budget-usd.own-login", "copilot")).toBe(true);
    expect(UNPROVEN_CARRIERS["run.max-budget-usd.own-login"].copilot).toContain("--max-budget-usd");
    expect(RUN_NARROW["run.max-budget-usd.own-login"].gaps.some((gap) => gap.agents.includes("copilot"))).toBe(true);
    const adapter = (): CopilotAdapter => new CopilotAdapter({ PATH: process.env.PATH }).forMeteredCommand();
    delete process.env[TRY_UNPROVEN_ENV];
    expect(copilotRecordBudgetTried()).toBe(false);
    expect(adapter().recordsBudget()).toBe(false);
    expect(adapter().observesRun(request())).toBe(false);
    expect(() => adapter().validateRunRequest(request({ model: "gpt-5-mini" }))).toThrow("copilot has no spend limit flag; --max-budget-usd is unsupported");
    process.env[TRY_UNPROVEN_ENV] = "1";
    expect(adapter().recordsBudget()).toBe(true);
    expect(adapter().observesRun(request())).toBe(true);
    expect(adapter().observesRun(request({ experimentMcp: "/x.json" } as Partial<RunRequest>))).toBe(false);
    // Not a run or check command: no record route.
    expect(new CopilotAdapter({ PATH: process.env.PATH }).recordsBudget()).toBe(false);
    // A provider override run keeps its limit through the meter, not from the events.
    const override = new CopilotAdapter({ PATH: process.env.PATH, CODEMUX_COPILOT_PROVIDER_BASE_URL: "http://127.0.0.1:9/v1", CODEMUX_COPILOT_PROVIDER_API_KEY: "k", CODEMUX_COPILOT_PROVIDER_MODEL: "m" }).forMeteredCommand();
    expect(override.recordsBudget()).toBe(false);
  });
});

describe("what the observed run forwards on a GitHub login (Copilot 1.0.85)", () => {
  const head = (extra: Record<string, unknown>) => ({ requestId: "r1", url: "http://127.0.0.1:9/capi/models", headers: { accept: ["application/json"] }, transport: "http", ...extra });
  const evidence = { request: () => { throw new Error("a listing is not observed"); }, commit: () => undefined, discard: () => undefined } as never;
  function transport(options: { allowGet?: boolean; closedEndAccepted?: boolean; refuseEnd?: boolean }) {
    const sent: Request[] = [], frames: string[] = [], failures: Error[] = [];
    const http = new CopilotExperimentHttp({ sessionId: "s1", evidence, allowGet: options.allowGet, closedEndAccepted: options.closedEndAccepted,
      request: async (method, params) => { frames.push(`${method}${params.end === true ? ":end" : ""}`); return { accepted: !(options.refuseEnd === true && params.end === true) }; },
      fail: (error) => { failures.push(error); },
      fetch: async (sentRequest) => { sent.push(sentRequest); return new Response('{"data":[]}', { status: 200 }); } });
    return { http, sent, frames, failures };
  }

  test("the model listing, a GET that names no session, is forwarded unobserved", async () => {
    const { http, sent, frames, failures } = transport({ allowGet: true });
    http.start(head({ method: "GET" }));
    http.chunk({ requestId: "r1", data: "", binary: false, end: true, cancel: false });
    await http.complete();
    expect(sent.map((one) => `${one.method} ${one.url}`)).toEqual(["GET http://127.0.0.1:9/capi/models"]);
    expect(frames).toEqual(["llmInference.httpResponseStart", "llmInference.httpResponseChunk", "llmInference.httpResponseChunk:end"]);
    expect(failures).toEqual([]);
  });

  test("a GET is refused where the listing is not allowed, and so are a GET with a body and a POST without a session", () => {
    expect(() => transport({}).http.start(head({ method: "GET" }))).toThrow("invalid identity or concurrency");
    const allowed = transport({ allowGet: true });
    allowed.http.start(head({ method: "GET" }));
    expect(() => allowed.http.chunk({ requestId: "r1", data: "x", binary: false, end: true, cancel: false })).toThrow("GET request carries a body");
    expect(() => transport({ allowGet: true }).http.start(head({ method: "POST" }))).toThrow("invalid identity or concurrency");
    expect(() => transport({}).http.start(head({ method: "GET", sessionId: "s1" }))).toThrow("requires an HTTP POST model request");
    expect(() => transport({ allowGet: true }).http.start(head({ method: "GET", sessionId: "another" }))).toThrow("invalid identity or concurrency");
  });

  test("a refused closing frame fails the exchange, except where the run accepts it", async () => {
    const strict = transport({ allowGet: true, refuseEnd: true });
    strict.http.start(head({ method: "GET" }));
    strict.http.chunk({ requestId: "r1", data: "", binary: false, end: true, cancel: false });
    await expect(strict.http.complete()).rejects.toThrow("rejected an inference response frame");
    const lenient = transport({ allowGet: true, closedEndAccepted: true, refuseEnd: true });
    lenient.http.start(head({ method: "GET" }));
    lenient.http.chunk({ requestId: "r1", data: "", binary: false, end: true, cancel: false });
    await lenient.http.complete();
    expect(lenient.failures).toEqual([]);
  });
});
