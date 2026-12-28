/**
 * The tool filter's process loop (runToolFilter, src/mcp-tool-filter-main.ts)
 * in this process: stand-in streams for the client's side, a real server
 * process on the other. tests/mcp-tool-filter.test.ts runs the same loop
 * as a program; this file covers how it ends and how it holds back a side
 * that writes faster than the other reads.
 */
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { DENIED_TOOL_ERROR_CODE } from "../src/mcp-tool-filter.js";
import { runToolFilter } from "../src/mcp-tool-filter-main.js";

type Json = Record<string, any>;

const FIXTURE = join(import.meta.dir, "fixtures", "mcp-paged-tools.ts");
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/fix/mcp-tool-filter-host-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const RULE = ["--deny-prefix", "browser_run_code", "--"];
const line = (message: unknown): string => `${JSON.stringify(message)}\n`;
/** A server that runs `script` under this runtime. */
const scripted = (script: string): string[] => [process.execPath, "-e", script];
/** A server that prints one line when it is ready and then waits, with `setup` run first. */
const waiting = (setup: string): string[] => scripted(`${setup}; setInterval(() => {}, 1000); console.log(JSON.stringify({ ready: true }));`);

interface Running {
  stdin: PassThrough;
  stdout: PassThrough;
  /** What reached the client so far. */
  out(): string;
  messages(): Json[];
  stderr: string[];
  signals: Map<string, () => void>;
  exited: Promise<number>;
  /** Resolves once the client has received `count` lines. */
  lines(count: number): Promise<void>;
}

function run(server: string[], options: { rule?: string[]; waitMs?: number; clientBuffer?: number; read?: boolean } = {}): Running {
  const stdin = new PassThrough();
  const stdout = new PassThrough(options.clientBuffer === undefined ? {} : { highWaterMark: options.clientBuffer });
  const stderr: string[] = [];
  const signals = new Map<string, () => void>();
  let text = "";
  let ended: ((code: number) => void) | undefined;
  let code: number | undefined;
  const exited = new Promise<number>((resolve) => { ended = resolve; });
  const read = (): void => { stdout.on("data", (chunk: Buffer) => { text += chunk.toString("utf8"); }); };
  if (options.read !== false) read();
  runToolFilter({
    argv: [...(options.rule ?? RULE), ...server], stdin, stdout, stderr: { write: (written: string) => stderr.push(written) },
    // The process's own exit never returns; here the first status is the filter's.
    exit: (status) => { if (code === undefined) { code = status; ended!(status); } },
    onSignal: (signal, handler) => { signals.set(signal, handler); },
    serverExitWaitMs: options.waitMs ?? 3000,
  });
  const out = (): string => text;
  const lines = async (count: number): Promise<void> => {
    for (const until = Date.now() + 20_000; text.split("\n").length - 1 < count;) {
      if (Date.now() > until) throw new Error(`the client received ${JSON.stringify(text.slice(0, 200))}, not ${count} lines`);
      await Bun.sleep(5);
    }
  };
  return { stdin, stdout, out, messages: () => text.split("\n").filter((entry) => entry !== "").map((entry) => JSON.parse(entry) as Json), stderr, signals, exited, lines };
}

test("wrong arguments end the filter with status 64 and a usage line, before any server starts", async () => {
  const marker = join(root, "started-by-usage-error");
  const filter = run(scripted(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`), { rule: ["--deny-prefix", "--"] });
  expect(await filter.exited).toBe(64);
  expect(filter.stderr).toEqual(['codemux mcp-tool-filter: unexpected argument "--deny-prefix"\n']);
  await Bun.sleep(200);
  expect(existsSync(marker)).toBe(false);
});

test("a client's session: the inventory loses the denied tools, a denied call is answered by the filter, and the end of the input ends the filter with 0", async () => {
  const log = join(root, "calls.jsonl");
  const previous = process.env.MCP_CALL_LOG;
  process.env.MCP_CALL_LOG = log;
  let filter: Running;
  try { filter = run([process.execPath, FIXTURE]); } finally { if (previous === undefined) delete process.env.MCP_CALL_LOG; else process.env.MCP_CALL_LOG = previous; }
  filter.stdin.write(line({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + line({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
  filter.stdin.write(line({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "browser_run_code", arguments: {} } }));
  filter.stdin.write(line({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "browser_navigate", arguments: {} } }));
  // The last message has no newline: it is judged like the others when the input ends.
  filter.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "ping" }));
  expect(await filter.exited).toBe(0);
  const byId = new Map(filter.messages().map((message) => [message.id, message]));
  expect(byId.get(2)!.result.tools.map((tool: Json) => tool.name)).toEqual(["browser_navigate"]);
  expect(byId.get(3)!.error.code).toBe(DENIED_TOOL_ERROR_CODE);
  expect(byId.get(4)!.result).toEqual({ content: [{ type: "text", text: "called browser_navigate" }] });
  expect(byId.get(5)!.result).toEqual({ echoed: "ping" });
  // The server never saw the denied call.
  const seen = readFileSync(log, "utf8").trim().split("\n").map((entry) => JSON.parse(entry) as Json);
  expect(seen.map((message) => message.id)).toEqual([1, 2, 4, 5]);
  expect(filter.stderr).toEqual([]);
});

test("a client message that is not valid UTF-8 ends the filter with 1 and stops the server", async () => {
  const marker = join(root, "term-after-bad-client");
  const filter = run(waiting(`process.on("SIGTERM", () => { require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"); process.exit(0); })`));
  await filter.lines(1);
  filter.stdin.write(Buffer.from([0x7b, 0xff, 0xfe, 0x7d, 0x0a]));
  expect(await filter.exited).toBe(1);
  expect(filter.stderr).toEqual(["codemux mcp-tool-filter: the client sent a message that is not valid UTF-8\n"]);
  expect(existsSync(marker)).toBe(true);
  // A last line without a newline is refused the same way.
  const last = run(waiting(""));
  await last.lines(1);
  last.stdin.end(Buffer.from([0x7b, 0xff]));
  expect(await last.exited).toBe(1);
  expect(last.stderr).toEqual(["codemux mcp-tool-filter: the client sent a message that is not valid UTF-8\n"]);
});

test("a server line the filter cannot judge ends it with 1, with or without a newline, and nothing of it reaches the client", async () => {
  for (const printed of ["this line is not JSON\n", "not json"]) {
    const filter = run(scripted(`process.stdout.write(${JSON.stringify(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })}\n${printed}`)})`));
    expect(await filter.exited).toBe(1);
    expect(filter.out()).toBe('{"jsonrpc":"2.0","id":1,"result":{}}\n');
    expect(filter.stderr.join("")).toContain("the MCP server printed a line that is not JSON");
  }
  // A message that is not UTF-8 names the server as its sender.
  const filter = run(scripted("process.stdout.write(Buffer.from([0x7b, 0xff, 0x7d, 0x0a]))"));
  expect(await filter.exited).toBe(1);
  expect(filter.stderr).toEqual(["codemux mcp-tool-filter: the server sent a message that is not valid UTF-8\n"]);
});

test("a server's valid last line without a newline is forwarded, and the server's status is the filter's", async () => {
  const filter = run(scripted('process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })); process.exitCode = 7;'));
  expect(await filter.exited).toBe(7);
  expect(filter.out()).toBe('{"jsonrpc":"2.0","id":1,"result":{}}\n');
});

test("a server that cannot start ends the filter with 127 and says so", async () => {
  const filter = run([join(root, "no-such-server")]);
  expect(await filter.exited).toBe(127);
  expect(filter.stderr.join("")).toStartWith("codemux mcp-tool-filter: the server did not start: ");
  expect(filter.out()).toBe("");
});

test("a signal to the filter is passed to the server, and the filter ends with 1", async () => {
  const marker = join(root, "got-sigint");
  const filter = run(waiting(`process.on("SIGINT", () => { require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"); process.exit(0); })`));
  await filter.lines(1);
  expect([...filter.signals.keys()].sort()).toEqual(["SIGHUP", "SIGINT", "SIGTERM"]);
  filter.signals.get("SIGINT")!();
  // A second signal while the first is handled changes nothing.
  filter.signals.get("SIGTERM")!();
  expect(await filter.exited).toBe(1);
  expect(readFileSync(marker, "utf8")).toBe("x");
});

test("a server that stays after its input closed is stopped after the wait, and the filter ends with 0", async () => {
  const marker = join(root, "term-after-input-end");
  const filter = run(waiting(`process.on("SIGTERM", () => { require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"); process.exit(0); })`), { waitMs: 150 });
  await filter.lines(1);
  const started = Date.now();
  filter.stdin.end();
  expect(await filter.exited).toBe(0);
  expect(Date.now() - started).toBeGreaterThanOrEqual(140);
  expect(existsSync(marker)).toBe(true);
});

test("a server that ignores the signal is killed after the wait, and the filter still ends with 1", async () => {
  const filter = run(waiting('process.on("SIGTERM", () => {})'), { waitMs: 150 });
  await filter.lines(1);
  const started = Date.now();
  filter.signals.get("SIGTERM")!();
  expect(await filter.exited).toBe(1);
  expect(Date.now() - started).toBeGreaterThanOrEqual(140);
});

test("a client that reads slowly loses no message: the server's output waits for it", async () => {
  // /bin/cat is a server that sends every request back.
  const filter = run(["/bin/cat"], { clientBuffer: 8, read: false });
  const sent = [1, 2, 3, 4].map((id) => line({ jsonrpc: "2.0", id, method: "ping" }));
  filter.stdin.write(sent.join(""));
  await Bun.sleep(150);
  // Nothing was read yet; now the client reads.
  let text = "";
  filter.stdout.on("data", (chunk: Buffer) => { text += chunk.toString("utf8"); });
  filter.stdin.end();
  expect(await filter.exited).toBe(0);
  expect(text).toBe(sent.join(""));
});

test("a server that reads slowly loses no message: the client's input waits for it", async () => {
  const filter = run(["/bin/cat"]);
  const big = line({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser_type", arguments: { text: "y".repeat(2 * 1024 * 1024) } } });
  const small = line({ jsonrpc: "2.0", id: 2, method: "ping" });
  filter.stdin.write(big);
  filter.stdin.write(small);
  filter.stdin.end();
  expect(await filter.exited).toBe(0);
  expect(filter.out().length).toBe(big.length + small.length);
  expect(filter.out().endsWith(small)).toBe(true);
  expect(filter.messages().map((message) => message.id)).toEqual([1, 2]);
});

test("a client that is gone ends the filter with 1 and stops the server", async () => {
  const marker = join(root, "term-after-client-gone");
  const filter = run(waiting(`process.on("SIGTERM", () => { require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"); process.exit(0); })`));
  await filter.lines(1);
  filter.stdout.destroy(new Error("EPIPE"));
  expect(await filter.exited).toBe(1);
  expect(existsSync(marker)).toBe(true);
  expect(filter.stderr).toEqual([]);
});
