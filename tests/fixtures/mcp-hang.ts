/**
 * A stdio MCP server whose one tool never answers. It appends the request
 * ID of every cancellation notice it receives to the file named by
 * MCP_HANG_LOG, so a test sees that the client cancelled the call.
 */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = process.env.MCP_HANG_LOG ?? "";
const reply = (id: unknown, result: unknown): void => { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`); };

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line) as { id?: unknown; method?: string; params?: { requestId?: unknown } };
  if (message.method === "initialize") reply(message.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "hang", version: "1" } });
  else if (message.method === "tools/list") reply(message.id, { tools: [{ name: "wait", inputSchema: { type: "object", properties: {} } }] });
  else if (message.method === "notifications/cancelled") appendFileSync(log, `${JSON.stringify(message.params?.requestId)}\n`);
  // tools/call: no answer.
});
