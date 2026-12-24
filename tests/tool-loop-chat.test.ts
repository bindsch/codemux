import { describe, expect, spyOn, test } from "bun:test";
import { ChatToolLoop, completionAsStream, type LoopToolSource } from "../src/tool-loop/chat-loop.js";

type Json = Record<string, any>;

const TOOLS = [{ name: "lookup", description: "Looks a word up.", parameters: { type: "object", properties: { word: { type: "string" } } } }];

function source(calls: Json[] = []): LoopToolSource {
  return {
    tools: async () => TOOLS,
    call: async (name, rawArguments, callId) => { calls.push({ name, rawArguments, callId }); return `result of ${name}`; },
  };
}

function completion(message: Json, usage: Json = { prompt_tokens: 3, completion_tokens: 2 }): Response {
  return Response.json({ id: "c1", created: 1, model: "served-1", choices: [{ index: 0, message, finish_reason: "stop" }], usage });
}

const TOOL_CALL = { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{\"word\":\"a\"}" } }] };

/** Starts a loop whose endpoint answers come from `answers`, in order. */
function rig(answers: (() => Response)[], calls: Json[] = [], options: Json = {}) {
  const bodies: Json[] = [];
  const targets: string[] = [];
  const loop = new ChatToolLoop("https://endpoint.invalid/api/v4", source(calls), {
    ...options,
    send: async (request) => {
      targets.push(`${request.method} ${request.url}`);
      if (request.method === "POST") bodies.push(JSON.parse(await request.text()) as Json);
      return answers.shift()!();
    },
  });
  const url = loop.start();
  const ask = (body: Json) => fetch(`${url}/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer k" }, body: JSON.stringify(body) });
  return { loop, url, ask, bodies, targets };
}

describe("ChatToolLoop", () => {
  test("adds the tools, runs the model's calls and returns the final answer", async () => {
    const calls: Json[] = [];
    const h = rig([() => completion(TOOL_CALL), () => completion({ role: "assistant", content: "done" })], calls);
    try {
      const response = await h.ask({ model: "m", stream: false, messages: [{ role: "user", content: "hi" }] });
      const answer = await response.json() as Json;
      expect(answer.choices[0].message.content).toBe("done");
      // The usage of both model requests is summed.
      expect(answer.usage).toEqual({ prompt_tokens: 6, completion_tokens: 4 });
      expect(calls).toEqual([{ name: "lookup", rawArguments: "{\"word\":\"a\"}", callId: "call_1" }]);
      expect(h.targets).toEqual(["POST https://endpoint.invalid/api/v4/chat/completions", "POST https://endpoint.invalid/api/v4/chat/completions"]);
      expect(h.bodies[0]!.tools).toEqual([{ type: "function", function: TOOLS[0] }]);
      expect(h.bodies[0]!.stream).toBe(false);
      expect(h.bodies[1]!.messages.slice(1)).toEqual([TOOL_CALL, { role: "tool", tool_call_id: "call_1", content: "result of lookup" }]);
      expect(h.loop.servedModel).toBe("served-1");
      expect(h.loop.modelRequests).toBe(2);
    } finally { await h.loop.stop(); }
  });

  test("answers as a stream when the harness asked for one", async () => {
    const h = rig([() => completion({ role: "assistant", content: "streamed" })]);
    try {
      const response = await h.ask({ model: "m", stream: true, stream_options: { include_usage: true }, messages: [] });
      expect(response.headers.get("content-type")).toBe("text/event-stream");
      const text = await response.text();
      expect(text).toContain("\"content\":\"streamed\"");
      expect(text.endsWith("data: [DONE]\n\n")).toBe(true);
      expect(h.bodies[0]!.stream).toBe(false);
      expect(h.bodies[0]!.stream_options).toBeUndefined();
    } finally { await h.loop.stop(); }
    expect(completionAsStream({ id: "x", model: "m", choices: [{ message: { content: "a" }, finish_reason: "length" }] })).toContain("\"finish_reason\":\"length\"");
  });

  test("refuses a request that brings tools of its own, and a path outside its gate", async () => {
    const h = rig([]);
    try {
      const response = await h.ask({ model: "m", messages: [], tools: [{ type: "function", function: { name: "own" } }] });
      expect(response.status).toBe(400);
      expect((await response.json() as Json).error.code).toBe("codemux_harness_tools");
      const port = new URL(h.url).port;
      expect((await fetch(`http://127.0.0.1:${port}/api/v4/chat/completions`, { method: "POST", body: "{}" })).status).toBe(404);
      expect(h.targets).toEqual([]);
    } finally { await h.loop.stop(); }
  });

  test("forwards every other request unchanged", async () => {
    const h = rig([() => Response.json({ data: [{ id: "m" }] })]);
    try {
      const response = await fetch(`${h.url}/models?x=1`);
      expect(await response.json()).toEqual({ data: [{ id: "m" }] });
      expect(h.targets).toEqual(["GET https://endpoint.invalid/api/v4/models?x=1"]);
    } finally { await h.loop.stop(); }
  });

  test("sends a request that carries tool results again after 429, so the tools run once", async () => {
    const calls: Json[] = [];
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const h = rig([() => completion(TOOL_CALL), () => new Response("slow down", { status: 429 }), () => new Response("busy", { status: 503 }),
      () => completion({ role: "assistant", content: "after retry" })], calls, { retryDelaysMs: [1, 1] });
    try {
      const answer = await (await h.ask({ model: "m", messages: [] })).json() as Json;
      expect(answer.choices[0].message.content).toBe("after retry");
      expect(calls).toHaveLength(1);
      expect(h.loop.modelRequests).toBe(4);
      expect(h.bodies[2]).toEqual(h.bodies[1]!);
    } finally { await h.loop.stop(); errors.mockRestore(); }
  });

  test("returns the endpoint's error when the first request fails or the retries run out", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const first = rig([() => new Response("slow down", { status: 429 })], [], { retryDelaysMs: [1] });
    const spent = rig([() => completion(TOOL_CALL), () => new Response("a", { status: 429 }), () => new Response("b", { status: 429 })], [], { retryDelaysMs: [1] });
    try {
      // The harness has seen no tool result yet, so its own retry is safe.
      expect((await first.ask({ model: "m", messages: [] })).status).toBe(429);
      expect(first.loop.modelRequests).toBe(1);
      expect((await spent.ask({ model: "m", messages: [] })).status).toBe(429);
      expect(spent.loop.modelRequests).toBe(3);
      expect(errors.mock.calls.flat().join("\n")).toContain("the endpoint answered 429 to a request that carries tool results");
    } finally { await first.loop.stop(); await spent.loop.stop(); errors.mockRestore(); }
  });

  test("stops a model that never answers without a tool call", async () => {
    const h = rig([() => completion(TOOL_CALL), () => completion(TOOL_CALL)], [], { maxRounds: 2 });
    try {
      const response = await h.ask({ model: "m", messages: [] });
      expect(response.status).toBe(400);
      expect((await response.json() as Json).error.code).toBe("codemux_tool_loop_limit");
    } finally { await h.loop.stop(); }
  });
});
