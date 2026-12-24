/** Review 22, the tool loop (src/tool-loop). No harness and no endpoint
 * is started: the endpoint is an injected sender, and the MCP servers are
 * local fixtures.
 * - C1: a 2xx completion whose message says nothing, or whose choice has
 *   no finish reason, is an upstream error (502), never an empty answer.
 * - C2: a tools/list result without a tool list is an error, never an
 *   empty inventory; an inventory without a tool the caller requires
 *   fails by name.
 * - E12: every outcome of a write to the server's input is read, and a
 *   request whose reply never comes ends after its wait.
 * - E5: the loop forwards only what the provider meter would: a path
 *   under the endpoint's base path, a chat-completions POST or a GET of
 *   the model listing. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { AiderPlaywrightTools, type AiderPlaywrightOptions } from "../src/aider-playwright.js";
import { ChatToolLoop, type LoopToolSource } from "../src/tool-loop/chat-loop.js";
import { malformedToolPage, McpStdioClient, writeLine } from "../src/tool-loop/mcp-stdio.js";
import { completionFailure } from "../src/tool-loop/provider-answer.js";

type Json = Record<string, any>;

const NO_TOOLS: LoopToolSource = { tools: async () => [], call: async () => "unused" };
const ownEnv = (): Record<string, string> => Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));

function rig(base: string, answer: () => Response) {
  const forwarded: { method: string; url: string; authorization: string | null }[] = [];
  const loop = new ChatToolLoop(base, NO_TOOLS, { send: async (request) => {
    forwarded.push({ method: request.method, url: request.url, authorization: request.headers.get("authorization") });
    return answer();
  } });
  const url = loop.start();
  // The listener's origin and the run's gate, without the endpoint's own path.
  const gate = /^http:\/\/[^/]+\/cmx-[0-9a-f]+/.exec(url)![0];
  const send = (path: string, method = "GET", body?: Json) => fetch(`${gate}${path}`, { method, headers: { authorization: "Bearer real-key", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { loop, send, forwarded };
}

describe("C1: a completion that says nothing is an upstream error", () => {
  test.each([
    ["an empty message", { choices: [{ message: {}, finish_reason: "stop" }] }, "no content, no refusal and no tool calls"],
    ["a null content alone", { choices: [{ message: { role: "assistant", content: null }, finish_reason: "stop" }] }, "no content, no refusal and no tool calls"],
    ["an empty tool call list", { choices: [{ message: { content: null, tool_calls: [] }, finish_reason: "tool_calls" }] }, "no content, no refusal and no tool calls"],
    ["tool calls that are not a list", { choices: [{ message: { content: "x", tool_calls: "run" }, finish_reason: "stop" }] }, "tool calls that are not a list"],
    ["no finish reason", { choices: [{ message: { role: "assistant", content: "text" } }] }, "no finish reason"],
    ["a null finish reason", { choices: [{ message: { role: "assistant", content: "text" }, finish_reason: null }] }, "no finish reason"],
  ])("%s", (_name, body, why) => {
    expect(completionFailure(body)).toContain(why);
  });

  test("text, a refusal and tool calls are each an answer", () => {
    expect(completionFailure({ choices: [{ message: { role: "assistant", content: "" }, finish_reason: "stop" }] })).toBeNull();
    expect(completionFailure({ choices: [{ message: { content: null, refusal: "no" }, finish_reason: "stop" }] })).toBeNull();
    expect(completionFailure({ choices: [{ message: { content: null, tool_calls: [{ id: "c", type: "function", function: { name: "f", arguments: "{}" } }] }, finish_reason: "tool_calls" }] })).toBeNull();
  });

  test.each([[false], [true]])("the loop answers 502 and invents no content and no finish reason (stream: %s)", async (stream) => {
    const h = rig("https://endpoint.invalid/v1", () => Response.json({ id: "x", model: "m", choices: [{ message: {} }] }));
    try {
      const response = await h.send("/v1/chat/completions", "POST", { model: "m", stream, messages: [{ role: "user", content: "hi" }] });
      const text = await response.text();
      expect(response.status).toBe(502);
      expect((JSON.parse(text) as Json).error.code).toBe("codemux_upstream_error");
      expect(text).not.toContain("[DONE]");
    } finally { await h.loop.stop(); }
  });
});

describe("C2: a malformed tool inventory is an error", () => {
  const FIXTURE = join(import.meta.dir, "fixtures", "mcp-inventory.ts");
  const listed = async (shape: string): Promise<string> => {
    const client = new McpStdioClient([process.execPath, FIXTURE], { ...ownEnv(), MCP_INVENTORY: shape }, process.cwd());
    try {
      await client.start();
      return await client.listTools().then((tools) => `tools: ${tools.length}`, (error: Error) => error.message);
    } finally { await client.close(); }
  };

  test.each([
    ["missing", "the tool server sent a malformed tools/list result: it holds no `tools` list"],
    ["scalar", "the tool server sent a malformed tools/list result: it holds no `tools` list"],
    ["nameless", "the tool server sent a malformed tools/list result: a tool has no name"],
    ["cursor", "the tool server sent a malformed tools/list result: its `nextCursor` is not a string"],
    ["empty", "tools: 0"],
  ])("a tools/list result of shape %s", async (shape, expected) => {
    expect(await listed(shape)).toBe(expected);
  }, 30_000);

  test("the page check names what is wrong", () => {
    expect(malformedToolPage({ tools: [{ name: "a" }], nextCursor: "next" })).toBeNull();
    expect(malformedToolPage({ tools: [{ name: "a", inputSchema: [] }] })).toContain("input schema");
    expect(malformedToolPage({ tools: [{ name: "a", description: 1 }] })).toContain("description");
    expect(malformedToolPage({ tools: ["a"] })).toBe("a tool is not an object");
  });

  const playwright = (tools: Json[], requiredTools?: readonly string[]) => {
    let closed = 0;
    const client: NonNullable<AiderPlaywrightOptions["client"]> = { start: async () => {}, listTools: async () => tools as never,
      callTool: async () => ({ content: [] }), close: async () => { closed++; }, closeSync: () => { closed++; } };
    const source = new AiderPlaywrightTools({ cwd: process.cwd(), autonomy: "low", sandbox: {}, env: {}, headless: true, client,
      ...(requiredTools === undefined ? {} : { requiredTools }), socketDir: { path: "/nonexistent/cmx-pw-test", create: () => {}, finalize: () => {} } });
    return { source, closed: () => closed };
  };

  test("an inventory without the browser's navigation tool fails by name and is not cached", async () => {
    const empty = playwright([]);
    await expect(empty.source.tools()).rejects.toThrow("the Playwright tool server's inventory lacks \"browser_navigate\": it lists 0 tools");
    // The failed start stopped the server, and the next request asks again.
    expect(empty.closed()).toBe(1);
    await expect(empty.source.tools()).rejects.toThrow("lacks \"browser_navigate\"");
    const other = playwright([{ name: "browser_snapshot" }]);
    await expect(other.source.tools()).rejects.toThrow("lacks \"browser_navigate\": it lists 1 tool");
    expect((await playwright([{ name: "browser_navigate" }]).source.tools()).map((tool) => tool.name)).toEqual(["browser_navigate"]);
    await expect(playwright([{ name: "browser_navigate" }], ["browser_navigate", "browser_click"]).source.tools()).rejects.toThrow("lacks \"browser_click\"");
  });

  test("the failed inventory fails the harness's request", async () => {
    const loop = new ChatToolLoop("https://endpoint.invalid/v1", playwright([]).source, { send: async () => { throw new Error("nothing may be sent"); } });
    try {
      const response = await fetch(`${loop.start()}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", messages: [] }) });
      expect(response.status).toBe(502);
      expect(((await response.json()) as Json).error.message).toContain("lacks \"browser_navigate\"");
      expect(loop.failureError?.message).toContain("lacks \"browser_navigate\"");
    } finally { await loop.stop(); }
  });
});

describe("E12: no request stays pending when the server takes no input", () => {
  const outcomes = (write: () => unknown, flush: () => unknown = () => 0): { errors: string[]; thrown: string | null } => {
    const errors: string[] = [];
    let thrown: string | null = null;
    try { writeLine({ write, flush } as never, "line\n", (error) => errors.push(error.message)); } catch (error) { thrown = (error as Error).message; }
    return { errors, thrown };
  };

  test("a byte count is success", () => {
    expect(outcomes(() => 5)).toEqual({ errors: [], thrown: null });
    expect(outcomes(() => 0)).toEqual({ errors: [], thrown: null });
  });

  test("the value of a closed sink is a failure", () => {
    expect(outcomes(() => -1).errors).toEqual(["the write returned -1"]);
    expect(outcomes(() => undefined).errors).toEqual(["the write returned undefined"]);
    expect(outcomes(() => Number.NaN).errors).toEqual(["the write returned NaN"]);
  });

  test("a thrown error is reported and rethrown", () => {
    expect(outcomes(() => { throw new Error("EPIPE: write"); })).toEqual({ errors: ["EPIPE: write"], thrown: "EPIPE: write" });
    expect(outcomes(() => 5, () => { throw new Error("EPIPE: flush"); })).toEqual({ errors: ["EPIPE: flush"], thrown: "EPIPE: flush" });
  });

  test("a rejected write and a rejected flush are reported", async () => {
    const write = outcomes(() => Promise.reject(new Error("EPIPE: late write")));
    const asyncCount = outcomes(() => Promise.resolve(-1));
    const flush = outcomes(() => 5, () => Promise.reject(new Error("EPIPE: late flush")));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(write.errors).toEqual(["EPIPE: late write"]);
    expect(asyncCount.errors).toEqual(["the write returned -1"]);
    expect(flush.errors).toEqual(["EPIPE: late flush"]);
  });

  test("a call to a server that stopped reading ends after its wait, and the client stays usable for the next verdict", async () => {
    const client = new McpStdioClient([process.execPath, join(import.meta.dir, "fixtures", "mcp-inventory.ts")],
      { ...ownEnv(), MCP_INVENTORY: "deaf" }, process.cwd(), { callTimeoutMs: 300, handshakeTimeoutMs: 20_000 });
    try {
      await client.start();
      expect((await client.listTools()).map((tool) => tool.name)).toEqual(["browser_navigate"]);
      const started = Date.now();
      await expect(client.callTool("browser_navigate", { url: "https://example.com" })).rejects.toThrow("the tool server did not answer tools/call within 300 ms");
      expect(Date.now() - started).toBeLessThan(10_000);
      await expect(client.callTool("browser_navigate", {})).rejects.toThrow("did not answer tools/call within 300 ms");
    } finally { await client.close(); }
  }, 30_000);
});

describe("E5: the loop forwards only what the provider meter would", () => {
  const ok = () => Response.json({ data: [] });

  test.each([
    ["/admin/keys", "GET", 403, "codemux_path_outside_endpoint"],
    ["/v1/../admin/keys", "GET", 403, "codemux_path_outside_endpoint"],
    ["/v1/..%2fadmin/keys", "GET", 403, "codemux_path_outside_endpoint"],
    ["/v10/models", "GET", 403, "codemux_path_outside_endpoint"],
    ["/health", "GET", 403, "codemux_path_outside_endpoint"],
    ["/v1/files", "GET", 403, "codemux_request_not_forwarded"],
    ["/v1/organization/api_keys", "GET", 403, "codemux_request_not_forwarded"],
    ["/v1/models/m", "DELETE", 405, "codemux_request_not_forwarded"],
    ["/v1/files", "POST", 400, "codemux_unrecognized_request"],
    ["/v1/embeddings", "POST", 400, "codemux_unrecognized_request"],
    ["/admin/chat/completions", "POST", 403, "codemux_path_outside_endpoint"],
  ])("%s %s is refused and nothing is sent", async (path, method, status, code) => {
    const h = rig("https://host.invalid/v1", ok);
    try {
      const response = await h.send(path, method, method === "POST" ? { model: "m", messages: [] } : undefined);
      expect(response.status).toBe(status);
      const error = ((await response.json()) as Json).error;
      expect(error.code).toBe(code);
      expect(error.message).toStartWith("codemux tool loop: ");
      expect(error.message).not.toContain("meter");
      expect(h.forwarded).toEqual([]);
    } finally { await h.loop.stop(); }
  });

  test("the model listing and a chat completion under the base path are forwarded", async () => {
    const h = rig("https://host.invalid/v1?api-version=1", () => Response.json({ id: "x", model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
    try {
      expect((await h.send("/v1/models")).status).toBe(200);
      expect((await h.send("/v1/models/some/model")).status).toBe(200);
      expect((await h.send("/v1/chat/completions", "POST", { model: "m", messages: [] })).status).toBe(200);
      expect(h.forwarded).toEqual([
        { method: "GET", url: "https://host.invalid/v1/models?api-version=1", authorization: "Bearer real-key" },
        { method: "GET", url: "https://host.invalid/v1/models/some/model?api-version=1", authorization: "Bearer real-key" },
        { method: "POST", url: "https://host.invalid/v1/chat/completions?api-version=1", authorization: "Bearer real-key" },
      ]);
    } finally { await h.loop.stop(); }
  });

  test("an endpoint without a path of its own keeps the same method rules", async () => {
    const h = rig("https://host.invalid", ok);
    try {
      expect((await h.send("/models")).status).toBe(200);
      expect((await h.send("/admin/keys")).status).toBe(403);
      expect((await h.send("/admin/keys", "PUT", {})).status).toBe(405);
      expect(h.forwarded.map((entry) => entry.url)).toEqual(["https://host.invalid/models"]);
    } finally { await h.loop.stop(); }
  });
});
