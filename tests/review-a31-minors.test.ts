/** Review a31, major 3 and the minors: one regression test per finding. Fixtures only; no harness is run. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CursorSpendMonitor, withCursorRecord } from "../src/adapters/cursor-spend.js";
import { aiderGitRoot } from "../src/aider-git-root.js";
import { claudeRecordedRequest, claudeRecordedSpend, recordBudgetLines } from "../src/claude-record-budget.js";
import { gitCertainRoot, gitHeadValid } from "../src/git-certain-root.js";
import { isRedirect } from "../src/http-redirect.js";
import { parseJsonKeepingNumbers, stringifyKeepingNumbers } from "../src/json-numbers.js";
import { runCapturedCommand, type StdoutSink } from "../src/process-runner.js";
import { meterEstimate } from "../src/provider-meter/estimate.js";
import { ProviderMeter, type MeterRecord, type MeterSummary } from "../src/provider-meter/proxy.js";
import { meterTokenCounts } from "../src/provider-meter/usage-fill.js";
import { insideWorkingDirectory } from "../src/session/asking-rule.js";
import { ChatToolLoop } from "../src/tool-loop/chat-loop.js";
import { McpStdioClient } from "../src/tool-loop/mcp-stdio.js";
import type { RunRequest, RunResult } from "../src/types.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-a31-minors-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const meters: ProviderMeter[] = [];
afterEach(async () => {
  for (const made of meters.splice(0)) await made.finish(0);
  for (const server of servers.splice(0)) await server.stop(true);
});
const childEnv = (): Record<string, string> => Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));

// Major 3
test.skipIf(process.platform === "win32")("writeOwnedSync does not block on a FIFO planted at the name: the FIFO is replaced by the file", async () => {
  const path = join(root, "planted-state");
  expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
  // In a child: a blocking open would hold a synchronous call of this process forever.
  const script = `import { writeOwnedSync } from ${JSON.stringify(join(import.meta.dir, "..", "src", "fs-durable.ts"))}; writeOwnedSync(${JSON.stringify(path)}, "state", 0o600);`;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "pipe", env: childEnv() });
  const timer = setTimeout(() => child.kill("SIGKILL"), 8_000);
  const code = await child.exited;
  clearTimeout(timer);
  expect({ code, stderr: await new Response(child.stderr).text() }).toEqual({ code: 0, stderr: "" });
  expect(lstatSync(path).isFile()).toBe(true);
  expect(readFileSync(path, "utf8")).toBe("state");
}, 20_000);

// Minor 4
describe("a `.git` directory whose HEAD git rejects is no root for a harness that asks git", () => {
  const repo = (name: string, head: string | { link: string }): string => {
    const dir = join(root, "git", name);
    mkdirSync(join(dir, ".git", "objects"), { recursive: true });
    mkdirSync(join(dir, ".git", "refs", "heads"), { recursive: true });
    if (typeof head === "string") writeFileSync(join(dir, ".git", "HEAD"), head);
    else symlinkSync(head.link, join(dir, ".git", "HEAD"));
    return dir;
  };
  const gitAnswers = (dir: string): boolean | null => {
    const env = { ...childEnv(), GIT_CEILING_DIRECTORIES: join(root, "git") };
    delete (env as Record<string, string | undefined>).GIT_DIR;
    try { return Bun.spawnSync(["git", "-C", dir, "rev-parse", "--show-toplevel"], { env, stdout: "pipe", stderr: "pipe" }).exitCode === 0; }
    catch { return null; } // no git on this machine
  };

  test("HEAD is judged as git's validate_headref judges it", () => {
    const cases: Array<[string, string | { link: string }, boolean]> = [
      ["garbage", "garbage\n", false], ["empty", "", false], ["ref", "ref: refs/heads/main\n", true], ["ref-tab", "ref:\trefs/heads/main\n", true],
      ["ref-outside", "ref: heads/main\n", false], ["oid", `${"a1".repeat(20)}\n`, true], ["short-oid", `${"a1".repeat(19)}\n`, false],
      ["link", { link: "refs/heads/main" }, true], ["link-outside", { link: "elsewhere" }, false],
    ];
    for (const [name, head, valid] of cases) {
      const dir = repo(name, head);
      expect([name, gitHeadValid(join(dir, ".git", "HEAD"))]).toEqual([name, valid]);
      expect([name, gitCertainRoot(dir)]).toEqual([name, valid]);
      // Git itself, where it is installed, never stops at a directory this test passes.
      const git = gitAnswers(dir);
      if (git !== null && !valid) expect([name, git]).toEqual([name, false]);
    }
    // GitPython accepts any regular HEAD file, so aider's own search still ends there (src/aider-git-root.ts).
    expect(aiderGitRoot(join(root, "git", "garbage"))).toBe("root");
  });
});

// Minors 5 and 6
describe("the process runner keeps the cause of a stop it started", () => {
  const sink = (start: NonNullable<StdoutSink["start"]>): StdoutSink => {
    let kept = "";
    return { start, push(chunk) { kept += chunk; }, finish() { return kept; }, keptBytes() { return kept.length; } };
  };
  const IGNORES_TERM = "process.on('SIGTERM', () => {}); console.log('answer'); await Bun.sleep(60_000)";

  test("a deadline that passes during the grace of a sink's stop does not recast the run as a timeout", async () => {
    // The child ignores SIGTERM, so the kill grace outlasts the 700 ms deadline.
    const result = await runCapturedCommand([process.execPath, "-e", IGNORES_TERM],
      { cwd: process.cwd(), env: {}, timeoutMs: 700, stdoutSink: sink((_write, end, _abort, _cwd, stop) => { end(); setTimeout(() => stop!(), 200); }) });
    expect(result.timedOut).toBeUndefined();
    expect(result.exitCode).not.toBe(124);
    expect(result.success).toBe(false);
    expect(result.stderr).not.toContain("timed out");
  }, 20_000);

  test("a deadline that passes during the grace of a protocol abort leaves the abort as the diagnosis", async () => {
    const run = runCapturedCommand([process.execPath, "-e", IGNORES_TERM],
      { cwd: process.cwd(), env: {}, timeoutMs: 700, stdoutSink: sink((_write, end, abort) => { end(); setTimeout(() => abort(), 200); }) });
    await expect(run).rejects.toThrow("protocol capture aborted");
  }, 20_000);

  test("a stdin write that fails after the runner's own stop does not fail the run", async () => {
    // On SIGTERM the child closes its stdin and exits a little later: the sink's next write meets a closed pipe while the child lives.
    const child = "process.stdin.resume(); process.on('SIGTERM', () => { process.stdin.destroy(); try { require('node:fs').closeSync(0); } catch {} setTimeout(() => process.exit(0), 600); }); console.log('answer'); await Bun.sleep(60_000)";
    const result = await runCapturedCommand([process.execPath, "-e", child], { cwd: process.cwd(), env: {}, timeoutMs: 15_000,
      stdoutSink: sink((write, _end, _abort, _cwd, stop) => { setTimeout(() => { stop!(); const late = setInterval(() => { try { write("x".repeat(70_000)); } catch { clearInterval(late); } }, 50); setTimeout(() => clearInterval(late), 500); }, 200); }) });
    expect(result.stdout).toContain("answer");
    expect(result.exitCode).toBe(0);
  }, 20_000);
});

// Minor 7
test("the MCP client delivers a reply the server wrote just before it exited", async () => {
  // First the reply that reaches the pipe after the exit is seen, on every run; then the plain order, where the two race.
  for (const lateMs of ["200", undefined, undefined, undefined]) {
    const client = new McpStdioClient([process.execPath, join(import.meta.dir, "fixtures", "mcp-reply-exit.ts")], { ...childEnv(), ...(lateMs === undefined ? {} : { MCP_REPLY_LATE_MS: lateMs }) }, process.cwd());
    try {
      await client.start();
      const result = await client.callTool("last", {});
      expect((result.content as Array<{ text: string }>)[0]!.text.length).toBe(1000);
      // After the reply the exit is the reason nothing more is answered.
      await expect(client.callTool("last", {})).rejects.toThrow(/the tool server( exited|'s input failed| closed its output)/);
    } finally { await client.close(); }
  }
}, 60_000);

// Minor 8
test("a request the harness closes after a tool ran is not kept as the loop's failure", async () => {
  let sends = 0;
  const loop = new ChatToolLoop("https://endpoint.invalid/v1", { tools: async () => [{ name: "lookup", parameters: { type: "object", properties: {} } }], call: async () => "ok" }, {
    send: async (request: Request) => {
      if (++sends === 1) {
        return Response.json({ id: "c1", created: 1, model: "served-1", choices: [{ index: 0, finish_reason: "tool_calls",
          message: { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }] } }] });
      }
      // The request that carries the tool result waits until the harness closes its own request.
      return new Promise<Response>((_resolve, reject) => {
        const fail = (): void => reject(new DOMException("The operation was aborted.", "AbortError"));
        if (request.signal.aborted) fail(); else request.signal.addEventListener("abort", fail, { once: true });
      });
    } });
  try {
    const client = new AbortController();
    const asked = fetch(`${loop.start()}/chat/completions`, { method: "POST", signal: client.signal,
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) }).catch((error: unknown) => error);
    for (let waited = 0; sends < 2; waited += 5) { if (waited > 10_000) throw new Error("the second model request was not sent"); await new Promise((resolve) => setTimeout(resolve, 5)); }
    client.abort();
    await asked;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(loop.failureError).toBeNull();
    expect(loop.toolsRanFailure).toBeNull();
  } finally { await loop.stop(); }
});

// Minors 9 and 10
describe("the meter's reading of error and endpoint-charged responses", () => {
  const record = (fields: Partial<MeterRecord>): MeterRecord => ({ path: "/v1/chat/completions", wire: "openai-chat", status: 200, requestedModel: "asked", servedModel: "served",
    usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 1, reportedCostUsd: null, priceKnown: true }, costUsd: 0.5, refused: null, loweredOutputCap: false, complete: true, ...fields });
  const summary = (records: MeterRecord[]): MeterSummary => ({ records, servedModel: null, spentUsd: 0, stop: null, contextRefusals: 0 });

  test("an error response that stated no usage and cost nothing does not disable the token fill", () => {
    const counts = meterTokenCounts(summary([record({ status: 429, usage: null, costUsd: null }), record({})]));
    expect(counts).toEqual({ input_tokens: 10, cached_input_tokens: 0, output_tokens: 1, total_tokens: 11 });
    // An error whose body could not be read may have been billed: the reading is then not the whole run.
    expect(meterTokenCounts(summary([record({ status: 500, usage: null, costUsd: null, complete: false }), record({})]))).toBeNull();
  });

  test("a response that stated only a charge is priced by the endpoint", () => {
    const stated = { price: () => null, priceStated: true };
    expect(meterEstimate(summary([record({ usage: null, costUsd: 0.2 })]), stated)).toEqual({ usd: 0.2, price: "endpoint", reason: null });
    expect(meterEstimate(summary([record({ usage: null, costUsd: 0.2 }), record({})]), stated)).toEqual({ usd: 0.7, price: "stated", reason: null });
  });
});

// Minors 11 and 12
describe("what the provider meter sends on and passes back", () => {
  function upstream(reply: (request: Request, text: string) => Response): string {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: async (request) => reply(request, await request.text()) });
    servers.push(server);
    return `http://127.0.0.1:${server.port}`;
  }
  const meter = (...args: ConstructorParameters<typeof ProviderMeter>): string => { const made = new ProviderMeter(...args); meters.push(made); return made.start(); };

  test("numbers JavaScript cannot hold come back as written", () => {
    const text = '{"seed":12345678901234567890,"schema":{"maximum":9007199254740993,"minimum":-9007199254740993},"big":1e400,"t":0.7,"list":[18446744073709551615,2],"s":"12345678901234567890 1e400"}';
    const body = parseJsonKeepingNumbers(text) as Record<string, unknown>;
    expect(typeof body.seed).toBe("number");
    expect(stringifyKeepingNumbers(body)).toBe(text);
    // A field the caller replaces is written as the new value; the others keep their literals.
    body.seed = 7;
    body.max_tokens = 5;
    expect(stringifyKeepingNumbers(body)).toBe(text.replace("12345678901234567890,", "7,").replace(/}$/, ',"max_tokens":5}'));
    expect(JSON.stringify(JSON.parse(text))).not.toContain("12345678901234567890,");
    expect(parseJsonKeepingNumbers('{"a":1,"b":[1.5,"x"]}')).toEqual({ a: 1, b: [1.5, "x"] });
    expect(() => parseJsonKeepingNumbers('{"a":12345678901234567890')).toThrow();
  });

  test("a request body the meter rewrites reaches the endpoint with its large integers unchanged", async () => {
    const seen: string[] = [];
    const base = meter(upstream((_request, text) => { seen.push(text); return Response.json({ model: "served", choices: [{ message: { content: "OK" } }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } }); }),
      { maxOutputTokens: 5 });
    const sent = '{"model":"asked","max_tokens":100,"seed":12345678901234567890,"messages":[{"role":"user","content":"hi"}]}';
    const response = await fetch(`${base}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: sent });
    expect(response.status).toBe(200);
    await response.text();
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toBe(sent); // the output cap was lowered
    expect(seen[0]).toContain('"seed":12345678901234567890,');
  });

  test("a 304 is passed on, and a redirect is still refused", async () => {
    const base = meter(upstream((request) => new URL(request.url).pathname.endsWith("/models")
      ? new Response(null, { status: 304, headers: { etag: '"v1"' } }) : new Response(null, { status: 302, headers: { location: "https://elsewhere.invalid/v1" } })), {});
    const cached = await fetch(`${base}/models`, { headers: { "if-none-match": '"v1"' } });
    expect(cached.status).toBe(304);
    expect((await fetch(`${base}/models/one`, { redirect: "manual" })).status).toBe(502);
    expect([300, 301, 302, 303, 304, 305, 307, 308].filter((status) => isRedirect({ status }))).toEqual([301, 302, 303, 307, 308]);
  });
});

// Minor 13
test("cursor: a run that answered with no token counts in its result or its chat record fails its spend limit as unpriced", () => {
  const stateRoot = join(root, "cursor-state");
  mkdirSync(stateRoot, { recursive: true });
  const request: RunRequest = { agent: "cursor", prompt: "p", maxBudgetUsd: 1 };
  const answered: RunResult = { stdout: "", stderr: "", exitCode: 0, success: true };
  const read = withCursorRecord(answered, request, "", stateRoot, new CursorSpendMonitor(1, "gpt-6-sol", null, stateRoot, 60_000, 1));
  expect(read.success).toBe(false);
  expect(read.exitCode).toBe(1);
  expect(read.stderr).toContain("neither its result nor Cursor's chat record states its token counts, so the spend limit was not kept");
  // A run that failed before any request has nothing to judge.
  const failed = withCursorRecord({ ...answered, exitCode: 3, success: false }, request, "", stateRoot, new CursorSpendMonitor(1, "gpt-6-sol", null, stateRoot, 60_000, 1));
  expect([failed.exitCode, failed.stderr]).toEqual([3, ""]);
});

// Minor 14
test("claude record: a missing or invalid token count leaves the request unpriced, never priced as zero tokens", () => {
  const MODEL = "claude-opus-4-5";
  const line = (usage: unknown): string => JSON.stringify({ type: "assistant", message: { id: "m1", model: MODEL, usage } });
  expect(claudeRecordedRequest(line({ input_tokens: 10, output_tokens: 40 }))!.request).toEqual({ model: MODEL, input: 10, cacheRead: 0, cacheWrite: 0, output: 40 });
  for (const usage of [{ input_tokens: "10", output_tokens: 40 }, { input_tokens: 10 }, { input_tokens: 10, output_tokens: -1 }, { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 1.5 },
    { input_tokens: 10, output_tokens: 4, cache_creation_input_tokens: null }]) {
    expect(claudeRecordedRequest(line(usage))!.request.uncounted).toBe(true);
  }
  const spend = claudeRecordedSpend([claudeRecordedRequest(line({ input_tokens: 1_000_000 }))!.request]);
  expect(spend).toEqual({ spentUsd: 0, requests: 1, unpriced: null, uncounted: MODEL });
  expect(recordBudgetLines("Claude Code's", { ...spend, stopped: "budget-unpriced" }, 1)[1])
    .toBe(`codemux: the record of a request served by ${MODEL} states no valid token counts, so the request cannot be priced and the spend limit cannot be kept; the TUI was stopped`);
});

// Security minor
test("a low-autonomy read of `link/../secret` is judged where the kernel opens it, not by its text", () => {
  const cwd = join(root, "work"), outside = join(root, "outside");
  mkdirSync(join(outside, "sub"), { recursive: true });
  mkdirSync(join(cwd, "inner"), { recursive: true });
  writeFileSync(join(outside, "secret"), "outside");
  writeFileSync(join(cwd, "secret"), "inside");
  symlinkSync(join(outside, "sub"), join(cwd, "link"));
  // The kernel opens cwd/link/../secret as outside/secret.
  expect(readFileSync(`${cwd}/link/../secret`, "utf8")).toBe("outside");
  expect(insideWorkingDirectory("link/../secret", cwd)).toBe(false);
  expect(insideWorkingDirectory(`${cwd}/link/../secret`, cwd)).toBe(false);
  expect(insideWorkingDirectory("inner/../secret", cwd)).toBe(true);
  expect(insideWorkingDirectory("secret", cwd)).toBe(true);
});
