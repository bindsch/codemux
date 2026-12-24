/** Review 24: a tool-loop request that failed after its tools ran was
 * returned to the harness without being kept as the loop's failure, so
 * the harness retried, the tools ran a second time, and Aider's result
 * said success. The loop now keeps every such failure, refuses every
 * later chat request, and Aider's result honors the kept failure. A
 * stubbed endpoint and tool source; no network, no harness. */
import { expect, spyOn, test } from "bun:test";
import { withAiderToolLoopFailure } from "../src/aider-tools.js";
import { ChatToolLoop, type LoopToolSource } from "../src/tool-loop/chat-loop.js";

type Json = Record<string, any>;
const TOOL_CALL = { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }] };
const completion = (message: Json): Response => Response.json({ id: "c", created: 1, model: "served", choices: [{ index: 0, message, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
const done = (): Response => completion({ role: "assistant", content: "done" });

function rig(answers: Array<() => Response | Promise<Response>>, options: Json = {}) {
  let toolRuns = 0;
  const source: LoopToolSource = { tools: async () => [{ name: "lookup", parameters: { type: "object" } }], call: async () => { toolRuns += 1; return "result"; } };
  const loop = new ChatToolLoop("https://endpoint.invalid/v1", source, { retryDelaysMs: [1], ...options, send: async () => answers.shift()!() });
  const url = loop.start();
  const ask = () => fetch(`${url}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) });
  return { loop, ask, toolRuns: () => toolRuns };
}

/** Each case: the endpoint's answers after the tool call, and the status the harness gets. */
const AFTER_TOOLS: Array<{ name: string; answers: Array<() => Response | Promise<Response>>; status: number; options?: Json }> = [
  { name: "a 5xx that outlasts the retries", answers: [() => new Response("a", { status: 500 }), () => new Response("b", { status: 500 })], status: 500 },
  { name: "a 429 that outlasts the retries", answers: [() => new Response("a", { status: 429 }), () => new Response("b", { status: 429 })], status: 429 },
  { name: "a 4xx that is not retried", answers: [() => new Response("no", { status: 400 })], status: 400 },
  { name: "an answer that is not JSON", answers: [() => new Response("<html>", { status: 200 })], status: 502 },
  { name: "an answer without a choice", answers: [() => Response.json({ error: { message: "overloaded" } })], status: 502 },
  { name: "a connection that fails through the retries", answers: [() => { throw new Error("reset"); }, () => { throw new Error("reset"); }], status: 502 },
  { name: "the round limit", answers: [], status: 400, options: { maxRounds: 1 } },
];

for (const row of AFTER_TOOLS) {
  test(`after a tool ran, ${row.name} is kept as the loop's failure and the harness's retry runs no tool again`, async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    // The answers a retry would get if it were sent: a new tool call, then success.
    const h = rig([() => completion(TOOL_CALL), ...row.answers, () => completion(TOOL_CALL), done, done], row.options);
    try {
      const first = await h.ask();
      expect(first.status).toBe(row.status);
      await first.text();
      expect(h.loop.failureError).not.toBeNull();
      expect(h.loop.toolsRanFailure).not.toBeNull();
      expect(h.toolRuns()).toBe(1);
      const sent = h.loop.modelRequests;
      // The harness asks again, as Aider does after an error.
      const retry = await h.ask();
      expect(retry.status).toBe(502);
      expect(((await retry.json()) as Json).error.code).toBe("codemux_tool_loop_failed");
      expect(h.toolRuns()).toBe(1);
      expect(h.loop.modelRequests).toBe(sent);
    } finally { await h.loop.stop(); errors.mockRestore(); }
  });
}

test("a failure before any tool ran is still the harness's to retry", async () => {
  const h = rig([() => new Response("busy", { status: 500 }), () => completion(TOOL_CALL), done]);
  try {
    expect((await h.ask()).status).toBe(500);
    expect(h.loop.failureError).toBeNull();
    expect(h.loop.toolsRanFailure).toBeNull();
    const retry = await h.ask();
    expect(retry.status).toBe(200);
    expect(h.toolRuns()).toBe(1);
    expect(h.loop.failureError).toBeNull();
  } finally { await h.loop.stop(); }
});

test("Aider's result fails on a kept tool-loop failure, whatever the process exited with", () => {
  const ok = { success: true, exitCode: 0, stdout: "answer", stderr: "" };
  const failed = withAiderToolLoopFailure(ok, { aiderPlaywright: { loop: { toolsRanFailure: new Error("the tool loop answered HTTP 500 to a request whose tools had already run") } } } as never);
  expect(failed.success).toBe(false);
  expect(failed.exitCode).toBe(1);
  expect(failed.stderr).toContain("codemux tool loop: the tool loop answered HTTP 500");
  // A nonzero exit code is kept; no failure changes nothing.
  expect(withAiderToolLoopFailure({ ...ok, exitCode: 3 }, { aiderPlaywright: { loop: { toolsRanFailure: new Error("x") } } } as never).exitCode).toBe(3);
  expect(withAiderToolLoopFailure(ok, { aiderPlaywright: { loop: { toolsRanFailure: null } } } as never)).toBe(ok);
  expect(withAiderToolLoopFailure(ok, undefined)).toBe(ok);
});
