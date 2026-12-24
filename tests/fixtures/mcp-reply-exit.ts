/**
 * A stdio MCP server that answers its one tool call and exits at once.
 *
 * By default the reply is written with a blocking write and the process
 * ends before the client has read it. With MCP_REPLY_LATE_MS set, the
 * server process ends first and the reply reaches the pipe that many
 * milliseconds later, written by a child that holds the same stdout: the
 * client then sees the exit before the reply on every run.
 */
import { writeSync } from "node:fs";
import { createInterface } from "node:readline";

const frame = (id: unknown, result: unknown): string => `${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`;
const late = process.env.MCP_REPLY_LATE_MS;

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line) as { id?: unknown; method?: string };
  if (message.method === "initialize") writeSync(1, frame(message.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "reply-exit", version: "1" } }));
  else if (message.method === "tools/call") {
    const reply = frame(message.id, { content: [{ type: "text", text: "x".repeat(1000) }] });
    if (late === undefined) writeSync(1, reply);
    else Bun.spawn([process.execPath, "-e", `setTimeout(() => { require("node:fs").writeSync(1, ${JSON.stringify(reply)}); }, ${Number(late)});`], { stdin: "ignore", stdout: "inherit", stderr: "ignore" });
    process.exit(0);
  }
});
