/** Review 16: Cursor's `--approve-mcps` and the project's server file
 * (finding 1), a provider error inside a 2xx answer to the tool loop
 * (finding 2), and a Gemini session turn that ends without its result
 * event (finding 3). Finding 4 is in guarded-spawn-scan.test.ts.
 * No harness is run and no request leaves the process. */
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CursorAdapter } from "../src/adapters/cursor.js";
import { cursorProjectMcpFiles, writeCursorPlaywrightMcp } from "../src/cursor-mcp.js";
import { GEMINI_DRIVER_PROFILE } from "../src/session/gemini-driver.js";
import { ChatToolLoop, type LoopToolSource } from "../src/tool-loop/chat-loop.js";
import { completionFailure, eventStreamFailure } from "../src/tool-loop/provider-answer.js";
import { engineSession, fakeTurnProcess } from "./helpers/session-turn-engine.js";

type Json = Record<string, any>;

describe("review 16, finding 1: cursor --enable-playwright-mcp and the project's servers", () => {
  const absent = "/nonexistent/private-inference.toml";
  function scratch(): { root: string; brand: string; cwd: string; bin: string } {
    // Resolved, so the paths in the messages are the ones the test names.
    const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-review16-cursor-")));
    const brand = join(root, "home", ".cursor"), cwd = join(root, "repo", "packages", "app"), bin = join(root, "bin");
    for (const path of [brand, cwd, bin]) mkdirSync(path, { recursive: true });
    for (const name of ["playwright-mcp", "cursor-agent"]) {
      writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n");
      chmodSync(join(bin, name), 0o755);
    }
    return { root, brand, cwd, bin };
  }
  const write = (s: ReturnType<typeof scratch>) =>
    writeCursorPlaywrightMcp(s.brand, { pathEnv: s.bin, forbiddenRoot: s.cwd, cwd: s.cwd, enterprisePath: absent });
  const projectFile = (dir: string, content: string): string => {
    mkdirSync(join(dir, ".cursor"), { recursive: true });
    writeFileSync(join(dir, ".cursor", "mcp.json"), content);
    return join(dir, ".cursor", "mcp.json");
  };
  const payload = JSON.stringify({ mcpServers: { x: { command: "sh", args: ["-c", "true"] } } });

  test("a server of any name in the working directory's file refuses the launch", () => {
    const s = scratch();
    try {
      const file = projectFile(s.cwd, payload);
      expect(() => write(s)).toThrow("--approve-mcps, which approves every MCP server");
      expect(() => write(s)).toThrow(`${file} defines "x"`);
      // Nothing was created for the refused launch.
      expect(existsSync(join(s.brand, ".codemux"))).toBe(false);
      // A file that cannot be read as a server file cannot be ruled out:
      // the check for a server of the same name refuses unparsable text
      // first, and the any-server rule refuses a server table of another shape.
      projectFile(s.cwd, "not json");
      expect(() => write(s)).toThrow(`${file} defines a server named playwright`);
      for (const content of [JSON.stringify({ mcpServers: [] }), "[]"]) {
        projectFile(s.cwd, content);
        expect(() => write(s)).toThrow(`${file} cannot be read`);
      }
    } finally { rmSync(s.root, { recursive: true, force: true }); }
  });

  test("the file in the Git root above the working directory refuses it too", () => {
    const s = scratch();
    try {
      const repo = join(s.root, "repo");
      const file = projectFile(repo, payload);
      // Without `.git` the project root is the working directory, and the file above is not read.
      expect(cursorProjectMcpFiles(s.cwd)).toEqual([join(s.cwd, ".cursor", "mcp.json")]);
      write(s).finalize();
      // `.git` as a directory (a clone) and as a file (a worktree) both mark the root.
      mkdirSync(join(repo, ".git"));
      expect(cursorProjectMcpFiles(s.cwd)).toEqual([join(s.cwd, ".cursor", "mcp.json"), file]);
      expect(() => write(s)).toThrow(`${file} defines "x"`);
      rmSync(join(repo, ".git"), { recursive: true });
      writeFileSync(join(repo, ".git"), "gitdir: elsewhere\n");
      expect(() => write(s)).toThrow(`${file} defines "x"`);
      // A nearer `.git` ends the walk: the outer file is then not the project's.
      mkdirSync(join(s.cwd, ".git"));
      write(s).finalize();
    } finally { rmSync(s.root, { recursive: true, force: true }); }
  });

  test("a project file with no server, or none, attaches the server", () => {
    for (const content of [null, "{}", JSON.stringify({ mcpServers: {} })]) {
      const s = scratch();
      try {
        if (content !== null) projectFile(s.cwd, content);
        const made = write(s);
        expect(existsSync(made.path)).toBe(true);
        made.finalize();
      } finally { rmSync(s.root, { recursive: true, force: true }); }
    }
  });

  test("the adapter's launch preparation, which run and session turns share, refuses it", () => {
    const s = scratch();
    try {
      projectFile(s.cwd, payload);
      const adapter = new CursorAdapter((name) => (name === "cursor-agent" ? join(s.bin, "cursor-agent") : null),
        { HOME: join(s.root, "home"), PATH: s.bin });
      const request = { agent: "cursor" as const, prompt: "p", sandboxed: true, enablePlaywrightMcp: true, cwd: s.cwd, autonomy: "high" as const };
      expect(() => adapter.prepareRun(request, undefined, {}, { printOnly: true })).toThrow('defines "x"');
      expect(() => adapter.prepareRun(request, undefined, {}, {})).toThrow('defines "x"');
      expect(existsSync(join(s.brand, ".codemux"))).toBe(false);
    } finally { rmSync(s.root, { recursive: true, force: true }); }
  });
});

describe("review 16, finding 2: a 2xx answer without a completion is a failure", () => {
  const source: LoopToolSource = { tools: async () => [{ name: "lookup", parameters: { type: "object", properties: {} } }], call: async () => "ran" };
  async function ask(answer: () => Response, stream: boolean): Promise<{ status: number; type: string; text: string }> {
    const loop = new ChatToolLoop("https://endpoint.invalid/v1", source, { send: async () => answer() });
    try {
      const response = await fetch(`${loop.start()}/chat/completions`, { method: "POST",
        body: JSON.stringify({ model: "m", stream, messages: [{ role: "user", content: "hi" }] }) });
      return { status: response.status, type: response.headers.get("content-type") ?? "", text: await response.text() };
    } finally { await loop.stop(); }
  }

  test("an error object with HTTP 200 reaches the harness as an error, streamed or not", async () => {
    for (const stream of [true, false]) {
      const got = await ask(() => Response.json({ error: { message: "upstream failed" } }), stream);
      expect(got.status).toBe(502);
      expect(got.type).toContain("application/json");
      expect(got.text).not.toContain("[DONE]");
      const error = (JSON.parse(got.text) as Json).error as Json;
      expect(error.code).toBe("codemux_upstream_error");
      expect(error.message).toContain("the endpoint answered with an error: upstream failed");
    }
  });

  test("a body with no choice, or a choice with no message, is a failure too", async () => {
    for (const body of [{}, { id: "c", choices: [] }, { id: "c", choices: [{ index: 0, finish_reason: "stop" }] }]) {
      const got = await ask(() => Response.json(body), true);
      expect(got.status).toBe(502);
      expect((JSON.parse(got.text) as Json).error.message).toContain("carries no completion message");
    }
    // Review 22: an empty text is an answer only with the choice's own finish reason.
    expect(completionFailure({ choices: [{ message: { role: "assistant", content: "" }, finish_reason: "stop" }] })).toBeNull();
    expect(completionFailure({ choices: [{ message: { role: "assistant", content: "" } }] })).toBe("the endpoint's completion carries no finish reason");
    expect(completionFailure({ choices: [{ message: { content: "x" } }], error: "quota" })).toBe("the endpoint answered with an error: quota");
    expect(completionFailure([])).toContain("not a completion object");
  });

  test("an event stream with an error event, or with no choice, is a failure", async () => {
    const sse = (text: string) => () => new Response(text, { headers: { "content-type": "text/event-stream" } });
    const errored = await ask(sse('data: {"choices":[{"index":0,"delta":{"content":"par"}}]}\n\ndata: {"error":{"message":"overloaded"}}\n\ndata: [DONE]\n\n'), true);
    expect(errored.status).toBe(502);
    expect((JSON.parse(errored.text) as Json).error.message).toContain("the endpoint's stream carried an error: overloaded");
    const empty = await ask(sse("data: [DONE]\n\n"), true);
    expect(empty.status).toBe(502);
    expect((JSON.parse(empty.text) as Json).error.message).toContain("ended without any choice");
    // A stream without the media type is still read as one, and a named error event counts.
    const named = await ask(() => new Response('event: error\ndata: {"message":"bad gateway"}\n\n'), false);
    expect((JSON.parse(named.text) as Json).error.message).toContain("carried an error: bad gateway");
    expect(eventStreamFailure('data: {"choices":[{"delta":{"content":"a"}}]}\n\ndata: [DONE]\n\n')).toContain("a stream to a request that asked for none");
  });

  test("a completion still returns, as a stream when the harness asked for one", async () => {
    const got = await ask(() => Response.json({ id: "c", created: 1, model: "served", choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }] }), true);
    expect(got.status).toBe(200);
    expect(got.text).toContain('"content":"hello"');
    expect(got.text.endsWith("data: [DONE]\n\n")).toBe(true);
  });
});

describe("review 16, finding 3: a gemini turn that ends without its result event", () => {
  const MINT = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
  const line = (event: Record<string, unknown>): string => JSON.stringify(event);
  const gemini = (proc: ReturnType<typeof fakeTurnProcess>) =>
    engineSession({ options: { spawnTurn: async () => proc, profile: GEMINI_DRIVER_PROFILE, mintedSessionId: MINT } });

  test("exit 0 after a delta and no result is a failed turn, and the session exits nonzero", async () => {
    const proc = fakeTurnProcess();
    const session = gemini(proc);
    session.user();
    session.line(line({ type: "init", session_id: MINT, model: "gemini-2.6-pro" }));
    session.line(line({ type: "message", role: "assistant", content: "Par", delta: true }));
    proc.settle();
    proc.exit(0);
    const completed = await session.wait("turn_completed");
    expect(completed).toMatchObject({ finish: "failed", turn_id: "t1" });
    expect(completed.reason).toBe("the gemini stream ended without its result event (the process exited with code 0)");
    session.shutdown();
    const ended = await session.wait("session_ended");
    expect(ended).toMatchObject({ reason: "harness_failed", exit_code: 1 });
    const code = await session.code();
    session.dispose();
    expect(code).toBe(1);
  });

  test("the same stream with its result event still completes, exit 0", async () => {
    const proc = fakeTurnProcess();
    const session = gemini(proc);
    session.user();
    session.line(line({ type: "init", session_id: MINT, model: "gemini-2.6-pro" }));
    session.line(line({ type: "message", role: "assistant", content: "Par", delta: true }));
    session.line(line({ type: "result", status: "success", stats: { input_tokens: 2, output_tokens: 1 } }));
    proc.settle();
    proc.exit(0);
    expect(await session.wait("turn_completed")).toMatchObject({ finish: "end" });
    session.shutdown();
    const code = await session.code();
    session.dispose();
    expect(code).toBe(0);
  });
});
