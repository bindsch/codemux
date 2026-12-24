/** codemux's MCP tool filter (src/mcp-tool-filter.ts, the process in
 * src/mcp-tool-filter-main.ts): what it removes from the inventory, which
 * calls it refuses, and that everything else passes unchanged. The
 * process tests start the real filter, by the command codemux hands a
 * harness, in front of a fixture server. */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { McpLineFrames, McpLineTooLongError } from "../src/mcp-line-frames.js";
import { DENIED_TOOL_ERROR_CODE, isDeniedTool, McpServerLineError, McpToolFilter, PARSE_ERROR_CODE } from "../src/mcp-tool-filter.js";
import { parseFilterArguments } from "../src/mcp-tool-filter-main.js";
import { filteredServerCommand, MCP_TOOL_FILTER_SCRIPT, PLAYWRIGHT_FILTER_RULE, playwrightServerCommand, toolFilterFiles, toolFilterRuntime } from "../src/playwright-code-filter.js";
import { buildScodeCommand, type SandboxOptions } from "../src/sandbox.js";
import { hiddenFromLinuxSandbox } from "../src/sandbox-command.js";
import { resolveSandboxOptionsForAgent } from "../src/sandbox-policy.js";
import { McpStdioClient } from "../src/tool-loop/mcp-stdio.js";

type Json = Record<string, any>;

const RULE = { names: ["browser_run_code_unsafe", "browser_run_code"], prefixes: ["browser_run_code"] };
const FIXTURE = join(import.meta.dir, "fixtures", "mcp-paged-tools.ts");
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/fix/mcp-tool-filter-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the rule", () => {
  const filter = new McpToolFilter(RULE);

  test("a tool is denied by exact name or by prefix", () => {
    expect(["browser_run_code", "browser_run_code_unsafe", "browser_run_code_v3", "browser_navigate", "run_code", "", 7, undefined, null].map((name) => isDeniedTool(RULE, name)))
      .toEqual([true, true, true, false, false, false, false, false, false]);
    expect(isDeniedTool({ names: ["exact"], prefixes: [] }, "exact")).toBe(true);
    expect(isDeniedTool({ names: ["exact"], prefixes: [] }, "exact_more")).toBe(false);
  });

  test("every tools/list page loses the denied tools and keeps its cursor and the rest", () => {
    const page = { jsonrpc: "2.0", id: 4, result: { tools: [{ name: "browser_navigate", inputSchema: {} }, { name: "browser_run_code_unsafe" }, { name: "browser_run_code_next" }, "not an object"], nextCursor: "c", _meta: { a: 1 } } };
    expect(JSON.parse(filter.fromServer(JSON.stringify(page)))).toEqual(
      { jsonrpc: "2.0", id: 4, result: { tools: [{ name: "browser_navigate", inputSchema: {} }, "not an object"], nextCursor: "c", _meta: { a: 1 } } });
    // A batch of responses is filtered member by member.
    expect(JSON.parse(filter.fromServer(JSON.stringify([page, { jsonrpc: "2.0", id: 5, result: { tools: [{ name: "browser_run_code" }] } }])))[1].result.tools).toEqual([]);
  });

  test("other server messages pass with the same content", () => {
    for (const message of [
      { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "browser_run_code" }] } },
      { jsonrpc: "2.0", method: "notifications/tools/list_changed" },
      { jsonrpc: "2.0", id: 2, error: { code: -1, message: "x" } },
      { jsonrpc: "2.0", id: 3, result: { tools: "not a list" } },
      7, "text", null,
    ]) expect(JSON.parse(filter.fromServer(JSON.stringify(message)))).toEqual(message);
  });

  test("a server line that is not JSON is an error, never passed on", () => {
    expect(() => filter.fromServer("Listening on stdio")).toThrow(McpServerLineError);
  });

  test("a call of a denied tool is answered with an error and not forwarded", () => {
    for (const name of ["browser_run_code", "browser_run_code_unsafe", "browser_run_code_anything"]) {
      const { forward, reply } = filter.fromClient(JSON.stringify({ jsonrpc: "2.0", id: "a-1", method: "tools/call", params: { name, arguments: { code: "1" } } }));
      expect(forward).toBeNull();
      const error = JSON.parse(reply!) as Json;
      expect(error).toMatchObject({ jsonrpc: "2.0", id: "a-1", error: { code: DENIED_TOOL_ERROR_CODE } });
      expect(error.error.message).toContain(`Unknown tool: ${name}`);
      expect(error.result).toBeUndefined();
    }
    // A notification gets no answer and is not forwarded either.
    expect(filter.fromClient(JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name: "browser_run_code" } }))).toEqual({ forward: null, reply: null });
    // An id of 0 or null is an id.
    expect(JSON.parse(filter.fromClient(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/call", params: { name: "browser_run_code" } })).reply!).id).toBe(0);
  });

  test("the server reads what the rule judged: a repeated key cannot name two tools", () => {
    const line = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"browser_navigate","name":"browser_run_code"}}';
    expect(filter.fromClient(line).forward).toBeNull();
    const other = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"browser_run_code","name":"browser_navigate"}}';
    expect(filter.fromClient(other)).toEqual({ forward: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"browser_navigate"}}', reply: null });
  });

  test("everything else from the client is forwarded", () => {
    for (const message of [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "browser_navigate", arguments: { url: "browser_run_code" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: 7 } },
      { jsonrpc: "2.0", id: 5, method: "tools/call" },
      { jsonrpc: "2.0", id: 6, method: "resources/read", params: { name: "browser_run_code" } },
      { jsonrpc: "2.0", id: 7, result: {} },
      7,
    ]) expect(filter.fromClient(JSON.stringify(message))).toEqual({ forward: JSON.stringify(message), reply: null });
  });

  test("a client line that is not JSON gets a parse error and is not forwarded", () => {
    const { forward, reply } = filter.fromClient('{"method":"tools/call"');
    expect(forward).toBeNull();
    expect(JSON.parse(reply!)).toEqual({ jsonrpc: "2.0", id: null, error: { code: PARSE_ERROR_CODE, message: "Parse error" } });
  });

  test("a batch keeps its allowed members and answers the denied ones", () => {
    const batch = [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser_run_code" } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "browser_click" } },
      { jsonrpc: "2.0", method: "tools/call", params: { name: "browser_run_code_unsafe" } },
    ];
    const { forward, reply } = filter.fromClient(JSON.stringify(batch));
    expect(JSON.parse(forward!)).toEqual([batch[1]]);
    expect((JSON.parse(reply!) as Json[]).map((error) => [error.id, error.error.code])).toEqual([[1, DENIED_TOOL_ERROR_CODE]]);
    expect(filter.fromClient(JSON.stringify([batch[0]])).forward).toBeNull();
  });
});

describe("the framing", () => {
  test("messages split across chunks, with carriage returns and empty lines", () => {
    const frames = new McpLineFrames(16);
    expect(frames.push(Buffer.from('{"a":'))).toEqual([]);
    expect(frames.push(Buffer.from('1}\r\n\n  \n{"b":2}\n{"c"'))).toEqual(['{"a":1}', '{"b":2}']);
    expect(frames.push(Buffer.from(":3}\n"))).toEqual(['{"c":3}']);
  });

  test("a message of exactly the limit passes, and one byte more is refused with or without its newline", () => {
    expect(new McpLineFrames(8).push(Buffer.from("12345678\r\n"))).toEqual(["12345678"]);
    expect(() => new McpLineFrames(8).push(Buffer.from("123456789\n"))).toThrow(McpLineTooLongError);
    expect(() => new McpLineFrames(8).push(Buffer.from("123456789"))).toThrow(McpLineTooLongError);
    const frames = new McpLineFrames(8);
    expect(frames.push(Buffer.from("ab\n12345678"))).toEqual(["ab"]);
    expect(() => frames.push(Buffer.from("9"))).toThrow(McpLineTooLongError);
  });
});

describe("the arguments", () => {
  test("rules, then --, then the server command", () => {
    expect(parseFilterArguments(["--deny-prefix", "p", "--deny-name", "n", "--", "/bin/server", "--", "--flag"]))
      .toEqual({ prefixes: ["p"], names: ["n"], server: ["/bin/server", "--", "--flag"] });
    for (const bad of [[], ["--"], ["--", "/bin/server"], ["--deny-prefix", "p"], ["--deny-prefix", "p", "--"], ["--deny-prefix", "--", "x"], ["--other", "p", "--", "x"], ["--deny-name", "", "--", "x"]]) {
      expect(() => parseFilterArguments(bad)).toThrow();
    }
  });

  test("the command codemux builds: the filter below medium and for no level, the bare server at medium and high", () => {
    for (const level of ["read-only", "low", undefined] as const) {
      const { command, args } = playwrightServerCommand("/opt/pw/playwright-mcp", ["--isolated"], level);
      expect(command).toBe(process.execPath);
      expect(args).toEqual(["--no-env-file", "--no-install", `--config=${join(import.meta.dir, "..", "bunfig.runtime.toml")}`, MCP_TOOL_FILTER_SCRIPT,
        "--deny-prefix", "browser_run_code", "--deny-name", "browser_run_code_unsafe", "--deny-name", "browser_run_code", "--", "/opt/pw/playwright-mcp", "--isolated"]);
      expect(filteredServerCommand([command, ...args])).toEqual(["/opt/pw/playwright-mcp", "--isolated"]);
      expect(parseFilterArguments(args.slice(args.indexOf(MCP_TOOL_FILTER_SCRIPT) + 1)).server).toEqual(["/opt/pw/playwright-mcp", "--isolated"]);
    }
    for (const level of ["medium", "high"] as const) {
      expect(playwrightServerCommand("/opt/pw/playwright-mcp", ["--isolated"], level)).toEqual({ command: "/opt/pw/playwright-mcp", args: ["--isolated"] });
    }
    expect(filteredServerCommand(["/opt/pw/playwright-mcp", "--isolated"])).toBeNull();
    // A filter with another rule is not the Playwright filter.
    expect(filteredServerCommand([process.execPath, MCP_TOOL_FILTER_SCRIPT, "--deny-prefix", "other", "--", "/opt/pw/playwright-mcp"])).toBeNull();
    expect(existsSync(MCP_TOOL_FILTER_SCRIPT)).toBe(true);
    expect(PLAYWRIGHT_FILTER_RULE.length).toBe(6);
  });
});

describe("the process", () => {
  /** The filter as codemux hands it to a harness, in front of the fixture server. */
  const filterArgv = (): string[] => {
    const { command, args } = playwrightServerCommand(process.execPath, [FIXTURE], "low");
    return [command, ...args];
  };
  const environment = (extra: Record<string, string> = {}): Record<string, string | undefined> => ({ ...process.env, ...extra });

  test("a client sees the inventory without the code tools across pages, and its other calls reach the server", async () => {
    const log = join(root, "calls-1.jsonl");
    const client = new McpStdioClient(filterArgv(), environment({ MCP_CALL_LOG: log }), root);
    try {
      await client.start();
      expect((await client.listTools()).map((tool) => tool.name)).toEqual(["browser_navigate", "browser_click"]);
      expect(await client.callTool("browser_click", { ref: "e1" })).toEqual({ content: [{ type: "text", text: "called browser_click" }] });
      for (const name of ["browser_run_code_unsafe", "browser_run_code", "browser_run_code_later_name"]) {
        await expect(client.callTool(name, { code: "process.exit(3)" })).rejects.toThrow(`Unknown tool: ${name}`);
      }
      // The server is still there, and it never saw the denied calls.
      expect(await client.callTool("browser_navigate", { url: "about:blank" })).toEqual({ content: [{ type: "text", text: "called browser_navigate" }] });
      const seen = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Json);
      expect(seen.filter((message) => message.method === "tools/call").map((message) => message.params.name)).toEqual(["browser_click", "browser_navigate"]);
      expect(seen.map((message) => message.method)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/list", "tools/call", "tools/call"]);
    } finally { await client.close(); }
  });

  test("without the filter the same server offers and runs the code tools", async () => {
    const client = new McpStdioClient([process.execPath, FIXTURE], environment(), root);
    try {
      await client.start();
      expect((await client.listTools()).map((tool) => tool.name)).toEqual(["browser_navigate", "browser_run_code_unsafe", "browser_run_code", "browser_run_code_later_name", "browser_click"]);
      expect(await client.callTool("browser_run_code", {})).toEqual({ content: [{ type: "text", text: "called browser_run_code" }] });
    } finally { await client.close(); }
  });

  /** Runs the filter with the given input and returns what it printed and how it ended. */
  const raw = async (input: string, extra: Record<string, string> = {}, argv = filterArgv()): Promise<{ lines: Json[]; code: number; stderr: string }> => {
    const proc = Bun.spawn(argv, { cwd: root, env: environment(extra), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    proc.stdin.write(input);
    await proc.stdin.end();
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { lines: stdout.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Json), code, stderr };
  };
  const line = (message: unknown): string => `${JSON.stringify(message)}\n`;
  const INIT = line({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });

  test("malformed input from the client is answered and the next message still works", async () => {
    const { lines, code } = await raw(`${INIT}{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"browser_run_code"\n${line({ jsonrpc: "2.0", id: 3, method: "ping" })}`);
    // The filter's own answer does not wait for the server's.
    expect(lines.map((message) => `${message.id}:${message.error?.code ?? "ok"}`).sort()).toEqual(["1:ok", "3:ok", `null:${PARSE_ERROR_CODE}`]);
    expect(lines.find((message) => message.id === 3)!.result).toEqual({ echoed: "ping" });
    expect(code).toBe(0);
  });

  test("a server line that is not JSON ends the filter with a failure", async () => {
    const { lines, code, stderr } = await raw(INIT, { MCP_SHAPE: "garbage" });
    expect(lines.map((message) => message.id)).toEqual([1]);
    expect(code).toBe(1);
    expect(stderr).toContain("the MCP server printed a line that is not JSON");
  });

  test("a large message passes whole in both directions", async () => {
    const bytes = 6 * 1024 * 1024;
    const big = "y".repeat(bytes);
    const { lines, code } = await raw(INIT + line({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "browser_type", arguments: { text: big } } }), { MCP_SHAPE: "big", MCP_BIG_BYTES: String(bytes) });
    expect(code).toBe(0);
    expect(lines.map((message) => message.id)).toEqual([1, 2]);
    expect(lines[1]!.result.content[0].text.length).toBe(bytes);
  }, 30_000);

  test("the server's exit ends the filter with the server's status", async () => {
    const proc = Bun.spawn(filterArgv(), { cwd: root, env: environment({ MCP_SHAPE: "exit" }), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    proc.stdin.write(INIT + line({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "browser_click" } }));
    proc.stdin.flush();
    // The input stays open: the exit is the server's doing.
    expect(await proc.exited).toBe(7);
    expect((await new Response(proc.stdout).text()).trim().split("\n").length).toBe(1);
  });

  test("a server that cannot start, and wrong arguments, fail", async () => {
    const { command, args } = playwrightServerCommand(join(root, "no-such-server"), [], "low");
    const missing = await raw(INIT, {}, [command, ...args]);
    expect(missing.code).not.toBe(0);
    expect(missing.lines).toEqual([]);
    const usage = await raw(INIT, {}, [...toolFilterRuntime.command(), "--deny-prefix", "--", process.execPath, FIXTURE]);
    expect(usage.code).toBe(64);
    expect(usage.stderr).toContain("codemux mcp-tool-filter: unexpected argument");
    expect(usage.lines).toEqual([]);
  });

  test("the working directory's bunfig and .env do not reach the filter", async () => {
    const cwd = mkdtempSync(join(root, "project-"));
    const marker = join(cwd, "preloaded");
    await Bun.write(join(cwd, "preload.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\n`);
    await Bun.write(join(cwd, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
    await Bun.write(join(cwd, ".env"), "MCP_SHAPE=garbage\n");
    const { command, args } = playwrightServerCommand("/bin/cat", [], "low");
    const proc = Bun.spawn([command, ...args], { cwd, env: environment(), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    proc.stdin.write(line({ jsonrpc: "2.0", id: 1, method: "ping" }));
    await proc.stdin.end();
    // cat echoes the forwarded request, which the filter passes back.
    expect((await new Response(proc.stdout).text()).trim()).toBe('{"jsonrpc":"2.0","id":1,"method":"ping"}');
    expect(await proc.exited).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("the sandbox", () => {
  const home = mkdtempSync(join(root, "home-")), cwd = mkdtempSync(join(root, "work-"));
  /** The paths the scode argv grants read-only. */
  const readOnly = (options: SandboxOptions, platform: NodeJS.Platform, allowRo = true): string[] => {
    const argv = buildScodeCommand(["/usr/bin/true"], cwd, "low", options, "scode", { HOME: home, PATH: "/usr/bin" }, allowRo, false, false, platform);
    return argv.slice(0, argv.indexOf("--")).flatMap((word, index) => word === "--allow-ro" ? [argv[index + 1]!] : []);
  };

  test("the filter reads the runtime, the empty bunfig and three source files", () => {
    expect(toolFilterFiles()).toEqual([process.execPath, join(import.meta.dir, "..", "bunfig.runtime.toml"), MCP_TOOL_FILTER_SCRIPT,
      join(import.meta.dir, "..", "src", "mcp-tool-filter.ts"), join(import.meta.dir, "..", "src", "mcp-line-frames.ts")].map((file) => realpathSync(file)));
  });

  test("a Linux launch that attaches the server grants the filter's hidden files read-only, and no other launch does", () => {
    // The test home and project hold none of them, so each one outside the system roots is hidden.
    const hidden = toolFilterFiles().filter((file) => hiddenFromLinuxSandbox(file, [home, cwd]));
    expect(hidden).toContain(realpathSync(MCP_TOOL_FILTER_SCRIPT));
    expect(readOnly({ playwrightMcp: true }, "linux")).toEqual(hidden);
    expect(readOnly({}, "linux")).toEqual([]);
    // macOS shows the files outside strict; an untrusted launch and a scode without read-only grants get none.
    expect(readOnly({ playwrightMcp: true }, "darwin")).toEqual([]);
    expect(readOnly({ playwrightMcp: true, trust: "untrusted" }, "linux")).toEqual([]);
    expect(readOnly({ playwrightMcp: true }, "linux", false)).toEqual([]);
    expect(resolveSandboxOptionsForAgent("goose", "low", { playwrightMcp: true }).playwrightMcp).toBe(true);
    expect(resolveSandboxOptionsForAgent("goose", "low", {}).playwrightMcp).toBeUndefined();
  });
});
