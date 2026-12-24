/**
 * A stdio MCP server that breaks the protocol in the way MCP_MODE names:
 * - eof: closes its stdout at the first request and stays alive;
 * - garbage: answers the first request with a line that is not JSON and stays alive;
 * - pages: completes the handshake, then answers tools/list with one tool
 *   and a new cursor per page, MCP_PAGES pages in all;
 * - repeat: completes the handshake, then answers every tools/list with the same cursor.
 * With MCP_LINE_BYTES set, the answer to initialize is a line of exactly
 * that many bytes, not counting its newline.
 * It appends one line per tools/list request to the file named by MCP_LOG.
 */
import { appendFileSync, closeSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.env.MCP_MODE ?? "";
const pages = Number(process.env.MCP_PAGES ?? "0");
const log = process.env.MCP_LOG ?? "";
const lineBytes = Number(process.env.MCP_LINE_BYTES ?? "0");
const reply = (id: unknown, result: unknown): void => { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`); };

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line) as { id?: unknown; method?: string; params?: { cursor?: string } };
  if (message.id === undefined) return;
  if (mode === "eof") { closeSync(1); return; }
  if (mode === "garbage") { process.stdout.write("starting the server...\n"); return; }
  if (message.method === "initialize" && lineBytes > 0) {
    // The answer padded so that the line, without its newline, has exactly MCP_LINE_BYTES bytes.
    const result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "misbehave", version: "1" }, pad: "" };
    const bare = Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    result.pad = "a".repeat(lineBytes - bare);
    reply(message.id, result);
    return;
  }
  if (message.method === "initialize") {
    reply(message.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "misbehave", version: "1" } });
    return;
  }
  if (message.method !== "tools/list") return;
  if (log !== "") appendFileSync(log, `${message.params?.cursor ?? "first"}\n`);
  const page = message.params?.cursor === undefined ? 1 : Number(message.params.cursor);
  const tool = { name: `tool_${page}`, inputSchema: { type: "object", properties: {} } };
  if (mode === "repeat") reply(message.id, { tools: [tool], nextCursor: "7" });
  else reply(message.id, { tools: [tool], ...(page < pages ? { nextCursor: String(page + 1) } : {}) });
});
// Stays alive after its stdout is gone, as a server with other work would.
setInterval(() => {}, 1000);
