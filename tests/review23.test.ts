/** Review 23. Fixtures only: the endpoint is an injected sender, the MCP
 * server is the local protocol fixture, and the agy record is a synthetic
 * conversation database. No harness and no model is started.
 * - 1: a tool-call ID the endpoint repeats in a later aider request is
 *   matched among the calls of its own request.
 * - 2: an agy record with cache writes still supplies the token counts.
 * - 3: the provider meter holds back a request while the requests in
 *   flight could reach the spend limit.
 * - 4: a failed connection that aider retries does not fail the
 *   experiment run, and the model listing is asked for again. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agyRecordedSpend, withAgyRecordedSpend } from "../src/adapters/agy-spend-monitor.js";
import { parseAgyModelRequest } from "../src/agy-experiment-evidence.js";
import { AiderExperimentRun } from "../src/aider-experiment-run.js";
import { readExperimentSpec } from "../src/experiment-mcp.js";
import type { MeterPolicy } from "../src/provider-meter/policy.js";
import { ProviderMeter } from "../src/provider-meter/proxy.js";
import { requestReservation, SpendReservations, statedOutputLimit } from "../src/provider-meter/spend-admission.js";
import { ChatToolLoop, type LoopToolSource } from "../src/tool-loop/chat-loop.js";
import type { RunRequest, RunResult } from "../src/types.js";
import { agyModelRequestBytes, writeAgyConversation } from "./helpers/agy-conversation.js";

type Json = Record<string, any>;

const scratch = join(process.cwd(), "scratch", "fix");
mkdirSync(scratch, { recursive: true });
const root = realpathSync(mkdtempSync(join(scratch, "review23-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const FIXTURE = join(import.meta.dir, "fixtures", "experiment-mcp.ts");
const MARKER = "CODEMUX-MCP-RESULT-8B73E209";
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function completion(message: Json): Response {
  return Response.json({ id: "c", created: 1, model: "served-1", choices: [{ index: 0, message, finish_reason: "stop" }], usage: { completion_tokens: 1 } });
}
const toolCall = (id: string, command: string): Json =>
  ({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "bash", arguments: JSON.stringify({ command }) } }] });
const said = (content: string): Json => ({ role: "assistant", content });

/** One aider experiment run over the fixture server, with the endpoint's answers scripted. */
async function aiderRun(answers: (() => Response)[], run: (h: { experiment: AiderExperimentRun; ask: () => Promise<Response>; records: () => Json[]; bodies: Json[] }) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(root, "aider-"));
  writeFileSync(join(home, "spec.json"), JSON.stringify({ name: "experiment", command: process.execPath, args: [FIXTURE], env: [], recording: "recordings" }));
  const bodies: Json[] = [];
  const experiment = new AiderExperimentRun(readExperimentSpec(join(home, "spec.json")), home, process.env, "https://endpoint.invalid/v1", undefined,
    async (request) => { bodies.push(JSON.parse(await request.text()) as Json); return answers.shift()!(); });
  try {
    await experiment.prepare();
    await run({ experiment, bodies,
      ask: () => fetch(`${experiment.url}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "go" }] }) }),
      records: () => readFileSync(experiment.recordingPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Json) });
  } finally {
    await experiment.close().catch(() => undefined);
  }
}

describe("1: a tool-call ID the endpoint repeats between aider requests", () => {
  test("the second call_0 is checked against the call of its own request, and both results are delivered", async () => {
    await aiderRun([() => completion(toolCall("call_0", "first")), () => completion(said("one")),
      () => completion(toolCall("call_0", "second")), () => completion(said("two"))], async (h) => {
      expect((await (await h.ask()).json() as Json).choices[0].message.content).toBe("one");
      // A later request of the same run: aider's history holds the answer, not the tool call.
      const second = await h.ask();
      expect(second.status).toBe(200);
      expect((await second.json() as Json).choices[0].message.content).toBe("two");
      expect(h.bodies[3]!.messages.at(-2).tool_calls[0].function.arguments).toBe("{\"command\":\"second\"}");
      await h.experiment.complete();
      const records = h.records();
      expect(records.filter((record) => record.kind === "aider_native_call").map((record) => [record.call_id, record.model_call_id]))
        .toEqual([["call_0", "call_0"], ["call_0#2", "call_0"]]);
      expect(records.filter((record) => record.kind === "tool_result_delivered").map((record) => record.call_id)).toEqual(["call_0", "call_0#2"]);
      expect(records.filter((record) => record.kind === "model_tool_result").map((record) => [record.call_id, record.output]))
        .toEqual([["call_0", MARKER], ["call_0#2", MARKER]]);
    });
  });

  test("an ID repeated inside one request still maps to its calls in order, and a call of another request is not accepted", async () => {
    await aiderRun([() => completion(toolCall("call_0", "first")), () => completion(toolCall("call_0", "second")), () => completion(said("done"))], async (h) => {
      expect((await h.ask()).status).toBe(200);
      expect(h.bodies[2]!.messages.filter((message: Json) => message.role === "tool")).toHaveLength(2);
      // A body that names call_0 outside the request it was made in holds a call the model did not make there.
      const foreign = new TextEncoder().encode(JSON.stringify(h.bodies[1]));
      expect(() => h.experiment.request(foreign, new AbortController().signal)).toThrow("a tool call the model did not make");
    });
  });
});

describe("2: an agy record with cache writes", () => {
  const ID = "5e14ec83-a7a4-4bfc-b3fc-a0c1d2e3f405";
  const usage = { input: 100, output: 10, cacheRead: 50, cacheWrite: 7 };

  test("the cache writes are their own counter, and the record's input is compared with the frame without them", () => {
    const spend = agyRecordedSpend([parseAgyModelRequest(0, agyModelRequestBytes([], [], "gemini-4-hydrogen", usage))], "gemini-4-hydrogen-low", "2026-12-12T00:00:00.000Z");
    expect(spend).toMatchObject({ input: 100, output: 10, cacheWrite: 7, requests: 1 });
    // The block and the price count a cache write as input: 1.5 input, 7.5 output, 0.075 cached input, USD per million tokens.
    expect(spend.usage).toEqual({ input_tokens: 107, output_tokens: 10, cached_input_tokens: 50, total_tokens: 167, cost_usd: null });
    expect(spend.usd).toBeCloseTo((107 * 1.5 + 10 * 7.5 + 50 * 0.075) / 1e6, 12);
  });

  test("a finished run whose frame states the recorded input gets the recorded breakdown", () => {
    const home = join(root, "agy-home"), conversations = join(home, ".gemini", "antigravity-cli", "conversations");
    mkdirSync(conversations, { recursive: true });
    writeAgyConversation(join(conversations, `${ID}.db`), [agyModelRequestBytes([], [], "gemini-4-hydrogen", usage)]);
    const stream = `${JSON.stringify({ event: "init", conversation_id: ID, init: {} })}\n${JSON.stringify({ event: "result", result: {
      conversation_id: ID, status: "SUCCESS", response: "OK", usage: { input_tokens: 100, output_tokens: 10, cache_read_tokens: 50, total_tokens: 110 } } })}\n`;
    const parsed = { input_tokens: 50, output_tokens: 10, cached_input_tokens: 50, total_tokens: 110, cost_usd: null };
    const before: RunResult = { stdout: `${JSON.stringify({ status: "SUCCESS", response: "OK", codemux: { agent: "agy", usage: parsed, failure_code: null } })}\n`,
      stderr: "", exitCode: 0, success: true, usage: parsed, servedModel: "gemini-4-hydrogen", scanSurface: stream };
    const request: RunRequest = { agent: "agy", prompt: "synthetic", autonomy: "high", model: "gemini-4-hydrogen-low", resultJson: true };
    const result = withAgyRecordedSpend(before, request, stream, [home]);
    expect(result.usage).toEqual({ input_tokens: 107, output_tokens: 10, cached_input_tokens: 50, total_tokens: 167, cost_usd: null });
  });
});

describe("3: the provider meter and requests in flight together", () => {
  const meters: ProviderMeter[] = [];
  afterEach(async () => { for (const made of meters.splice(0)) await made.finish(0); });
  // 100 USD per million tokens: 1000 output tokens cost 0.1 USD.
  const budget = (limitUsd: number): MeterPolicy => ({ note: () => undefined, budget: { limitUsd, price: () => ({ input: 100, output: 100 }) } });

  /** A meter whose endpoint answers each request when the test releases it, with `output` completion tokens. */
  function held(policy: MeterPolicy): { meter: ProviderMeter; base: string; sent: () => number; answer: (output: number) => void } {
    const open: ((response: Response) => void)[] = [];
    let sent = 0;
    const meter = new ProviderMeter("http://endpoint.invalid/v1", policy, () => { sent += 1; return new Promise((resolve) => { open.push(resolve); }); });
    meters.push(meter);
    return { meter, base: meter.start(), sent: () => sent, answer: (output) => open.shift()!(Response.json({ id: "c", model: "asked",
      choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 0, completion_tokens: output, total_tokens: output } })) };
  }
  const post = (base: string, limit?: number): Promise<Response> => fetch(`${base}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "asked", messages: [{ role: "user", content: "hi" }], ...(limit === undefined ? {} : { max_tokens: limit }) }) });

  test("a third parallel request waits behind two whose reservations reach the limit, and is refused when they are charged", async () => {
    const h = held(budget(0.15));
    const first = post(h.base, 1000), second = post(h.base, 1000);
    await pause(100);
    const third = post(h.base, 1000);
    await pause(200);
    // Each request in flight reserves a little over 0.1 USD: the third would let the run reach 0.15.
    expect(h.sent()).toBe(2);
    h.answer(1000); h.answer(1000);
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    const refused = await third;
    expect(refused.status).toBe(400);
    expect((await refused.json() as Json).error.code).toBe("codemux_spend_limit");
    expect(h.sent()).toBe(2);
    const summary = await h.meter.finish();
    expect(summary.stop).toBe("budget-limit");
    expect(summary.spentUsd).toBeCloseTo(0.2, 12);
  });

  test("a waiting request is sent once the requests in flight settled below the limit", async () => {
    const h = held(budget(0.15));
    const first = post(h.base, 1000);
    await pause(100);
    const second = post(h.base, 1000), third = post(h.base, 1000);
    await pause(200);
    expect(h.sent()).toBe(2);
    // Both cost far less than they reserved, so the third has room.
    h.answer(10); h.answer(10);
    await first; await second;
    await pause(200);
    expect(h.sent()).toBe(3);
    h.answer(10);
    expect((await third).status).toBe(200);
    expect((await h.meter.finish()).stop).toBeNull();
  });

  test("requests that state no output limit go one at a time until a charge is known, then reserve the largest charge", async () => {
    const h = held(budget(0.2));
    const first = post(h.base), second = post(h.base), third = post(h.base);
    await pause(200);
    expect(h.sent()).toBe(1);
    h.answer(1000);
    await first;
    await pause(200);
    // 0.1 is charged, and the second request reserves the largest charge, 0.1: the third would let the run reach 0.2.
    expect(h.sent()).toBe(2);
    h.answer(10);
    await second;
    await pause(200);
    expect(h.sent()).toBe(3);
    h.answer(10);
    expect((await third).status).toBe(200);
    expect((await h.meter.finish()).stop).toBeNull();
  });

  test("a request alone is sent whenever the limit is not reached, whatever it reserves", async () => {
    const h = held(budget(0.01));
    const only = post(h.base, 100_000);
    await pause(100);
    expect(h.sent()).toBe(1);
    h.answer(1);
    expect((await only).status).toBe(200);
  });

  test("the reservation is the prompt estimate and the stated output limit at the request's price", () => {
    const policy = budget(1);
    expect(statedOutputLimit("openai-chat", { max_tokens: 500, max_completion_tokens: 200 })).toBe(200);
    expect(statedOutputLimit("anthropic", { max_tokens: 64 })).toBe(64);
    expect(statedOutputLimit("openai-responses", { max_output_tokens: 32 })).toBe(32);
    expect(statedOutputLimit("gemini", { generationConfig: { maxOutputTokens: 16 } })).toBe(16);
    expect(statedOutputLimit("openai-chat", {})).toBeNull();
    // 300 bytes at 3 bytes per token: 100 prompt tokens, and 1000 output tokens.
    expect(requestReservation(policy, "openai-chat", { max_tokens: 1000 }, "asked", 300, 3)()).toBeCloseTo(0.11, 12);
    expect(requestReservation(policy, "openai-chat", {}, "asked", 300, 3)()).toBeNull();
    expect(requestReservation({ budget: { limitUsd: 1, price: () => null } }, "openai-chat", { max_tokens: 1000 }, "asked", 300, 3)()).toBeNull();
    const reservations = new SpendReservations();
    const a = {}, b = {};
    expect(reservations.admits(0, 1)).toBe(true);
    reservations.hold(a, () => null);
    expect(reservations.admits(0, 1)).toBe(false);
    reservations.release(a, 0.4);
    reservations.hold(b, () => null);
    expect(reservations.admits(0.4, 1)).toBe(true);
    expect(reservations.admits(0.6, 1)).toBe(false);
  });
});

describe("4: a failed connection the harness retries", () => {
  const refusedConnection = (): Response => { throw new Error("connection refused"); };

  test("aider's retry of a first request that failed to connect completes the experiment run", async () => {
    await aiderRun([refusedConnection, () => completion(said("answer"))], async (h) => {
      const failed = await h.ask();
      expect(failed.status).toBe(502);
      expect((await failed.json() as Json).error.message).toContain("connection refused");
      expect((await h.ask()).status).toBe(200);
      expect(h.experiment.loop.failureError).toBeNull();
      await h.experiment.complete();
    });
  });

  test("an error of the tool source is still the loop's failure", async () => {
    const source: LoopToolSource = { tools: async () => { throw new Error("no inventory"); }, call: async () => "unused" };
    const loop = new ChatToolLoop("https://endpoint.invalid/v1", source, { send: async () => completion(said("x")) });
    try {
      const response = await fetch(`${loop.start()}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) });
      expect(response.status).toBe(502);
      expect(loop.failureError?.message).toBe("no inventory");
    } finally { await loop.stop(); }
  });

  test("a GET of the model listing is sent again after a failed connection and after a 503", async () => {
    const answers: (() => Response)[] = [refusedConnection, () => new Response("busy", { status: 503 }), () => Response.json({ data: [{ id: "m" }] })];
    let sent = 0;
    const loop = new ChatToolLoop("https://endpoint.invalid/v1", { tools: async () => [], call: async () => "unused" },
      { retryDelaysMs: [1, 1], send: async () => { sent += 1; return answers.shift()!(); } });
    try {
      const response = await fetch(`${loop.start()}/models`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ data: [{ id: "m" }] });
      expect(sent).toBe(3);
      expect(loop.failureError).toBeNull();
    } finally { await loop.stop(); }
  });

  test("a model listing that never connects is answered 502 and is not the loop's failure", async () => {
    let sent = 0;
    const loop = new ChatToolLoop("https://endpoint.invalid/v1", { tools: async () => [], call: async () => "unused" },
      { retryDelaysMs: [1], send: async () => { sent += 1; return refusedConnection(); } });
    try {
      expect((await fetch(`${loop.start()}/models`)).status).toBe(502);
      expect(sent).toBe(2);
      expect(loop.failureError).toBeNull();
    } finally { await loop.stop(); }
  });
});
