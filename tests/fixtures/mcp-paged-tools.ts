/**
 * A stdio MCP server for the tool filter's tests. Its inventory comes in
 * two pages, with a code-execution tool on each. Every tools/call is
 * recorded in the file MCP_CALL_LOG names and answered with the tool's
 * name. MCP_SHAPE selects one misbehavior:
 * - garbage: prints a line that is not JSON after the handshake;
 * - big: answers tools/call with a text of MCP_BIG_BYTES bytes;
 * - exit: exits with status 7 on the first tools/call.
 */
import { appendFileSync } from "node:fs";

const shape = process.env.MCP_SHAPE ?? "";
const log = process.env.MCP_CALL_LOG;
const print = (message: unknown): void => { process.stdout.write(`${JSON.stringify(message)}\n`); };
const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object", properties: {} } });
const PAGES: Record<string, unknown> = {
  first: { tools: [tool("browser_navigate"), tool("browser_run_code_unsafe")], nextCursor: "page-2" },
  "page-2": { tools: [tool("browser_run_code"), tool("browser_run_code_later_name"), tool("browser_click")] },
};

let buffer = "";
process.stdin.on("data", (chunk: Buffer) => {
  buffer += chunk.toString("utf8");
  let newline: number;
  while ((newline = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.trim() === "") continue;
    const parsed = JSON.parse(line) as unknown;
    for (const message of (Array.isArray(parsed) ? parsed : [parsed]) as { id?: unknown; method?: string; params?: { name?: string; cursor?: string } }[]) {
      if (log !== undefined) appendFileSync(log, `${JSON.stringify(message)}\n`);
      if (message.id === undefined) continue;
      if (message.method === "initialize") {
        print({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "paged", version: "1" } } });
        if (shape === "garbage") process.stdout.write("this line is not JSON\n");
      } else if (message.method === "tools/list") {
        print({ jsonrpc: "2.0", id: message.id, result: PAGES[message.params?.cursor ?? "first"] });
      } else if (message.method === "tools/call") {
        if (shape === "exit") process.exit(7);
        const text = shape === "big" ? "x".repeat(Number(process.env.MCP_BIG_BYTES)) : `called ${message.params?.name}`;
        print({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text }] } });
      } else {
        print({ jsonrpc: "2.0", id: message.id, result: { echoed: message.method } });
      }
    }
  }
});
// No exit call at the end of the input: the process ends when its output has been written.
