import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AiderPlaywrightTools } from "../src/aider-playwright.js";
import { addUsage, ChatToolLoop, type LoopToolSource } from "../src/tool-loop/chat-loop.js";
import { McpStdioClient } from "../src/tool-loop/mcp-stdio.js";

type Json = Record<string, any>;

const TOOLS = [{ name: "lookup", parameters: { type: "object", properties: {} } }];
const call = (id: string): Json => ({ id, type: "function", function: { name: "lookup", arguments: "{}" } });

function completion(message: Json, usage?: Json): Response {
  return Response.json({ id: "c1", created: 1, model: "served-1", choices: [{ index: 0, message, finish_reason: "stop" }], ...(usage === undefined ? {} : { usage }) });
}

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let waited = 0; !condition(); waited += 5) {
    if (waited > 10_000) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("ChatToolLoop cancellation", () => {
  test("a request the harness closed runs no later tool call, and the running call is told", async () => {
    const started: string[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    let release = (): void => {};
    const source: LoopToolSource = {
      tools: async () => TOOLS,
      call: (_name, _raw, callId, signal) => {
        started.push(callId);
        signals.push(signal);
        // The first call ends only when the test lets it, as a slow browser call does.
        return callId === "call_1" ? new Promise((resolve) => { release = () => resolve("late"); }) : Promise.resolve("ran");
      },
    };
    let modelRequests = 0;
    const loop = new ChatToolLoop("https://endpoint.invalid/v1", source, { send: async () => {
      modelRequests++;
      return completion({ role: "assistant", content: null, tool_calls: [call("call_1"), call("call_2")] });
    } });
    try {
      const client = new AbortController();
      const asked = fetch(`${loop.start()}/chat/completions`, { method: "POST", signal: client.signal,
        body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) }).catch((error: unknown) => error);
      await until(() => started.length === 1, "the first tool call");
      client.abort();
      await asked;
      await until(() => signals[0]?.aborted === true, "the running call's signal");
      release();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(started).toEqual(["call_1"]);
      expect(modelRequests).toBe(1);
      // A cancelled request is not a failure of the loop: a session's next turn uses it again.
      expect(loop.failureError).toBeNull();
    } finally { await loop.stop(); }
  });

  test("the stdio client sends the server a cancellation for the running call", async () => {
    const parent = join(process.cwd(), "scratch", "fix", "tool-loop-cancel");
    mkdirSync(parent, { recursive: true });
    const dir = mkdtempSync(join(parent, "run-"));
    const log = join(dir, "cancelled.log");
    writeFileSync(log, "");
    const env = { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), MCP_HANG_LOG: log };
    const client = new McpStdioClient([process.execPath, join(import.meta.dir, "fixtures", "mcp-hang.ts")], env, process.cwd());
    try {
      const abort = new AbortController();
      // The Playwright source passes the loop's signal on to the client.
      // The fixture's one tool stands for the browser's (review 22: an inventory without a required tool fails).
      const tools = new AiderPlaywrightTools({ cwd: process.cwd(), autonomy: "low", sandbox: {}, env: {}, headless: true, client, requiredTools: ["wait"],
        socketDir: { path: "/nonexistent/cmx-pw-test", create: () => {}, finalize: () => {} } });
      await tools.tools();
      const running = tools.call("wait", "{}", "call_1", abort.signal);
      abort.abort();
      expect(await running).toBe("Error: the tool call was cancelled");
      await until(() => readFileSync(log, "utf8").trim() !== "", "the cancellation notice");
      // initialize is request 1, tools/list request 2, the call request 3.
      expect(readFileSync(log, "utf8").trim()).toBe("3");
      await expect(client.callTool("wait", {}, abort.signal)).rejects.toThrow("the tool call was cancelled");
    } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("ChatToolLoop usage", () => {
  test("nested token counts are summed across the loop's model requests", async () => {
    const answers = [
      completion({ role: "assistant", content: null, tool_calls: [call("call_1")] },
        { prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 1 }, service_tier: "default" }),
      completion({ role: "assistant", content: "done" },
        { prompt_tokens: 20, completion_tokens: 6, prompt_tokens_details: { cached_tokens: 3, audio_tokens: 1 }, completion_tokens_details: { reasoning_tokens: 2 }, service_tier: "default" }),
    ];
    const loop = new ChatToolLoop("https://endpoint.invalid/v1", { tools: async () => TOOLS, call: async () => "ok" }, { send: async () => answers.shift()! });
    try {
      const response = await fetch(`${loop.start()}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) });
      expect((await response.json() as Json).usage).toEqual({ prompt_tokens: 30, completion_tokens: 10,
        prompt_tokens_details: { cached_tokens: 5, audio_tokens: 1 }, completion_tokens_details: { reasoning_tokens: 3 }, service_tier: "default" });
    } finally { await loop.stop(); }
  });

  test("a response's own usage object is not changed by the sum, and a null detail object gives way to a later one", () => {
    const first = { prompt_tokens: 1, prompt_tokens_details: { cached_tokens: 1 } };
    const total = addUsage(addUsage(null, first), { prompt_tokens: 1, prompt_tokens_details: { cached_tokens: 1 } });
    expect(total).toEqual({ prompt_tokens: 2, prompt_tokens_details: { cached_tokens: 2 } });
    expect(first).toEqual({ prompt_tokens: 1, prompt_tokens_details: { cached_tokens: 1 } });
    expect(addUsage(addUsage(null, { completion_tokens_details: null }), { completion_tokens_details: { reasoning_tokens: 2 } }))
      .toEqual({ completion_tokens_details: { reasoning_tokens: 2 } });
  });
});

describe("ChatToolLoop redirects", () => {
  const redirect = (): Response => new Response(null, { status: 307, headers: { location: "https://elsewhere.invalid/v1/chat/completions" } });

  test("an upstream redirect is not passed on to the harness, on a model request or any other", async () => {
    const calls: string[] = [];
    const answers = [redirect, redirect, () => completion({ role: "assistant", content: null, tool_calls: [call("call_1")] }), redirect];
    const loop = new ChatToolLoop("https://endpoint.invalid/v1", { tools: async () => TOOLS, call: async (_name, _raw, id) => { calls.push(id); return "ok"; } },
      { send: async () => answers.shift()!() });
    try {
      const url = loop.start();
      const ask = () => fetch(`${url}/chat/completions`, { method: "POST", redirect: "manual", body: JSON.stringify({ model: "m", messages: [] }) });
      for (const response of [await ask(), await fetch(`${url}/models`, { redirect: "manual" }), await ask()]) {
        expect(response.status).toBe(502);
        expect(response.headers.get("location")).toBeNull();
        const error = (await response.json() as Json).error;
        expect(error.code).toBe("codemux_upstream_redirect");
        expect(error.message).toContain("answered 307 with a redirect to elsewhere.invalid");
      }
      expect(calls).toEqual(["call_1"]);
    } finally { await loop.stop(); }
  });
});
