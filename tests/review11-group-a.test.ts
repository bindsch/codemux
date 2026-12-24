// Regression tests for the review of 2026-12-11, group A: the tool loop,
// Aider's tool server, the provider meter, completion accounting, the
// experiment capture and the stdin FIFO. No harness and no model starts.
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AiderAdapter } from "../src/adapters/aider.js";
import * as aiderPlaywright from "../src/aider-playwright.js";
import { ResponseAccounting } from "../src/complete/response-accounting.js";
import { ALLOWED_CREDENTIAL_ENV } from "../src/environment.js";
import { settledChatResponse } from "../src/experiment-meter-capture.js";
import * as mcp from "../src/mcp.js";
import * as stdinFifo from "../src/process-stdin-fifo.js";
import { readResponse } from "../src/provider-meter/wire.js";
import * as chatLoop from "../src/tool-loop/chat-loop.js";
import { McpStdioClient } from "../src/tool-loop/mcp-stdio.js";
import { upstreamFor } from "./helpers/complete-fakes.js";

type Json = Record<string, any>;

// Namespace imports: a test of a function that a tree lacks then fails by
// itself, and the other tests of this file still run.
const { ChatToolLoop } = chatLoop;

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review11-a-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const late = <T>(ms: number, value: T): Promise<T> => new Promise((resolve) => setTimeout(() => resolve(value), ms));

function chunked(parts: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({ pull(controller) {
    const part = parts.shift();
    if (part === undefined) controller.close(); else controller.enqueue(encoder.encode(part));
  } });
}

describe("A1: the stdio MCP client after its server exits", () => {
  test("a request made after the exit is rejected at once with the exit as the cause", async () => {
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const client = new McpStdioClient([process.execPath, join(import.meta.dir, "fixtures", "mcp-exit.ts")], env, process.cwd());
    try {
      await client.start();
      // The server exits on this request: it was pending, and is rejected by the exit.
      await expect(client.listTools()).rejects.toThrow("the tool server exited (3)");
      // Nothing can answer these: without a recorded exit they would wait forever.
      const second = await Promise.race([client.listTools().then(() => "answered", (error: Error) => error.message), late(3000, "pending")]);
      expect(second).toContain("the tool server exited (3)");
      const call = await Promise.race([client.callTool("any", {}).then(() => "answered", (error: Error) => error.message), late(3000, "pending")]);
      expect(call).toContain("the tool server exited (3)");
    } finally { await client.close(); }
  });
});

describe("A2: the environment of a tool server codemux starts itself", () => {
  const secrets = { operator: "sk-operator-real", override: "sk-override", passed: "passed-through-secret" };

  test.each(["run", "session"] as const)("an aider %s gives the Playwright server no credential name and no --pass-env name", (path) => {
    const home = mkdtempSync(join(root, "home-"));
    const trusted = spyOn(mcp, "buildPlaywrightSandboxMcp").mockReturnValue({
      args: ["--mcp-config", JSON.stringify({ mcpServers: { playwright: { command: "/trusted/playwright", args: [] } } })],
      check: null,
    });
    const adapter = new AiderAdapter({
      HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin", HTTPS_PROXY: "http://proxy.invalid:3128",
      ...Object.fromEntries(ALLOWED_CREDENTIAL_ENV.aider.map((name) => [name, secrets.operator])),
      MY_TOKEN: secrets.passed,
      CODEMUX_AIDER_PROVIDER_BASE_URL: "https://endpoint.invalid/v1", CODEMUX_AIDER_PROVIDER_API_KEY: secrets.override,
      CODEMUX_AIDER_PROVIDER_MODEL: "m",
    }, home);
    const request = { agent: "aider" as const, prompt: "p", cwd: root, enablePlaywrightMcp: true, sandboxed: true,
      autonomy: "medium" as const, passthroughEnv: ["MY_TOKEN"] };
    const context = path === "run" ? adapter.prepareRun(request, undefined, {}, {}) : adapter.prepareSessionTools(request, {});
    try {
      const env = context.aiderPlaywright!.tools.serverEnvironment;
      for (const name of [...ALLOWED_CREDENTIAL_ENV.aider, "MY_TOKEN", "CODEMUX_AIDER_PROVIDER_API_KEY"]) expect(env[name]).toBeUndefined();
      for (const secret of Object.values(secrets)) expect(JSON.stringify(env)).not.toContain(secret);
      // What the server needs to start is kept.
      expect(env.PATH).toBe(process.env.PATH ?? "/usr/bin:/bin");
      expect(env.HTTPS_PROXY).toBe("http://proxy.invalid:3128");
    } finally {
      adapter.cleanupRunSync(context);
      trusted.mockRestore();
    }
  });

  test.each(Object.entries(ALLOWED_CREDENTIAL_ENV).filter(([, names]) => names.length > 0))(
    "the server environment drops the credential names of %s", (_agent, names) => {
      const env = aiderPlaywright.toolServerEnv({ PATH: "/usr/bin", ...Object.fromEntries(names.map((name) => [name, "secret"])) });
      expect(env).toEqual({ PATH: "/usr/bin" });
    });
});

describe("A3: a retry delay of the tool loop", () => {
  test("abortableDelay ends with the signal", async () => {
    expect(await chatLoop.abortableDelay(5, new AbortController().signal)).toBe(false);
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 10);
    const began = Date.now();
    expect(await chatLoop.abortableDelay(30_000, abort.signal)).toBe(true);
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(await chatLoop.abortableDelay(30_000, abort.signal)).toBe(true);
  });

  test("a request the harness closed during the delay is not sent again", async () => {
    let sends = 0;
    const loop = new ChatToolLoop("https://endpoint.invalid/v1",
      { tools: async () => [{ name: "lookup", parameters: { type: "object", properties: {} } }], call: async () => "ok" },
      { retryDelaysMs: [300], send: async () => {
        sends++;
        if (sends === 1) {
          return Response.json({ model: "m", choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null,
            tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }] } }] });
        }
        return sends === 2 ? new Response("busy", { status: 429 }) : Response.json({ model: "m", choices: [{ index: 0, message: { role: "assistant", content: "done" } }] });
      } });
    try {
      const client = new AbortController();
      const asked = fetch(`${loop.start()}/chat/completions`, { method: "POST", signal: client.signal,
        body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) }).catch((error: unknown) => error);
      for (let waited = 0; sends < 2; waited += 5) {
        if (waited > 10_000) throw new Error("timed out waiting for the refused request");
        await late(5, null);
      }
      client.abort();
      await asked;
      await late(900, null);
      expect(sends).toBe(2);
      expect(loop.failureError).toBeNull();
    } finally { await loop.stop(); }
  });
});

describe("A4: an event stream without a content type", () => {
  const event = { id: "c1", model: "served-1", choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } };
  const stream = `data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`;

  test.each([
    ["one chunk", [stream]],
    ["a first chunk of one byte", [stream.slice(0, 1), stream.slice(1)]],
    ["a first chunk that ends inside the field name", [stream.slice(0, 3), stream.slice(3)]],
    ["one byte per chunk", [...stream]],
    ["leading blank lines in their own chunk", ["\n\n", stream]],
  ])("is read as a stream when the transport delivers %s", async (_name, parts) => {
    const read = await readResponse(null, chunked([...parts]));
    expect(read.complete).toBe(true);
    expect(read.reading.servedModel).toBe("served-1");
    expect(read.reading.usage).toMatchObject({ input: 3, output: 2 });
  });

  test("a JSON body split after its first byte is still read whole", async () => {
    const body = JSON.stringify({ ...event, choices: [{ index: 0, message: { role: "assistant", content: "hi" } }] });
    const read = await readResponse(null, chunked([body.slice(0, 1), body.slice(1)]));
    expect(read.complete).toBe(true);
    expect(read.reading.servedModel).toBe("served-1");
  });
});

describe("A5: a last usage event that carries the charge alone", () => {
  const upstream = upstreamFor({ baseUrl: "http://127.0.0.1:1/v1" } as Parameters<typeof upstreamFor>[0], "openai", "openrouter");

  test("keeps the earlier complete counts, and the exact cost is known", () => {
    const accounting = new ResponseAccounting(upstream);
    accounting.observe({ model: "vendor/model", usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
    accounting.observe({ usage: { cost: 0.25 } });
    expect(accounting.usage).toMatchObject({ input: 100, output: 20, reportedCostUsd: 0.25 });
    expect(accounting.settlement("stop").costKnown).toBe(true);
  });

  test("without earlier counts the charge is the known cost of a completed response only", () => {
    const accounting = new ResponseAccounting(upstream);
    accounting.observe({ model: "vendor/model", usage: { cost: 0.25 } });
    expect(accounting.settlement("stop").costKnown).toBe(true);
    expect(accounting.settlement("stop", false).costKnown).toBe(false);
  });
});

describe("A6: mkfifo outside /usr/bin", () => {
  test("is found through PATH when no system path exists, and makes a working pipe", async () => {
    const onPath = Bun.which("mkfifo", { PATH: process.env.PATH ?? "" });
    expect(onPath).not.toBeNull();
    const found = stdinFifo.resolveMkfifo([join(root, "no-such-dir", "mkfifo")], process.env.PATH ?? "");
    expect(found).toBe(realpathSync(onPath!));
    const fifo = stdinFifo.openFifoStdin(root, found);
    const child = Bun.spawn([process.execPath, "--no-env-file", "--eval",
      "import { fstatSync } from 'node:fs'; console.log(fstatSync(0).isFIFO(), await Bun.stdin.text());"],
    { stdin: fifo.readFd, stdout: "pipe", env: { PATH: process.env.PATH ?? "" } });
    fifo.closeReadEnd();
    fifo.sink.write("prompt");
    await fifo.sink.end();
    expect((await new Response(child.stdout).text()).trim()).toBe("true prompt");
  });

  test("a system path is preferred, and no mkfifo anywhere is a clear error", () => {
    expect(stdinFifo.resolveMkfifo([process.execPath], "")).toBe(process.execPath);
    expect(() => stdinFifo.resolveMkfifo([join(root, "absent")], join(root, "empty-bin"))).toThrow("could not create the stdin pipe: no mkfifo in");
  });
});

describe("A7: a streamed experiment response without its [DONE] line", () => {
  const events = [
    { id: "c1", model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "par" } }] },
    { id: "c1", model: "m", choices: [{ index: 0, delta: { content: "tial" }, finish_reason: "stop" }] },
  ];
  const body = events.map((item) => `data: ${JSON.stringify(item)}\n\n`).join("");

  test("is not settled evidence", () => {
    expect(settledChatResponse(body, "text/event-stream")).toBeNull();
    expect(settledChatResponse(body, null)).toBeNull();
  });

  test("with the line it settles into one message", () => {
    const settled = settledChatResponse(`${body}data: [DONE]\n\n`, "text/event-stream") as Json;
    expect(settled.choices[0]).toEqual({ finish_reason: "stop", message: { role: "assistant", content: "partial" } });
  });
});
