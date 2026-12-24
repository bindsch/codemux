/** Review 24, findings 9 and 12. Pi's MCP stdio transport left requests
 * pending when the server closed its output while it stayed alive, and
 * had no request timeout. The tool loop's client already had both; the
 * source check keeps every stdio client with them. And a protobuf uint64
 * above the safe integer range was rounded into a recorded token count.
 * In-memory child processes; no server is started. */
import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { parseAgyModelRequest } from "../src/agy-experiment-evidence.js";
import { createPiMcpStdioTransport } from "../src/pi-mcp-stdio.js";

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; kill(signal: string): boolean; killed: string[] };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.killed = [];
  child.kill = (signal: string) => { child.killed.push(signal); queueMicrotask(() => child.emit("close")); return true; };
  const written: string[] = [];
  child.stdin.on("data", (data: Buffer) => { written.push(data.toString("utf8")); });
  return { child, written, spawn: (() => child) as never };
}

test("a Pi MCP server that closes its output rejects every pending request, while its process stays alive", async () => {
  const { child, written, spawn } = fakeChild();
  const transport = createPiMcpStdioTransport("server", [], spawn);
  const first = transport.request("tools/list");
  const second = transport.request("tools/call", { name: "x" });
  const outcomes = Promise.allSettled([first, second]);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(written.join("")).toContain('"method":"tools/list"');
  // The server closes stdout and does not exit.
  child.stdout.end();
  const settled = await Promise.race([outcomes, new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000))]);
  expect(settled).not.toBeNull();
  for (const outcome of settled!) {
    expect(outcome.status).toBe("rejected");
    expect(String((outcome as PromiseRejectedResult).reason)).toContain("pi MCP server closed its output");
  }
  // The transport is closed for later requests too.
  await expect(transport.request("tools/list")).rejects.toThrow("closed");
});

test("every MCP stdio client bounds a request and handles the end of the server's output", () => {
  const read = (file: string): string => readFileSync(join(import.meta.dir, "..", "src", file), "utf8");
  const pi = read("pi-mcp-stdio.ts");
  expect(pi).toContain('child.stdout.on("end"');
  expect(pi).toContain("const handshakeTimeoutMs = 60_000;");
  expect(pi).toContain("const callTimeoutMs = 10 * 60_000;");
  expect(pi).toMatch(/did not answer \$\{method\} within \$\{limit\} ms/);
  // The function is serialized into the extension: it may name nothing outside itself.
  const body = createPiMcpStdioTransport.toString();
  expect(body).toContain("handshakeTimeoutMs");
  expect(body).not.toMatch(/DEFAULT_[A-Z_]+_MS/);
  const loop = read("tool-loop/mcp-stdio.ts");
  expect(loop).toContain('this.fatal(this.exit ?? new Error("the tool server closed its output"))');
  expect(loop).toMatch(/did not answer \$\{method\} within \$\{limit\} ms/);
  const experiment = read("experiment-server.ts");
  expect(experiment).toContain("experiment MCP stdout closed before run completion");
});

test("a Pi MCP request that gets no answer is rejected at its timeout and cancelled at the server", async () => {
  // The real bounds are minutes; the same function with short bounds shows the behavior.
  const source = createPiMcpStdioTransport.toString().replace(/handshakeTimeoutMs = [\d_]+/, "handshakeTimeoutMs = 30").replace(/callTimeoutMs = [\d_* ]+\d/, "callTimeoutMs = 60");
  // The runtime prints the function in its own spelling; both bounds must have been found.
  expect(source).toContain("handshakeTimeoutMs = 30");
  expect(source).toContain("callTimeoutMs = 60");
  const quick = new Function(`return (${source});`)() as typeof createPiMcpStdioTransport;
  const { written, spawn } = fakeChild();
  const transport = quick("server", [], spawn);
  await expect(transport.request("tools/list")).rejects.toThrow("pi MCP server did not answer tools/list within 30 ms");
  await expect(transport.request("tools/call", { name: "x" })).rejects.toThrow("pi MCP server did not answer tools/call within 60 ms");
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(written.join("").match(/notifications\/cancelled/g)?.length).toBe(2); // allow-british: native MCP method
});

test("a protobuf uint64 above the safe integer range is refused, not rounded into a token count", () => {
  // The review's bytes: ChatModelMetadata usage with input_tokens 9007199254740993.
  expect(() => parseAgyModelRequest(0, Buffer.from("0a0b2209108180808080808010", "hex"))).toThrow("above the safe integer range");
  // The largest safe value still parses exactly: 9007199254740991 = ff ff ff ff ff ff ff 0f.
  const safe = parseAgyModelRequest(0, Buffer.from("0a0b220910ffffffffffffff0f", "hex"));
  expect(safe.usage!.input).toBe(Number.MAX_SAFE_INTEGER);
});
