/**
 * A stdio MCP server that completes the handshake and then answers
 * tools/list with a reply that is not a JSON-RPC 2.0 response, in the way
 * MCP_REPLY names:
 * - neither: no `result` and no `error`;
 * - both: a `result` and an `error`;
 * - version: a `result` without the `jsonrpc` member;
 * - scalar: a `result` that is a string.
 * Any other value answers with a valid empty tool list.
 */
import { createInterface } from "node:readline";

const shape = process.env.MCP_REPLY ?? "";
const print = (message: unknown): void => { process.stdout.write(`${JSON.stringify(message)}\n`); };

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line) as { id?: unknown; method?: string };
  if (message.id === undefined) return;
  const id = message.id;
  if (message.method === "initialize") {
    print({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "malformed", version: "1" } } });
    return;
  }
  if (message.method !== "tools/list") return;
  if (shape === "neither") print({ jsonrpc: "2.0", id });
  else if (shape === "both") print({ jsonrpc: "2.0", id, result: { tools: [] }, error: { code: -32000, message: "failed" } });
  else if (shape === "version") print({ id, result: { tools: [] } });
  else if (shape === "scalar") print({ jsonrpc: "2.0", id, result: "done" });
  else print({ jsonrpc: "2.0", id, result: { tools: [] } });
});
setInterval(() => {}, 1000);
