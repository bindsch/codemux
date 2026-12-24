import { describe, expect, test } from "bun:test";
import { AiderAdapter } from "../src/adapters/aider.js";
import { AiderPlaywrightTools, isPlaywrightCodeTool, toolResultText, type AiderPlaywrightOptions } from "../src/aider-playwright.js";
import { assertAiderToolsRequest, prepareAiderTools } from "../src/aider-tools.js";
import { PLAYWRIGHT_MCP_AGENTS } from "../src/mcp.js";
import { agentsSupporting } from "../src/parity/index.js";
import { ChatToolLoop } from "../src/tool-loop/chat-loop.js";
import type { AutonomyLevel } from "../src/types.js";

type Json = Record<string, any>;

const SERVER_TOOLS = [
  { name: "browser_navigate", description: "Opens a URL.", inputSchema: { type: "object", properties: { url: { type: "string" } } } },
  { name: "browser_run_code_unsafe", description: "Runs code in the server process." },
];

function rig(autonomy: AutonomyLevel) {
  const state = { started: 0, closed: 0, finalized: 0, calls: [] as Json[] };
  const client: NonNullable<AiderPlaywrightOptions["client"]> = {
    start: async () => { state.started++; },
    listTools: async () => SERVER_TOOLS,
    callTool: async (name, input) => {
      state.calls.push({ name, input });
      if (input.url === "fail") throw new Error("the browser is gone");
      return { content: [{ type: "text", text: "Page Title: Example Domain" }, { type: "image", data: "…" }] };
    },
    close: async () => { state.closed++; },
    closeSync: () => { state.closed++; },
  };
  const tools = new AiderPlaywrightTools({ cwd: process.cwd(), autonomy, sandbox: {}, env: {}, headless: true, client,
    socketDir: { path: "/nonexistent/cmx-pw-test", create: () => {}, finalize: () => { state.finalized++; } } });
  return { tools, state };
}

describe("aider Playwright MCP", () => {
  test("aider is a Playwright agent on run and session, and needs a provider override", () => {
    expect(PLAYWRIGHT_MCP_AGENTS as readonly string[]).toContain("aider");
    expect(agentsSupporting("run.playwright-mcp")).toContain("aider");
    expect(agentsSupporting("session.playwright-mcp")).toContain("aider");
    expect(() => assertAiderToolsRequest({ enablePlaywrightMcp: true }, false)).toThrow("aider --enable-playwright-mcp requires a provider override");
    expect(() => assertAiderToolsRequest({ enablePlaywrightMcp: true }, true)).not.toThrow();
    expect(() => assertAiderToolsRequest({}, false)).not.toThrow();
  });

  test("the code-running tools are offered only at medium and high autonomy", async () => {
    expect(isPlaywrightCodeTool("browser_run_code_unsafe")).toBe(true);
    expect(isPlaywrightCodeTool("browser_navigate")).toBe(false);
    const low = rig("low");
    expect((await low.tools.tools()).map((tool) => tool.name)).toEqual(["browser_navigate"]);
    expect(await low.tools.call("browser_run_code_unsafe", "{}")).toBe("Error: no tool named \"browser_run_code_unsafe\" exists");
    expect(low.state.calls).toEqual([]);
    const high = rig("high");
    const offered = await high.tools.tools();
    expect(offered.map((tool) => tool.name)).toEqual(["browser_navigate", "browser_run_code_unsafe"]);
    // A tool without a schema is declared with an empty object schema.
    expect(offered[1]!.parameters).toEqual({ type: "object", properties: {} });
  });

  test("a call returns the server's text, and an error as text the model can read", async () => {
    const h = rig("low");
    await Promise.all([h.tools.tools(), h.tools.tools()]);
    expect(h.state.started).toBe(1);
    expect(await h.tools.call("browser_navigate", "{\"url\":\"https://example.com\"}")).toBe("Page Title: Example Domain\n[image content omitted]");
    expect(await h.tools.call("browser_navigate", "not json")).toBe("Error: the tool call arguments are not a JSON object");
    expect(await h.tools.call("browser_navigate", "{\"url\":\"fail\"}")).toBe("Error: the browser is gone");
    expect(toolResultText({ isError: true, content: [{ type: "text", text: "no page" }] })).toBe("Error: no page");
    await h.tools.close();
    expect([h.state.closed, h.state.finalized]).toEqual([1, 1]);
  });

  test("the model drives the browser through the loop that stands in for the endpoint", async () => {
    const h = rig("low");
    const answers = [
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "browser_navigate", arguments: "{\"url\":\"https://example.com\"}" } }] },
      { role: "assistant", content: "Example Domain" },
    ];
    const bodies: Json[] = [];
    const loop = new ChatToolLoop("https://endpoint.invalid/v1", h.tools, { send: async (request) => {
      bodies.push(JSON.parse(await request.text()) as Json);
      return Response.json({ model: "served", choices: [{ index: 0, message: answers.shift(), finish_reason: "stop" }] });
    } });
    try {
      const response = await fetch(`${loop.start()}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "open it" }] }) });
      expect((await response.json() as Json).choices[0].message.content).toBe("Example Domain");
      expect(bodies[0]!.tools.map((tool: Json) => tool.function.name)).toEqual(["browser_navigate"]);
      expect(h.state.calls).toEqual([{ name: "browser_navigate", input: { url: "https://example.com" } }]);
    } finally { await loop.stop(); await h.tools.close(); }
  });

  test("aider is given the loop's URL in place of the override's, on a run and on a session turn", () => {
    const adapter = new AiderAdapter({ HOME: "/nonexistent", CODEMUX_AIDER_PROVIDER_BASE_URL: "https://endpoint.invalid/v1",
      CODEMUX_AIDER_PROVIDER_API_KEY: "sk-test", CODEMUX_AIDER_PROVIDER_MODEL: "m" });
    const request = { agent: "aider" as const, prompt: "p", enablePlaywrightMcp: true, sandboxed: true, autonomy: "low" as const };
    expect(adapter.getRunEnv(request, { aiderToolUrl: "http://127.0.0.1:9/cmx-x/v1" }).OPENAI_API_BASE).toBe("http://127.0.0.1:9/cmx-x/v1");
    expect(adapter.getRunEnv(request, {}).OPENAI_API_BASE).toBe("https://endpoint.invalid/v1");
    // A preview starts no listener and no server.
    const preview = prepareAiderTools(request, "https://endpoint.invalid/v1", {}, {}, {}, { printOnly: true });
    expect(preview).toEqual({ aiderToolUrl: "http://127.0.0.1:0/v1" });
    // Without the flag a session prepares nothing.
    expect(adapter.prepareSessionTools({ agent: "aider", prompt: "p" }, {})).toEqual({});
  });

  test("a sandbox policy that denies loopback is refused before a listener or a server starts, on a run, a preview and a session", () => {
    const adapter = new AiderAdapter({ HOME: "/nonexistent", CODEMUX_AIDER_PROVIDER_BASE_URL: "https://endpoint.invalid/v1",
      CODEMUX_AIDER_PROVIDER_API_KEY: "sk-test", CODEMUX_AIDER_PROVIDER_MODEL: "m" });
    const request = { agent: "aider" as const, prompt: "p", enablePlaywrightMcp: true, sandboxed: true, autonomy: "low" as const };
    const refusal = "aider --enable-playwright-mcp runs the browser calls in codemux's tool loop, a loopback HTTP listener, " +
      "and refuses --sandbox-no-net, --sandbox-provider-net and --sandbox-trust untrusted";
    for (const sandbox of [{ providerNet: true, noNet: true }, { providerNet: true }, { noNet: true }, { trust: "untrusted" as const },
      { noNet: true, netProxy: { port: 9 } }]) {
      expect(() => prepareAiderTools(request, "https://endpoint.invalid/v1", {}, {}, sandbox, {})).toThrow(refusal);
      expect(() => prepareAiderTools(request, "https://endpoint.invalid/v1", {}, {}, sandbox, { printOnly: true })).toThrow(refusal);
      expect(() => adapter.prepareSessionTools(request, sandbox)).toThrow(refusal);
    }
    // Without the browser the same policies prepare nothing.
    expect(prepareAiderTools({ agent: "aider", prompt: "p", sandboxed: true }, "https://endpoint.invalid/v1", {}, {}, { providerNet: true, noNet: true }, {})).toEqual({});
  });
});
