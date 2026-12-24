/**
 * The rule of codemux's MCP tool filter: which tools of a stdio MCP
 * server a client may see and call. The filter process
 * (mcp-tool-filter-main.ts) runs between a harness and the server and
 * applies this to every message. It imports nothing.
 *
 * Every message is parsed and written again from the parsed value, so the
 * server reads exactly what the rule judged: a line with a repeated key,
 * for one, cannot name one tool to the filter and another to the server.
 */

type Json = Record<string, unknown>;

export interface McpToolDenyRule {
  /** Exact tool names. */
  names: readonly string[];
  /** Every tool whose name starts with one of these. */
  prefixes: readonly string[];
}

/** JSON-RPC "invalid params": what an MCP server answers for a tool it does not have. */
export const DENIED_TOOL_ERROR_CODE = -32602;
export const PARSE_ERROR_CODE = -32700;

export function isDeniedTool(rule: McpToolDenyRule, name: unknown): boolean {
  return typeof name === "string" && (rule.names.includes(name) || rule.prefixes.some((prefix) => name.startsWith(prefix)));
}

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** What the filter does with one line from the client. */
export interface ClientLine {
  /** The line for the server, or null when nothing is forwarded. */
  forward: string | null;
  /** The line for the client, or null when the filter answers nothing. */
  reply: string | null;
}

/** A line from the server that is not JSON. */
export class McpServerLineError extends Error {}

export class McpToolFilter {
  constructor(private readonly rule: McpToolDenyRule) {}

  /** Whether the message calls a denied tool. */
  private denied(message: unknown): message is Json {
    return isObject(message) && message.method === "tools/call" && isObject(message.params) && isDeniedTool(this.rule, message.params.name);
  }

  /** The answer to a denied call. A notification (no id) gets none. */
  private refusal(message: Json): Json | null {
    if (message.id === undefined) return null;
    const name = String((message.params as Json).name);
    return { jsonrpc: "2.0", id: message.id, error: { code: DENIED_TOOL_ERROR_CODE,
      message: `Unknown tool: ${name} (codemux does not offer this tool below --auto medium)` } };
  }

  /** One line from the client. A call of a denied tool is answered with
   * an error and not forwarded. A line that is not JSON is answered with
   * a parse error and not forwarded. Everything else is forwarded. */
  fromClient(line: string): ClientLine {
    let message: unknown;
    try { message = JSON.parse(line); }
    catch { return { forward: null, reply: JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: PARSE_ERROR_CODE, message: "Parse error" } }) }; }
    if (Array.isArray(message)) {
      // A batch: each member is judged on its own.
      const kept = message.filter((member) => !this.denied(member));
      const errors = message.filter((member) => this.denied(member)).map((member) => this.refusal(member as Json)).filter((error) => error !== null);
      return { forward: kept.length === 0 ? null : JSON.stringify(kept), reply: errors.length === 0 ? null : JSON.stringify(errors) };
    }
    if (!this.denied(message)) return { forward: JSON.stringify(message), reply: null };
    const error = this.refusal(message);
    return { forward: null, reply: error === null ? null : JSON.stringify(error) };
  }

  private withoutDeniedTools(message: unknown): unknown {
    if (!isObject(message) || !isObject(message.result) || !Array.isArray(message.result.tools)) return message;
    const tools = message.result.tools.filter((tool) => !(isObject(tool) && isDeniedTool(this.rule, tool.name)));
    return { ...message, result: { ...message.result, tools } };
  }

  /** One line from the server, for the client. Every result that holds a
   * `tools` list (each tools/list page) loses the denied tools; the
   * cursor and everything else stay. Throws McpServerLineError for a line
   * that is not JSON: the filter cannot judge it, so it is not passed on. */
  fromServer(line: string): string {
    let message: unknown;
    try { message = JSON.parse(line); }
    catch { throw new McpServerLineError("the MCP server printed a line that is not JSON"); }
    return JSON.stringify(Array.isArray(message) ? message.map((member) => this.withoutDeniedTools(member)) : this.withoutDeniedTools(message));
  }
}
