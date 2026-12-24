/**
 * A stdio MCP server that completes the handshake and then misbehaves in
 * the way MCP_INVENTORY names:
 * - missing: answers tools/list with a result that has no `tools`;
 * - scalar: answers tools/list with `tools` that is a string;
 * - nameless: answers tools/list with a tool that has no name;
 * - cursor: answers tools/list with a `nextCursor` that is a number;
 * - deaf: answers tools/list with one tool, then stops reading its input
 *   and stays alive, so a later request gets no reply.
 */
const shape = process.env.MCP_INVENTORY ?? "";
const print = (message: unknown): void => { process.stdout.write(`${JSON.stringify(message)}\n`); };
const PAGES: Record<string, unknown> = {
  missing: {},
  scalar: { tools: "browser_navigate" },
  nameless: { tools: [{ description: "no name" }] },
  cursor: { tools: [], nextCursor: 7 },
  deaf: { tools: [{ name: "browser_navigate", inputSchema: { type: "object", properties: {} } }] },
};

let buffer = "";
const onData = (chunk: Buffer): void => {
  buffer += chunk.toString("utf8");
  let newline: number;
  while ((newline = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.trim() === "") continue;
    const message = JSON.parse(line) as { id?: unknown; method?: string };
    if (message.id === undefined) continue;
    if (message.method === "initialize") {
      print({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "inventory", version: "1" } } });
    } else if (message.method === "tools/list") {
      print({ jsonrpc: "2.0", id: message.id, result: PAGES[shape] ?? { tools: [] } });
      if (shape === "deaf") { process.stdin.off("data", onData); process.stdin.pause(); }
    }
  }
};
process.stdin.on("data", onData);
setInterval(() => {}, 1000);
