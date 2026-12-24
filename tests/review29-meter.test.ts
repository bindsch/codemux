// Review 29, correctness findings 1-3 and 6-8: the provider meter, the
// experiment capture, the MCP line framing, the Kimi ACP reader and Goose's
// declared providers.
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settledChatResponse } from "../src/experiment-meter-capture.js";
import { KimiAcpEvidenceReader } from "../src/experiment-kimi-acp-reader.js";
import { ExperimentFailure } from "../src/experiment-records.js";
import { McpLineEncodingError, McpLineFrames } from "../src/mcp-line-frames.js";
import { gooseRoute } from "../src/own-route-goose.js";
import { applyOutputCap } from "../src/provider-meter/policy.js";
import { ProviderMeter } from "../src/provider-meter/proxy.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-review29-meter-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

const encoder = new TextEncoder();
const FIRST = 'data: {"id":"a","model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"}}]}\n\n';
const LAST = 'data: {"id":"a","model":"m","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":7,"total_tokens":12}}\n\ndata: [DONE]\n\n';

/** An endpoint that, like fetch, fails the response body once the request's signal aborts. */
function endpoint(seen: { signals: AbortSignal[] }): (request: Request) => Promise<Response> {
  return async (request) => {
    seen.signals.push(request.signal);
    let step = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (step > 0) await new Promise((resolve) => setTimeout(resolve, 60));
        if (request.signal.aborted) { controller.error(new DOMException("The operation was aborted.", "AbortError")); return; }
        if (step === 0) controller.enqueue(encoder.encode(FIRST));
        else if (step === 1) controller.enqueue(encoder.encode(LAST));
        else controller.close();
        step += 1;
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  };
}

test("a caller that disconnects mid-stream does not abort the upstream request, so its usage is still read", async () => {
  const seen = { signals: [] as AbortSignal[] };
  const meter = new ProviderMeter("https://provider.invalid/v1", {}, endpoint(seen));
  let finished = false;
  cleanups.push(() => (finished ? undefined : meter.finish(50)));
  const base = meter.start();
  const handle = (meter as unknown as { handle(request: Request): Promise<Response> }).handle.bind(meter);
  const caller = new AbortController();
  const response = await handle(new Request(`${base}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }), signal: caller.signal }));
  const reader = response.body!.getReader();
  await reader.read();
  // The harness interrupts the turn: its connection closes.
  caller.abort();
  await reader.cancel().catch(() => undefined);
  expect(seen.signals[0]!.aborted).toBe(false);
  const summary = await meter.finish(2000);
  finished = true;
  expect(summary.records).toHaveLength(1);
  expect(summary.records[0]!.complete).toBe(true);
  expect(summary.records[0]!.usage).toMatchObject({ input: 5, output: 7 });
  // The meter's own end stops what is still open upstream.
  expect(seen.signals[0]!.aborted).toBe(true);
});

test("a negative output limit is replaced by the cap on every wire, and a smaller one is kept", () => {
  for (const value of [-1, -2]) {
    const ollama = { options: { num_predict: value } };
    expect(applyOutputCap("ollama", ollama, 100)).toBe(true);
    expect(ollama.options.num_predict).toBe(100);
  }
  const cases: Array<[Parameters<typeof applyOutputCap>[0], Record<string, unknown>, () => unknown]> = [];
  const chat = { messages: [], max_tokens: -1 }; cases.push(["openai-chat", chat, () => chat.max_tokens]);
  const completion = { messages: [], max_completion_tokens: -1 }; cases.push(["openai-chat", completion, () => completion.max_completion_tokens]);
  const responses = { input: "x", max_output_tokens: -1 }; cases.push(["openai-responses", responses, () => responses.max_output_tokens]);
  const anthropic = { messages: [], max_tokens: -5 }; cases.push(["anthropic", anthropic, () => anthropic.max_tokens]);
  const cohere = { messages: [], max_tokens: -1 }; cases.push(["cohere", cohere, () => cohere.max_tokens]);
  const gemini = { contents: [], generationConfig: { maxOutputTokens: -1 } }; cases.push(["gemini", gemini, () => gemini.generationConfig.maxOutputTokens]);
  for (const [wire, body, read] of cases) {
    expect(applyOutputCap(wire, body, 100)).toBe(true);
    expect(read()).toBe(100);
  }
  const small = { options: { num_predict: 40 } };
  expect(applyOutputCap("ollama", small, 100)).toBe(false);
  expect(small.options.num_predict).toBe(40);
});

test("a streamed tool-call part that is not an object leaves the response unsettled and does not throw", () => {
  for (const part of ["null", "7", '"x"']) {
    const text = `data: {"id":"a","model":"m","choices":[{"index":0,"delta":{"tool_calls":[${part}]}}]}\n\ndata: [DONE]\n\n`;
    expect(settledChatResponse(text, "text/event-stream")).toBeNull();
  }
  const good = 'data: {"id":"a","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"f","arguments":"{}"}}]}}]}\n\ndata: [DONE]\n\n';
  expect(settledChatResponse(good, "text/event-stream")?.choices[0].message.tool_calls[0].id).toBe("c1");
});

test("the line framer hands out a last message that came without a newline", () => {
  const frames = new McpLineFrames();
  expect(frames.push(Buffer.from('{"id":1}\n{"id":2}'))).toEqual(['{"id":1}']);
  expect(frames.end()).toBe('{"id":2}');
  expect(frames.end()).toBeNull();
  const blank = new McpLineFrames();
  blank.push(Buffer.from("  \r"));
  expect(blank.end()).toBeNull();
  const bad = new McpLineFrames();
  bad.push(Buffer.from([0x7b, 0xff]));
  expect(() => bad.end()).toThrow(McpLineEncodingError);
});

test("the tool filter judges a server's last line without a newline: forwarded when valid, exit 1 when not JSON", async () => {
  const script = join(import.meta.dir, "..", "src", "mcp-tool-filter-main.ts");
  const run = async (print: string): Promise<{ code: number; out: string }> => {
    const child = Bun.spawn([process.execPath, script, "--deny-name", "x", "--", process.execPath, "-e", `process.stdout.write(${JSON.stringify(print)})`],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    child.stdin.end();
    const out = await new Response(child.stdout).text();
    return { code: await child.exited, out };
  };
  const valid = await run('{"jsonrpc":"2.0","id":1,"result":{}}');
  expect(valid.out).toBe('{"jsonrpc":"2.0","id":1,"result":{}}\n');
  expect(valid.code).toBe(0);
  const invalid = await run("not json");
  expect(invalid.out).toBe("");
  expect(invalid.code).toBe(1);
});

test("the Kimi ACP reader refuses a line that is no JSON-RPC message as a protocol failure", () => {
  for (const value of [null, 7, "text", []]) {
    const reader = new KimiAcpEvidenceReader();
    let thrown: unknown;
    try { reader.accept(value as never); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(ExperimentFailure);
    expect((thrown as Error).message).toContain("not a JSON-RPC message");
  }
});

test("a declared Goose provider's placeholder is filled from the environment the run passes, before config.yaml", () => {
  const home = join(root, "goose-home");
  mkdirSync(join(home, ".config", "goose", "custom_providers"), { recursive: true });
  writeFileSync(join(home, ".config", "goose", "config.yaml"), "GOOSE_PROVIDER: lmstudio\nLMSTUDIO_HOST: http://127.0.0.1:8001\n");
  const env = { HOME: home, PATH: "", LMSTUDIO_HOST: "http://127.0.0.1:9002" };
  expect(gooseRoute({ agent: "goose", prompt: "hi", passthroughEnv: ["LMSTUDIO_HOST"] }, env)).toEqual({ upstream: "http://127.0.0.1:9002/v1" });
  // A variable the run does not pass never reaches Goose, so the file's value stands.
  expect(gooseRoute({ agent: "goose", prompt: "hi" }, env)).toEqual({ upstream: "http://127.0.0.1:8001/v1" });
});
