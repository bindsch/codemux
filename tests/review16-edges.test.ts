/** Review 16, edge findings: a base URL's query string in the tool loop
 * (1) and in print-only launches (2), the Kimi ACP capture bound (3), a
 * refusal (4) and several choices (5) in the tool loop's answer, CSI 3J
 * (6), an MCP message of exactly the limit (7), and the meter's record of
 * a refusal after a stop (8). No harness is run and no request leaves the
 * process. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { prepareAiderTools } from "../src/aider-tools.js";
import { KimiAcpRun } from "../src/kimi-acp-run.js";
import { basePathSuffix, forwardedSearch, placeholderLoopbackUrl } from "../src/loopback-base-url.js";
import { MAX_CAPTURE_BYTES } from "../src/process-runner.js";
import { openRunMeter, type RunMeter } from "../src/provider-meter/launch.js";
import { ProviderMeter } from "../src/provider-meter/proxy.js";
import { METER_COST_AGENTS, METER_SERVED_AGENTS } from "../src/provider-meter/route.js";
import { readProviderOverride } from "../src/provider-override.js";
import { ChatToolLoop, completionAsStream, type LoopToolSource } from "../src/tool-loop/chat-loop.js";
import { completionFailure } from "../src/tool-loop/provider-answer.js";
import { McpStdioClient } from "../src/tool-loop/mcp-stdio.js";
import { screenRows } from "../src/tui-screen-grid.js";
import type { AgentId, RunRequest } from "../src/types.js";

type Json = Record<string, any>;

const SECRET = "SYNTHETIC-QUERY-KEY";
const QUERY_BASE = `https://gateway.example.invalid/v1?api-key=${SECRET}&api-version=7`;

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review16-edges-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const open: RunMeter[] = [];
afterEach(async () => { for (const meter of open.splice(0)) await meter.close(); });

const NO_TOOLS: LoopToolSource = { tools: async () => [], call: async () => "" };
/** The `data:` events of a stream, without the `[DONE]` line. */
const events = (stream: string): Json[] =>
  stream.split("\n\n").filter((event) => event.startsWith("data: {")).map((event) => JSON.parse(event.slice(6)) as Json);

describe("review 16 edges, finding 1: the tool loop keeps the base URL's query string to itself", () => {
  test("the loop's URL has no query; the query is added to every request the loop forwards", async () => {
    const targets: string[] = [];
    const loop = new ChatToolLoop(QUERY_BASE, NO_TOOLS, { send: async (request) => {
      targets.push(`${request.method} ${request.url}`);
      return Response.json({ id: "c1", created: 1, model: "served", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
    } });
    const url = loop.start();
    try {
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/cmx-[0-9a-f]{32}\/v1$/);
      expect(loop.url).toBe(url);
      // A harness appends its path to the base URL as a string.
      const post = (path: string) => fetch(`${url}${path}`, { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) });
      expect(((await (await post("/chat/completions")).json()) as Json).choices[0].message.content).toBe("ok");
      await (await post("/chat/completions?stream=1")).text();
      await (await fetch(`${url}/models`)).text();
      expect(targets).toEqual([
        `POST https://gateway.example.invalid/v1/chat/completions?api-key=${SECRET}&api-version=7`,
        `POST https://gateway.example.invalid/v1/chat/completions?api-key=${SECRET}&api-version=7&stream=1`,
        `GET https://gateway.example.invalid/v1/models?api-key=${SECRET}&api-version=7`,
      ]);
    } finally { await loop.stop(); }
  });

  test("the shared helper: the path as spelled, and the base URL's query before the request's", () => {
    expect(basePathSuffix("https://h.invalid:8443/a//b/?k=v#f")).toBe("/a//b/");
    expect(basePathSuffix("https://h.invalid?k=v")).toBe("");
    expect(forwardedSearch("?k=v", "")).toBe("?k=v");
    expect(forwardedSearch("", "?x=1")).toBe("?x=1");
    expect(forwardedSearch("?k=v", "?x=1")).toBe("?k=v&x=1");
    expect(placeholderLoopbackUrl(QUERY_BASE)).toBe("http://127.0.0.1:0/v1");
  });
});

describe("review 16 edges, finding 2: a print-only launch never shows the base URL's query string", () => {
  const request = (agent: AgentId): RunRequest => ({ agent, prompt: "synthetic", cwd: root });
  /** The argv and environment a launch of this adapter would print. */
  function printed(agent: AgentId, environment: NodeJS.ProcessEnv): string {
    const adapter = getAdapter(agent, environment);
    const meter = openRunMeter(adapter, request(agent), { networkRestricted: false, printOnly: true });
    expect(meter, agent).not.toBeNull();
    open.push(meter!);
    const context = adapter.prepareRun(request(agent), undefined, undefined, { printOnly: true });
    try {
      return JSON.stringify([adapter.buildRunCommand(request(agent), context), adapter.getEnv({ printOnly: true }), adapter.getRunEnv(request(agent), context)]);
    } finally { void adapter.cleanupRun(context); }
  }

  test.each([...METER_SERVED_AGENTS, ...METER_COST_AGENTS])("%s: the override route's placeholder URL has the path only", (agent) => {
    const prefix = `CODEMUX_${agent.toUpperCase()}_PROVIDER_`;
    const home = join(root, `home-${agent}`);
    mkdirSync(home, { recursive: true });
    const environment = { PATH: "", HOME: home, [`${prefix}BASE_URL`]: QUERY_BASE, [`${prefix}API_KEY`]: "synthetic-key", [`${prefix}MODEL`]: "selected-model" };
    const text = printed(agent, environment);
    expect(readProviderOverride(agent, environment)!.baseUrl).toBe("http://127.0.0.1:0/v1");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("api-version");
  });

  // Review 22: such a base URL gets no default-route meter at all, since the
  // meter would add the query to the requests of anyone who read its URL in
  // Codex's argv. The launch then has no meter URL, and still no query.
  test("codex: a default route whose base URL has a query string has no meter, and the launch shows no query", () => {
    const home = join(root, "home-codex-default");
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"),
      `model_provider = "company"\n\n[model_providers.company]\nname = "Company"\nbase_url = ${JSON.stringify(QUERY_BASE)}\n`);
    const environment = { PATH: "", HOME: home, CODEX_HOME: join(home, ".codex") };
    expect(getAdapter("codex", environment).defaultRouteUpstream(request("codex"))).toBeNull();
    expect(getAdapter("codex", environment).defaultRouteRefusal(request("codex"))).toContain("whose base_url carries a query string");
    const adapter = getAdapter("codex", environment);
    expect(openRunMeter(adapter, request("codex"), { networkRestricted: false, printOnly: true })).toBeNull();
    const text = JSON.stringify(adapter.buildRunCommand(request("codex")));
    expect(text).not.toContain("http://127.0.0.1:0");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("api-version");
  });

  test("aider: the tool loop's placeholder URL has the path only", () => {
    const run = { agent: "aider" as const, prompt: "p", enablePlaywrightMcp: true, sandboxed: true, autonomy: "low" as const };
    expect(prepareAiderTools(run, QUERY_BASE, {}, {}, {}, { printOnly: true })).toEqual({ aiderToolUrl: "http://127.0.0.1:0/v1" });
  });
});

describe("review 16 edges, finding 3: the Kimi ACP capture bound counts the printed bytes", () => {
  const MIB = 1024 * 1024;
  /** A sink at the prompt step, fed `count` reply chunks of `text`. */
  function fed(text: string, count: number): KimiAcpRun {
    const sink = new KimiAcpRun("p");
    sink.start(() => {}, () => {}, () => {});
    for (const [id, result] of [[1, {}], [2, { sessionId: "s-1" }], [3, {}]] as const) sink.push(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
    const line = `${JSON.stringify({ jsonrpc: "2.0", method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } })}\n`;
    for (let sent = 0; sent < count; sent++) sink.push(line);
    return sink;
  }

  test("text that doubles when printed as JSON fails at the limit instead of passing it", () => {
    // Nine chunks of 1 MiB of quotes: 9 MiB of text, 18 MiB as a JSON string.
    const sink = fed("\"".repeat(MIB), 9);
    expect(sink.keptBytes()).toBeGreaterThan(MAX_CAPTURE_BYTES);
    const output = sink.finish();
    expect(output).toContain("kimi acp reply passed the capture limit");
    // The runner reads the count after finish(): it is still past the limit.
    expect(sink.keptBytes()).toBeGreaterThan(MAX_CAPTURE_BYTES);
    expect(sink.failedAfterEndMs).toBeDefined();
  });

  test("the count is never below the size of what finish() prints", () => {
    const sink = fed("a\"\\\n\u0001é", 3);
    const during = sink.keptBytes();
    const output = sink.finish();
    expect(during).toBeGreaterThanOrEqual(Buffer.byteLength(JSON.stringify({ role: "assistant", content: "a\"\\\n\u0001é".repeat(3) })) + 1);
    expect(sink.keptBytes()).toBeGreaterThanOrEqual(Buffer.byteLength(output));
  });
});

describe("review 16 edges, findings 4 and 5: the tool loop's stream keeps a refusal and has one choice", () => {
  const completion = (choices: Json[]): Json => ({ id: "c1", created: 1, model: "served", choices });

  test("a refusal is sent as delta.refusal, never as an empty answer", async () => {
    const refused = completion([{ index: 0, message: { role: "assistant", content: null, refusal: "unsafe" }, finish_reason: "stop" }]);
    const [first, last] = events(completionAsStream(refused));
    expect(first!.choices).toEqual([{ index: 0, delta: { role: "assistant", content: null, refusal: "unsafe" }, finish_reason: null }]);
    expect(last!.choices).toEqual([{ index: 0, delta: {}, finish_reason: "stop" }]);
    // An answer with text is unchanged. A null content without a refusal
    // never gets here: the loop refuses it (review 22, provider-answer.ts),
    // so the conversion invents no empty text.
    expect(events(completionAsStream(completion([{ index: 0, message: { role: "assistant", content: "text" }, finish_reason: "stop" }])))[0]!.choices[0].delta)
      .toEqual({ role: "assistant", content: "text" });
    expect(completionFailure(completion([{ index: 0, message: { role: "assistant", content: null }, finish_reason: "stop" }])))
      .toBe("the endpoint's completion message carries no content, no refusal and no tool calls");
    // Through the loop, on a request that asked for a stream.
    const loop = new ChatToolLoop("https://endpoint.invalid/v1", NO_TOOLS, { send: async () => Response.json(refused) });
    try {
      const response = await fetch(`${loop.start()}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "m", stream: true, messages: [] }) });
      expect(events(await response.text())[0]!.choices[0].delta.refusal).toBe("unsafe");
    } finally { await loop.stop(); }
  });

  // Review 17 changed finding 5: the loop answers one choice per request,
  // so an answer with several is an error (tests/review17-fix-x.test.ts).
  test("an answer with several choices is refused, never sent in part", async () => {
    const several = { ...completion([
      { index: 0, message: { role: "assistant", content: "first" }, finish_reason: "stop" },
      { index: 1, message: { role: "assistant", content: "second" }, finish_reason: "length" },
    ]), usage: { prompt_tokens: 1, completion_tokens: 3 } };
    const loop = new ChatToolLoop("https://endpoint.invalid/v1", NO_TOOLS, { send: async () => Response.json(several) });
    try {
      const response = await fetch(`${loop.start()}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "m", stream: true, messages: [] }) });
      expect(response.status).toBe(502);
      expect(((await response.json()) as Json).error.code).toBe("codemux_upstream_error");
    } finally { await loop.stop(); }
  });

  test("the one choice is sent under its index, with the usage after it", () => {
    const sent = events(completionAsStream({ ...completion([{ index: 0, message: { role: "assistant", content: "first" }, finish_reason: "length" }]),
      usage: { prompt_tokens: 1, completion_tokens: 3 } }));
    expect(sent.filter((event) => event.choices.length > 0).map((event) => event.choices[0])).toEqual([
      { index: 0, delta: { role: "assistant", content: "first" }, finish_reason: null },
      { index: 0, delta: {}, finish_reason: "length" },
    ]);
    expect(sent.at(-1)).toMatchObject({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 3 } });
  });
});

describe("review 16 edges, finding 6: CSI 3J erases the saved scrollback and keeps the screen", () => {
  test("rows that scrolled off are gone and the visible rows stay", () => {
    const scrolled = "old1\r\nold2\r\nvisible";
    expect(screenRows(scrolled, 20, 2)).toEqual(["old1", "old2", "visible"]);
    expect(screenRows(`${scrolled}\x1b[3J`, 20, 2)).toEqual(["old2", "visible"]);
    // Mode 2 is the opposite: the screen is erased and the scrollback stays.
    expect(screenRows(`${scrolled}\x1b[2J`, 20, 2)).toEqual(["old1", "", ""]);
    // Text after 3J is drawn where the cursor was.
    expect(screenRows(`${scrolled}\x1b[3J!`, 20, 2)).toEqual(["old2", "visible!"]);
  });
});

describe("review 16 edges, finding 7: the MCP message limit does not count the newline", () => {
  const FIXTURE = join(import.meta.dir, "fixtures", "mcp-misbehave.ts");
  const LIMIT = 32 * 1024 * 1024;
  const started = async (lineBytes: number): Promise<string> => {
    const client = new McpStdioClient([process.execPath, FIXTURE],
      { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), MCP_LINE_BYTES: String(lineBytes) }, process.cwd());
    try { return await client.start().then(() => "answered", (error: Error) => error.message); }
    finally { await client.close(); }
  };

  test("a message of exactly 32 MiB is accepted", async () => {
    expect(await started(LIMIT)).toBe("answered");
  }, 120_000);

  test("a message one byte above 32 MiB is refused", async () => {
    expect(await started(LIMIT + 1)).toBe("the tool server sent a message above 32 MiB");
  }, 120_000);
});

describe("review 16 edges, finding 8: the meter's record of a refusal after a stop is final", () => {
  test("an unreadable POST after the spend limit is recorded with status 400 and complete", async () => {
    const meter = new ProviderMeter("https://endpoint.invalid/v1", { budget: { limitUsd: 0.0001, price: () => ({ input: 100, output: 100 }) } },
      async () => Response.json({ id: "c1", object: "chat.completion", model: "served", choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 } }));
    const base = meter.start();
    try {
      const post = (path: string, body: string) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body });
      await (await post("/chat/completions", JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }))).text();
      for (let waited = 0; waited < 200 && meter.summary().stop === null; waited++) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(meter.summary().stop).toBe("budget-limit");
      const response = await post("/vendor/generate", "not json");
      expect(response.status).toBe(400);
      expect(meter.summary().records.at(-1)).toMatchObject({ path: "/v1/vendor/generate", wire: null, refused: "budget-limit", status: 400, complete: true });
    } finally { await meter.finish(0); }
  });
});
