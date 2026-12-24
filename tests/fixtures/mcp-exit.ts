/**
 * A stdio MCP server that completes the handshake and exits on the first
 * request after it, without an answer: a tool server that died mid-run.
 */
import { createInterface } from "node:readline";

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line) as { id?: unknown; method?: string };
  if (message.method === "initialize") {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id,
      result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "exit", version: "1" } } })}\n`);
  } else if (message.id !== undefined) process.exit(3);
});
