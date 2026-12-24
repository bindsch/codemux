/** Review 17, fix lane X: a shutdown during the Playwright server's start
 * (A), several choices in the tool loop (B), malformed MCP replies (C), an
 * error event in a captured stream (D), a malformed frame in a structured
 * answer stream (E), and the hidden-instruction check against the final
 * writable grants (F). No harness is run and no request leaves the
 * process. */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AiderPlaywrightTools } from "../src/aider-playwright.js";
import { claudeFamilyRunResult } from "../src/claude-family-run.js";
import { settledChatResponse } from "../src/experiment-meter-capture.js";
import { geminiStreamResult } from "../src/result-envelope/gemini.js";
import { goosePlainResult, gooseResult } from "../src/result-envelope/goose.js";
import { qwenPlainResult, qwenResult } from "../src/result-envelope/qwen.js";
import { buildScodeCommand } from "../src/sandbox.js";
import { ChatToolLoop, type LoopToolSource } from "../src/tool-loop/chat-loop.js";
import { McpStdioClient } from "../src/tool-loop/mcp-stdio.js";
import type { RunResult } from "../src/types.js";

type Json = Record<string, any>;

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review17-x-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const ownEnv = (): Record<string, string> =>
  Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));

describe("review 17 X, finding A: a shutdown during the Playwright server's start spawns nothing", () => {
  test("close() while the server command is being built stops the start", async () => {
    const marker = join(root, "server-started");
    let finalized = 0;
    const tools = new AiderPlaywrightTools({ cwd: process.cwd(), autonomy: "low", sandbox: {}, env: {}, headless: true,
      socketDir: { path: "/nonexistent/cmx-pw-test", create: () => {}, finalize: () => { finalized++; } } });
    let release!: () => void;
    const probe = new Promise<void>((resolve) => { release = resolve; });
    // The server command waits on scode's version probe; a process that
    // records its start and exits stands in for the server.
    (tools as unknown as { serverCommand: () => Promise<unknown> }).serverCommand = async () => {
      await probe;
      return { argv: [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "started")`], env: ownEnv(), recheck: () => {} };
    };
    const starting = tools.tools().then(() => "started", (error: Error) => error.message);
    await tools.close();
    expect(finalized).toBe(1);
    release();
    expect(await starting).toBe("the Playwright tool server was closed while it started");
    expect(existsSync(marker)).toBe(false);
    // A later model request starts nothing either.
    expect(await tools.tools().then(() => "started", (error: Error) => error.message)).toBe("the Playwright tool server was closed while it started");
  }, 30_000);
});

describe("review 17 X, finding B: the tool loop answers one choice per request", () => {
  const choice = (index: number, message: Json, finish = "stop"): Json => ({ index, message: { role: "assistant", ...message }, finish_reason: finish });
  const call = { id: "call_1", type: "function", function: { name: "probe", arguments: "{}" } };
  function loopWith(answer: Json): { loop: ChatToolLoop; sent: Json[]; ran: string[] } {
    const sent: Json[] = [], ran: string[] = [];
    const source: LoopToolSource = { tools: async () => [{ name: "probe", parameters: { type: "object", properties: {} } }],
      call: async (name) => { ran.push(name); return "result"; } };
    const loop = new ChatToolLoop("https://endpoint.invalid/v1", source, { send: async (request) => {
      sent.push(await request.json() as Json);
      return Response.json(answer);
    } });
    return { loop, sent, ran };
  }
  const post = (url: string, body: Json) => fetch(`${url}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "m", messages: [], ...body }) });

  test("a request with n above 1 is refused and nothing is sent", async () => {
    const { loop, sent } = loopWith({ id: "c", model: "served", choices: [choice(0, { content: "ok" })] });
    try {
      const response = await post(loop.start(), { n: 2 });
      expect(response.status).toBe(400);
      expect(((await response.json()) as Json).error.code).toBe("codemux_multiple_choices");
      expect(sent).toEqual([]);
      // `n: 1` is the default spelled out.
      expect((await post(loop.url, { n: 1 })).status).toBe(200);
      expect(sent.length).toBe(1);
    } finally { await loop.stop(); }
  });

  test.each([false, true])("an answer with a tool call in a second choice is an error, never an answer (stream %p)", async (stream) => {
    const { loop, ran } = loopWith({ id: "c", model: "served",
      choices: [choice(0, { content: "text" }), choice(1, { content: null, tool_calls: [call] }, "tool_calls")] });
    try {
      const response = await post(loop.start(), { stream });
      expect(response.status).toBe(502);
      const error = ((await response.json()) as Json).error;
      expect(error.code).toBe("codemux_upstream_error");
      expect(error.message).toContain("2 choices");
      expect(ran).toEqual([]);
    } finally { await loop.stop(); }
  });
});

describe("review 17 X, finding C: a malformed MCP reply rejects its request", () => {
  const FIXTURE = join(import.meta.dir, "fixtures", "mcp-malformed-reply.ts");
  const listed = async (shape: string): Promise<string> => {
    const client = new McpStdioClient([process.execPath, FIXTURE], { ...ownEnv(), MCP_REPLY: shape }, process.cwd());
    try {
      await client.start();
      return await client.listTools().then((tools) => `tools: ${tools.length}`, (error: Error) => error.message);
    } finally { await client.close(); }
  };

  test.each([
    ["neither", "the tool server sent a malformed reply: it holds neither a result nor an error"],
    ["both", "the tool server sent a malformed reply: it holds both a result and an error"],
    ["version", "the tool server sent a malformed reply: it does not name JSON-RPC 2.0"],
    ["scalar", "the tool server sent a malformed reply: its result is not an object"],
    ["valid", "tools: 0"],
  ])("a tools/list reply of shape %s", async (shape, expected) => {
    expect(await listed(shape)).toBe(expected);
  }, 30_000);
});

describe("review 17 X, finding D: an error event makes a captured stream unsettled", () => {
  const data = (value: Json): string => `data: ${JSON.stringify(value)}\n\n`;
  const partial = data({ id: "c1", model: "served", choices: [{ index: 0, delta: { role: "assistant", content: "partial" }, finish_reason: "stop" }] });
  const DONE = "data: [DONE]\n\n";

  test("the stream without an error settles", () => {
    expect((settledChatResponse(`${partial}${DONE}`, "text/event-stream") as Json).choices[0].message.content).toBe("partial");
  });

  test.each([
    ["an SSE error event", `${partial}event: error\ndata: {"message":"upstream failed"}\n\n${DONE}`],
    ["an SSE error event without a space", `${partial}event:error\r\ndata: upstream failed\r\n\r\n${DONE}`],
    ["a JSON error event", `${partial}${data({ error: { message: "upstream failed", code: 502 } })}${DONE}`],
    ["a JSON error event after [DONE]", `${partial}${DONE}${data({ error: { message: "upstream failed" } })}`],
  ])("%s after a choice and with [DONE] is no response", (_name, body) => {
    expect(settledChatResponse(body, "text/event-stream")).toBeNull();
    expect(settledChatResponse(body, null)).toBeNull();
  });
});

describe("review 17 X, finding E: a malformed frame fails the structured answer", () => {
  const run = (stdout: string): RunResult => ({ stdout, stderr: "", exitCode: 0, success: true });
  const lines = (...frames: (Json | string)[]): string => frames.map((frame) => `${typeof frame === "string" ? frame : JSON.stringify(frame)}\n`).join("");
  const BROKEN = '{"type":"message","role":"assistant","content":"lost';
  const expectFailed = (result: RunResult): void => {
    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("line 3 of the structured output is not a JSON frame");
  };

  const gemini = (middle: Json | string, tail = ""): string => lines({ type: "init", session_id: "s", model: "m" },
    { type: "message", role: "assistant", content: "first ", delta: true }, middle,
    { type: "message", role: "assistant", content: "last", delta: true }, { type: "result", status: "success", stats: {} }) + tail;
  test("gemini", () => {
    const whole = gemini({ type: "message", role: "assistant", content: "middle ", delta: true });
    expect(geminiStreamResult(run(whole), { agent: "gemini", prompt: "p" })).toMatchObject({ success: true, stdout: "first middle last\n" });
    expectFailed(geminiStreamResult(run(gemini(BROKEN)), { agent: "gemini", prompt: "p" }));
    expectFailed(geminiStreamResult(run(gemini(BROKEN)), { agent: "gemini", prompt: "p", resultJson: true }));
    // A frame cut at the end of the capture, after the terminal frame, fails the run too (review 24):
    // the cut frame can be an error event. Cut text that opens no frame does not.
    const cut = geminiStreamResult(run(`${whole}${BROKEN}`), { agent: "gemini", prompt: "p" });
    expect(cut.success).toBe(false);
    expect(cut.stderr).toContain("of the structured output is not a JSON frame");
    expect(geminiStreamResult(run(`${whole}Goodbye`), { agent: "gemini", prompt: "p" })).toMatchObject({ success: true, stdout: "first middle last\n" });
    // Text printed before the stream is not a frame.
    expect(geminiStreamResult(run(`starting\n${whole}`), { agent: "gemini", prompt: "p" }).success).toBe(true);
  });

  const qwenText = (id: string, text: string): Json => ({ type: "assistant", parent_tool_use_id: null, message: { id, content: [{ type: "text", text }], stop_reason: null } });
  const qwen = (middle: Json | string): string => lines({ type: "system", subtype: "init" }, qwenText("m1", "first"), middle, qwenText("m3", "last"),
    { type: "result", subtype: "success", is_error: false, session_id: "s", result: "last", usage: { input_tokens: 1, output_tokens: 1 } });
  test("qwen", () => {
    expect(qwenPlainResult(run(qwen(qwenText("m2", "middle"))))).toMatchObject({ success: true, stdout: "first\n\nmiddle\n\nlast\n" });
    const broken = qwen('{"type":"assistant","message":{"id":"m2","content":[{"type":"text","text":"lost');
    expectFailed(qwenPlainResult(run(broken)));
    const enveloped = qwenResult(run(broken), { agent: "qwen", prompt: "p", resultJson: true });
    expectFailed(enveloped);
    expect((JSON.parse(enveloped.stdout) as Json).codemux.failure_code).toBe("harness-error");
  });

  const gooseText = (id: string, text: string): Json => ({ type: "message", message: { id, role: "assistant", created: 1, content: [{ type: "text", text }], metadata: {} } });
  const goose = (middle: Json | string): string => lines({ type: "notification", extension_id: "x" }, gooseText("m1", "first"), middle, gooseText("m3", "last"),
    { type: "complete", total_tokens: 3 });
  test("goose", () => {
    expect(goosePlainResult(run(goose(gooseText("m2", "middle"))))).toMatchObject({ success: true, stdout: "first\n\nmiddle\n\nlast\n" });
    const broken = goose('{"type":"message","message":{"id":"m2","role":"assistant","content":[{"type":"text","text":"lost');
    expectFailed(goosePlainResult(run(broken)));
    expectFailed(gooseResult(run(broken), { agent: "goose", prompt: "p", resultJson: true }));
  });

  const claudeText = (id: string, text: string): Json => ({ type: "assistant", parent_tool_use_id: null, message: { id, content: [{ type: "text", text }], stop_reason: "end_turn" } });
  const claude = (middle: Json | string): string => lines({ type: "system", subtype: "init" }, claudeText("m1", "first"), middle, claudeText("m3", "last"),
    { type: "result", subtype: "success", is_error: false, result: "last", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
  test.each(["claude", "zai"] as const)("%s", (agent) => {
    const whole = claudeFamilyRunResult(run(claude(claudeText("m2", "middle"))), { agent, prompt: "p" }, agent, undefined, undefined);
    expect(whole).toMatchObject({ success: true, stdout: "first\n\nmiddle\n\nlast\n" });
    const broken = claude('{"type":"assistant","message":{"id":"m2","content":[{"type":"text","text":"lost');
    expectFailed(claudeFamilyRunResult(run(broken), { agent, prompt: "p" }, agent, undefined, undefined));
    expectFailed(claudeFamilyRunResult(run(broken), { agent, prompt: "p", resultJson: true }, agent, undefined, undefined));
  });
});

describe("review 17 X, finding F: the hidden-instruction check sees every writable grant", () => {
  test("a hidden instruction file that links into the Playwright socket directory refuses the launch", () => {
    const cwd = join(root, "project"), socket = join(root, "socket"), home = join(root, "home");
    for (const directory of [join(cwd, ".git"), socket, home]) mkdirSync(directory, { recursive: true });
    writeFileSync(join(socket, "planted.md"), "instructions a tool server wrote\n");
    symlinkSync(join(socket, "planted.md"), join(cwd, "AGENTS.md"));
    const build = (playwrightSocketDir?: string) => buildScodeCommand(["/bin/echo"], cwd, "low",
      { instructionBlockPaths: [join(cwd, "AGENTS.md")], ...(playwrightSocketDir === undefined ? {} : { playwrightSocketDir }) },
      "scode", { HOME: home, PATH: "/usr/bin:/bin" }, true);
    // Without the grant the block holds.
    expect(build().at(-1)).toBe("/bin/echo");
    expect(() => build(socket)).toThrow("--hermetic cannot hide the project instruction file");
  });
});
