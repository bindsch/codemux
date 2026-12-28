/** Review 25: the harness closes a tool-loop request after its tools ran
 * and sends the same conversation again. The retry ran the same tool
 * calls a second time. The loop now refuses it and fails the run; a
 * different conversation (a session's next turn) still goes through.
 * A stubbed endpoint and tool source; no network, no harness. */
import { expect, test } from "bun:test";
import { ChatToolLoop, type LoopToolSource } from "../src/tool-loop/chat-loop.js";

type Json = Record<string, any>;
const TOOL_CALL = { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }] };
const completion = (message: Json): Response => Response.json({ id: "c", created: 1, model: "served", choices: [{ index: 0, message, finish_reason: "stop" }] });

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let waited = 0; !condition(); waited += 5) {
    if (waited > 10_000) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("review 25: the same conversation sent again after a request closed past its tools runs no tool twice", async () => {
  let toolRuns = 0;
  let sends = 0;
  let release = (): void => {};
  // The signal the loop gave the first tool call: it aborts when the loop has read the harness's close.
  let told: AbortSignal | undefined;
  // The first tool call ends only when the test lets it, as a slow browser call does.
  const source: LoopToolSource = { tools: async () => [{ name: "lookup", parameters: { type: "object" } }], call: (_name, _arguments, _id, signal) => {
    toolRuns += 1;
    if (toolRuns === 1) told = signal;
    return toolRuns === 1 ? new Promise((resolve) => { release = () => resolve("late"); }) : Promise.resolve("result");
  } };
  // A conversation that ends in a tool result gets the answer; any other gets a tool call.
  const loop = new ChatToolLoop("https://endpoint.invalid/v1", source, { retryDelaysMs: [1], send: async (upstream) => {
    sends += 1;
    const messages = ((await upstream.json()) as Json).messages as Json[];
    return completion(messages.at(-1)?.role === "tool" ? { role: "assistant", content: "done" } : TOOL_CALL);
  } });
  const url = loop.start();
  const ask = (content: string, signal?: AbortSignal) => fetch(`${url}/chat/completions`, { method: "POST", signal,
    headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", messages: [{ role: "user", content }] }) });
  try {
    const client = new AbortController();
    const first = ask("hi", client.signal).catch((error: unknown) => error);
    await until(() => toolRuns === 1, "the first tool call");
    client.abort();
    await first;
    // The tool ends only after the loop has read the close. The client's fetch rejects before the
    // listener reads it; a tool that ended in between got its answer sent as to an open request.
    await until(() => told?.aborted === true, "the loop to read the close");
    release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Closing alone is not a failure: an interrupted session turn does it.
    expect(loop.failureError).toBeNull();
    const next = await ask("another turn");
    expect(next.status).toBe(200);
    expect(toolRuns).toBe(2);
    expect(loop.failureError).toBeNull();
    // The retry of the closed conversation is refused, and no tool runs again.
    const sent = sends;
    const retry = await ask("hi");
    expect(retry.status).toBe(502);
    expect(((await retry.json()) as Json).error.code).toBe("codemux_tool_loop_failed");
    expect(toolRuns).toBe(2);
    expect(sends).toBe(sent);
    expect(loop.failureError?.message).toContain("sent the same conversation again");
    expect(loop.toolsRanFailure).not.toBeNull();
    // After the kept failure nothing more is sent.
    expect((await ask("a third turn")).status).toBe(502);
    expect(sends).toBe(sent);
  } finally { await loop.stop(); }
});
