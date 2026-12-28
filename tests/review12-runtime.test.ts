/** Regressions for the runtime findings of review 12 (correctness 2, 4, 5,
 * 6 and the four edge findings). Finding 1 is in kimi-acp-run.test.ts and
 * finding 3 in session-agy-interrupt.test.ts. */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { AiderAdapter } from "../src/adapters/aider.js";
import { AiderExperimentRun } from "../src/aider-experiment-run.js";
import { AiderPlaywrightTools, type AiderPlaywrightOptions } from "../src/aider-playwright.js";
import { GOOSE_NO_SKILLS_CONFIG, ensureGooseNoSkillsConfig, gooseNoSkillsConfigPath } from "../src/goose-no-web.js";
import { copyQwenSession, qwenChatsDir, retargetQwenSession } from "../src/session/qwen-rebind.js";
import { ChatToolLoop, type LoopToolSource } from "../src/tool-loop/chat-loop.js";
import { McpStdioClient } from "../src/tool-loop/mcp-stdio.js";
import { writeAllSync } from "../src/write-all.js";

type Json = Record<string, any>;

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review12-runtime-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const TOOLS = [{ name: "lookup", parameters: { type: "object", properties: {} } }];
const TOOL_CALL = { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }] };
const completion = (message: Json): Response =>
  Response.json({ id: "c1", created: 1, model: "served-1", choices: [{ index: 0, message, finish_reason: "stop" }] });
const late = <T>(ms: number, value: T): Promise<T> => new Promise((resolve) => setTimeout(() => resolve(value), ms));

function loopRig(answers: (() => Response | Promise<Response>)[], source: LoopToolSource, options: Json = {}) {
  const loop = new ChatToolLoop("https://endpoint.invalid/v1", source, { ...options, send: async () => answers.shift()!() });
  const url = loop.start();
  const ask = () => fetch(`${url}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) });
  return { loop, ask };
}

describe("correctness 2: a connection lost on a request that carries tool results", () => {
  const counting = (calls: string[]): LoopToolSource => ({ tools: async () => TOOLS, call: async (_name, _raw, id) => { calls.push(id); return "ran"; } });

  test("a send that throws is tried again, so the tools run once", async () => {
    const calls: string[] = [];
    const h = loopRig([() => completion(TOOL_CALL), () => { throw new Error("connection reset (synthetic)"); },
      () => completion({ role: "assistant", content: "after the reset" })], counting(calls), { retryDelaysMs: [1, 1] });
    try {
      const response = await h.ask();
      expect(response.status).toBe(200);
      expect((await response.json() as Json).choices[0].message.content).toBe("after the reset");
      expect(calls).toEqual(["call_1"]);
      expect(h.loop.modelRequests).toBe(3);
      expect(h.loop.failureError).toBeNull();
    } finally { await h.loop.stop(); }
  });

  test("a body that fails while it is read is tried again too", async () => {
    const calls: string[] = [];
    const broken = (): Response => new Response(new ReadableStream({ pull(controller) { controller.error(new Error("connection lost mid-body (synthetic)")); } }),
      { status: 200, headers: { "content-type": "application/json" } });
    const h = loopRig([() => completion(TOOL_CALL), broken, () => completion({ role: "assistant", content: "whole" })], counting(calls), { retryDelaysMs: [1, 1] });
    try {
      const response = await h.ask();
      expect(response.status).toBe(200);
      expect((await response.json() as Json).choices[0].message.content).toBe("whole");
      expect(calls).toEqual(["call_1"]);
    } finally { await h.loop.stop(); }
  });

  test("the first request's failure still goes to the harness, and the retries still run out", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const first = loopRig([() => { throw new Error("refused (synthetic)"); }], counting([]), { retryDelaysMs: [1] });
    const spent = loopRig([() => completion(TOOL_CALL), () => { throw new Error("reset 1"); }, () => { throw new Error("reset 2"); }], counting([]), { retryDelaysMs: [1] });
    try {
      // The harness has seen no tool result yet, so its own retry is safe.
      expect((await first.ask()).status).toBe(502);
      expect(first.loop.modelRequests).toBe(1);
      expect((await spent.ask()).status).toBe(502);
      expect(spent.loop.modelRequests).toBe(3);
      expect(spent.loop.failureError?.message).toBe("reset 2");
    } finally { await first.loop.stop(); await spent.loop.stop(); errors.mockRestore(); }
  });
});

describe("correctness 4: a tool-server start that failed once", () => {
  test("the loop asks the source again on the next model request", async () => {
    let reads = 0;
    const source: LoopToolSource = {
      tools: async () => { if (++reads === 1) throw new Error("the server did not start (synthetic)"); return TOOLS; },
      call: async () => "ran",
    };
    const h = loopRig([() => completion({ role: "assistant", content: "ok" })], source);
    try {
      expect((await h.ask()).status).toBe(502);
      const second = await h.ask();
      expect(second.status).toBe(200);
      expect((await second.json() as Json).choices[0].message.content).toBe("ok");
      expect(reads).toBe(2);
    } finally { await h.loop.stop(); }
  });

  test("the Playwright source stops the server that failed and starts again", async () => {
    const state = { started: 0, closed: 0 };
    const client: NonNullable<AiderPlaywrightOptions["client"]> = {
      start: async () => { if (++state.started === 1) throw new Error("the tool server exited (1)"); },
      listTools: async () => [{ name: "browser_navigate" }],
      callTool: async () => ({ content: [] }),
      close: async () => { state.closed++; },
      closeSync: () => { state.closed++; },
    };
    const tools = new AiderPlaywrightTools({ cwd: process.cwd(), autonomy: "low", sandbox: {}, env: {}, headless: true, client,
      socketDir: { path: "/nonexistent/cmx-pw-test", create: () => {}, finalize: () => {} } });
    await expect(tools.tools()).rejects.toThrow("the tool server exited (1)");
    expect(state.closed).toBe(1);
    expect((await tools.tools()).map((tool) => tool.name)).toEqual(["browser_navigate"]);
    expect(state.started).toBe(2);
  });
});

describe("correctness 5: the goose --no-web layer is linked into place whole", () => {
  test("a write that fails leaves nothing at the path, and the next run writes the layer", () => {
    const config = mkdtempSync(join(root, "goose-"));
    const layer = gooseNoSkillsConfigPath(config);
    // The old code created the file at its final name first: a crash here left it partial for good.
    expect(() => ensureGooseNoSkillsConfig(config, (descriptor, bytes) => { writeSync(descriptor, bytes, 0, 5); throw new Error("disk full (synthetic)"); }))
      .toThrow("disk full (synthetic)");
    expect(existsSync(layer)).toBe(false);
    expect(readdirSync(join(config, ".codemux"))).toEqual([]);
    expect(ensureGooseNoSkillsConfig(config)).toBe(layer);
    expect(readFileSync(layer, "utf8")).toBe(GOOSE_NO_SKILLS_CONFIG);
    // A second run finds the same content and writes nothing.
    expect(ensureGooseNoSkillsConfig(config)).toBe(layer);
    expect(readdirSync(join(config, ".codemux"))).toEqual(["no-skills.yaml"]);
  });
});

describe("correctness 6: a short write of a copied Qwen transcript", () => {
  const ID = "3e2a3c12-073a-4ea0-a156-1380981ade97";

  test("the copy writes every byte when one write takes only part", () => {
    const dir = mkdtempSync(join(root, "qwen-"));
    const runtimeDir = join(dir, "qwen"), from = join(dir, "old"), to = join(dir, "new");
    mkdirSync(from); mkdirSync(to);
    const text = `${JSON.stringify({ sessionId: ID, type: "user", cwd: from, message: { text: "é".repeat(200) } })}\n`;
    mkdirSync(qwenChatsDir(runtimeDir, from), { recursive: true });
    writeFileSync(join(qwenChatsDir(runtimeDir, from), `${ID}.jsonl`), text);
    let writes = 0;
    const outcome = copyQwenSession({ sourceRuntimeDir: runtimeDir, runtimeDir, sessionId: ID, from, to,
      write: (descriptor, bytes, offset, length) => { writes++; return writeSync(descriptor, bytes, offset, Math.min(length, 7)); } });
    expect(outcome).toBe("copied");
    expect(writes).toBeGreaterThan(1);
    expect(readFileSync(join(qwenChatsDir(runtimeDir, to), `${ID}.jsonl`), "utf8")).toBe(retargetQwenSession(text, ID, to));
  });

  test("a write that takes nothing fails instead of ending early", () => {
    expect(() => writeAllSync(-1, "abc", () => 0)).toThrow("a file write took no bytes");
  });
});

describe("edges: aider preparation that fails after its tools started", () => {
  test("the tool loop's listener is closed when the history file cannot be created", () => {
    const home = mkdtempSync(join(root, "aider-"));
    // `.codemux` is a file, so the history file's directory cannot be made.
    mkdirSync(join(home, ".aider"));
    writeFileSync(join(home, ".aider", ".codemux"), "");
    writeFileSync(join(home, "spec.json"), JSON.stringify({ name: "experiment", command: process.execPath, args: ["-e", "0"], env: [], recording: "recordings" }));
    const adapter = new AiderAdapter({ HOME: home, PATH: process.env.PATH ?? "", CODEMUX_AIDER_PROVIDER_BASE_URL: "https://endpoint.invalid/v1",
      CODEMUX_AIDER_PROVIDER_API_KEY: "sk-test", CODEMUX_AIDER_PROVIDER_MODEL: "m" }, home);
    const closed = spyOn(AiderExperimentRun.prototype, "closeSync");
    try {
      expect(() => adapter.prepareRun({ agent: "aider", prompt: "p", cwd: home, experimentMcp: join(home, "spec.json") })).toThrow();
      expect(closed).toHaveBeenCalledTimes(1);
    } finally { closed.mockRestore(); }
  });
});

describe("edges: the stdio MCP client", () => {
  const FIXTURE = join(import.meta.dir, "fixtures", "mcp-misbehave.ts");
  const client = (extra: Record<string, string>): McpStdioClient => new McpStdioClient([process.execPath, FIXTURE],
    { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)), ...extra }, process.cwd());
  const outcome = (work: Promise<unknown>): Promise<string> =>
    Promise.race([work.then(() => "answered", (error: Error) => error.message), late(8000, "pending")]);

  test("a server that closes its output while it stays alive fails the pending request", async () => {
    const c = client({ MCP_MODE: "eof" });
    try { expect(await outcome(c.start())).toBe("the tool server closed its output"); }
    finally { await c.close(); }
  }, 20_000);

  test("a line that is not JSON fails the pending request", async () => {
    const c = client({ MCP_MODE: "garbage" });
    try {
      expect(await outcome(c.start())).toBe("the tool server printed a line that is not JSON");
      // Later requests are refused with the same cause.
      expect(await outcome(c.listTools())).toBe("the tool server printed a line that is not JSON");
    } finally { await c.close(); }
  }, 20_000);

  test("close leaves no timer behind once the server has exited", async () => {
    const c = client({ MCP_MODE: "pages", MCP_PAGES: "1" });
    await c.start();
    const set = globalThis.setTimeout, clear = globalThis.clearTimeout;
    const armed = new Set<unknown>();
    let clientTimers = 0;
    // Only the client's own timers are counted: the test process also runs the timers of
    // other test files, and one that fires is never cleared (28 of them were counted in CI).
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const timer = set(...args);
      if ((new Error().stack ?? "").includes("mcp-stdio.ts")) { armed.add(timer); clientTimers += 1; }
      return timer;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((timer?: Parameters<typeof clearTimeout>[0]) => { armed.delete(timer); clear(timer); }) as typeof clearTimeout;
    // The reader's own wait for the exit ends a moment after close() does:
    // at most its one-second bound later. A timer never cleared stays counted.
    try {
      await c.close();
      for (let waited = 0; armed.size > 0 && waited < 5000; waited += 20) await Bun.sleep(20);
    } finally { globalThis.setTimeout = set; globalThis.clearTimeout = clear; }
    expect(clientTimers).toBeGreaterThan(0);
    expect(armed.size).toBe(0);
  }, 20_000);

  test("a tool list that does not end within the page limit is an error, not a partial list", async () => {
    const log = join(mkdtempSync(join(root, "pages-")), "requests.log");
    writeFileSync(log, "");
    const whole = client({ MCP_MODE: "pages", MCP_PAGES: "100" });
    try {
      await whole.start();
      expect(await whole.listTools()).toHaveLength(100);
    } finally { await whole.close(); }
    const over = client({ MCP_MODE: "pages", MCP_PAGES: "101", MCP_LOG: log });
    try {
      await over.start();
      expect(await outcome(over.listTools())).toBe("the tool server's tools/list did not end within 100 pages");
      expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(100);
    } finally { await over.close(); }
  }, 30_000);

  test("a repeated cursor ends the listing with an error", async () => {
    const log = join(mkdtempSync(join(root, "repeat-")), "requests.log");
    writeFileSync(log, "");
    const c = client({ MCP_MODE: "repeat", MCP_LOG: log });
    try {
      await c.start();
      expect(await outcome(c.listTools())).toBe("the tool server repeated a tools/list cursor");
      // The first page and the one the cursor named, then no more.
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["first", "7"]);
    } finally { await c.close(); }
  }, 20_000);
});
