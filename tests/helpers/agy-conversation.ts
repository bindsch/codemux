// A synthetic agy conversation database for tests: the gen_metadata rows
// agy 1.5.25 writes, encoded field by field (src/agy-experiment-evidence.ts
// documents the layout).
import { Database } from "bun:sqlite";

function varint(value: number): Buffer {
  const bytes: number[] = [];
  let rest = BigInt(value);
  do { const byte = Number(rest & 0x7fn); rest >>= 7n; bytes.push(rest ? byte | 0x80 : byte); } while (rest);
  return Buffer.from(bytes);
}
const bytesField = (number: number, value: Buffer | string): Buffer => {
  const body = typeof value === "string" ? Buffer.from(value) : value;
  return Buffer.concat([varint((number << 3) | 2), varint(body.length), body]);
};
const intField = (number: number, value: number): Buffer => Buffer.concat([varint(number << 3), varint(value)]);

export interface SyntheticTool { name: string; description?: string; schema: unknown }
export interface SyntheticCall { id: string; name: string; arguments: unknown; step: number; result?: string; isError?: boolean }

/** One model request: its tool declarations, then each call followed by
 * its result message when it has one. */
export function agyModelRequestBytes(tools: readonly SyntheticTool[], calls: readonly SyntheticCall[], responseModel: string | null = "gemini-4-hydrogen",
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }): Buffer {
  const parts: Buffer[] = [bytesField(1, "system prompt")];
  // ModelUsageStats: the model enum (1) is on every row; the counts only on an answered one.
  if (usage) parts.push(bytesField(4, Buffer.concat([intField(1, 1527),
    ...([[2, usage.input], [3, usage.output], [4, usage.cacheWrite], [5, usage.cacheRead]] as const)
      .flatMap(([number, value]) => value === undefined ? [] : [intField(number, value)])])));
  parts.push(bytesField(2, Buffer.concat([intField(2, 1), bytesField(3, "<USER_REQUEST>")])));
  for (const call of calls) {
    const toolCall = Buffer.concat([bytesField(1, call.id), bytesField(2, call.name),
      bytesField(3, typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments))]);
    parts.push(bytesField(2, Buffer.concat([intField(2, 2), bytesField(6, toolCall), intField(18, call.step - 1)])));
    if (call.result !== undefined) {
      parts.push(bytesField(2, Buffer.concat([intField(2, 4), bytesField(3, call.result), bytesField(7, call.id),
        ...(call.isError ? [intField(9, 1)] : []), intField(18, call.step)])));
    }
  }
  for (const tool of tools) {
    parts.push(bytesField(8, Buffer.concat([bytesField(1, tool.name), bytesField(2, tool.description ?? ""),
      bytesField(3, typeof tool.schema === "string" ? tool.schema : JSON.stringify(tool.schema))])));
  }
  if (responseModel !== null) parts.push(bytesField(19, responseModel));
  return bytesField(1, Buffer.concat(parts));
}

export function writeAgyConversation(path: string, requests: readonly Buffer[]): void {
  const database = new Database(path);
  database.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER)");
  requests.forEach((data, index) => database.run("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)", [index, data, data.length]));
  database.close();
}

/** agy's declaration of a relay tool: the server line and toolSummary. */
export function agyDeclared(server: string, tool: { name: string; description?: string; inputSchema: Record<string, unknown> },
  closed = !Object.hasOwn(tool.inputSchema, "additionalProperties")): SyntheticTool {
  const schema = structuredClone(tool.inputSchema) as { properties?: Record<string, unknown>; required?: string[]; additionalProperties?: unknown };
  schema.properties = { ...schema.properties, toolSummary: { type: "string", description: "Brief 2-5 word noun phrase." } };
  schema.required = [...(schema.required ?? []), "toolSummary"];
  if (closed) schema.additionalProperties = false;
  return { name: `mcp_${server}_${tool.name}`, description: `This is a tool from the ${server} MCP server.\n${tool.description ?? ""}`, schema };
}

/** What agy still declares of its own under the experiment agent. */
export const AGY_BUILTINS: readonly SyntheticTool[] = ["list_resources", "read_resource", "manage_task"]
  .map((name) => ({ name, description: name, schema: { type: "object" } }));
