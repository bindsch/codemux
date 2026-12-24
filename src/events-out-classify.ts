// Classifies one native line of a headless run's stdout for `--events-out`.
//
// Four wires have a per-line reader already, written for sessions, and this
// module calls them: Claude Code's stream-json (claude, zai), Gemini's
// stream-json, OpenCode's `run --format json` and Kimi's stream-json. The
// other harnesses have only whole-output readers (src/result-envelope/), so
// their lines are classified by the event's own type field, from the table
// below. Nothing here reads content beyond the fields a normalized event
// names; the native payload is carried whole in `raw` by the recorder.
import { ClaudeStreamParser } from "./session/claude-session/parser.js";
import { parseGeminiStreamLine } from "./session/gemini-session.js";
import { parseKimiStreamLine } from "./session/kimi-session.js";
import { parseOpenCodeRunLine } from "./session/opencode-session.js";
import type { AgentId, ResultUsageBlock } from "./types.js";

/** The `type` values of a normalized event. `output` is a stdout line that
 * is not a JSON object (a terminal transcript, a status line); `other` is a
 * native event with no normalized meaning (an init frame, a streamed delta
 * of another event, reasoning). Both keep the line in `raw`. */
export const EVENT_TYPES = ["message", "tool_call", "tool_result", "usage", "error", "output", "other"] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** What one native line says, before the recorder adds `timestamp`,
 * `harness` and `raw`. One line can say several things (an assistant frame
 * with text and two tool calls). */
export interface EventFact {
  type: EventType;
  role?: string;
  text?: string;
  call_id?: string;
  name?: string;
  input?: unknown;
  output?: unknown;
  is_error?: boolean;
  usage?: ResultUsageBlock | Record<string, unknown>;
  message?: string;
  /** A streamed piece of a message that a later event carries whole. */
  delta?: true;
}

export type LineClassifier = (line: string, parsed: Record<string, unknown> | null) => EventFact[];

type Wire = Record<string, unknown>;
const record = (value: unknown): Wire | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Wire : null;
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const OTHER: EventFact[] = [{ type: "other" }];
const or = (facts: EventFact[]): EventFact[] => (facts.length > 0 ? facts : OTHER);

function claudeFamily(): LineClassifier {
  const parser = new ClaudeStreamParser();
  let sessionId: string | null = null;
  return (line, parsed) => {
    // The session reader refuses a frame whose session id is not the turn's. A recording refuses nothing:
    // each frame is read under its own id (a subagent's frames carry another one), and a frame that
    // names none under the first id seen.
    const own = text(parsed?.["session_id"]);
    sessionId ??= own ?? null;
    return or(parser.feed(line, { expectedSessionId: own ?? sessionId ?? "" }).flatMap((parse): EventFact[] => {
      if (parse.kind === "assistant_text") return [{ type: "message", role: "assistant", text: parse.text }];
      if (parse.kind === "tool_call") return [{ type: "tool_call", call_id: parse.callId, name: parse.name, input: parse.input }];
      if (parse.kind === "tool_result") return [{ type: "tool_result", call_id: parse.callId, output: parse.output, is_error: parse.isError }];
      if (parse.kind === "request_usage") return [{ type: "usage", usage: parse.usage }];
      if (parse.kind === "turn_completed") {
        return [{ type: "usage", usage: parse.usage }, ...(parse.isError ? [{ type: "error" as const, message: parse.reason ?? "the run ended in an error" }] : [])];
      }
      return [];
    }));
  };
}

function gemini(): LineClassifier {
  let sessionId: string | null = null;
  return (line, parsed) => {
    if (parsed?.["type"] === "init") sessionId ??= text(parsed["session_id"]) ?? null;
    const parse = parseGeminiStreamLine(line, { knownSessionId: sessionId ?? "" });
    if (parse.kind === "assistant") return [{ type: "message", role: "assistant", text: parse.text, ...(parse.delta ? { delta: true as const } : {}) }];
    if (parse.kind === "tool_use") return [{ type: "tool_call", call_id: parse.toolId, name: parse.name, input: parse.input }];
    if (parse.kind === "tool_result") return [{ type: "tool_result", call_id: parse.toolId, output: parse.output, is_error: parse.isError }];
    if (parse.kind === "error") return [{ type: "error", message: parse.message }];
    if (parse.kind === "result") {
      return [{ type: "usage", usage: parse.usage }, ...(parse.errorText === null ? [] : [{ type: "error" as const, message: parse.errorText }])];
    }
    return OTHER;
  };
}

function opencode(): LineClassifier {
  let sessionId: string | null = null;
  return (line) => {
    const parse = parseOpenCodeRunLine(line, { knownSessionId: sessionId });
    if ("sessionId" in parse && typeof parse.sessionId === "string") sessionId ??= parse.sessionId;
    if (parse.kind === "text") return [{ type: "message", role: "assistant", text: parse.text }];
    // OpenCode prints a tool's call and its output on one line, when the tool has finished.
    if (parse.kind === "tool_use") {
      return [{ type: "tool_call", call_id: parse.callId, name: parse.tool, input: parse.input },
        { type: "tool_result", call_id: parse.callId, output: parse.output, is_error: parse.isError }];
    }
    if (parse.kind === "step_finish") return [{ type: "usage", usage: parse.usage }];
    if (parse.kind === "error") return [{ type: "error", message: parse.message }];
    return OTHER;
  };
}

/** An ACP `session/update` notification (Kimi's `kimi acp` carrier). */
function acpUpdate(parsed: Wire): EventFact[] | null {
  if (parsed["method"] !== "session/update") return parsed["jsonrpc"] === "2.0" ? OTHER : null;
  const update = record(record(parsed["params"])?.["update"]);
  const kind = update?.["sessionUpdate"];
  if (kind === "agent_message_chunk") return [{ type: "message", role: "assistant", text: text(record(update?.["content"])?.["text"]), delta: true }];
  if (kind === "tool_call") return [{ type: "tool_call", call_id: text(update?.["toolCallId"]), name: text(update?.["title"]), input: update?.["rawInput"] }];
  if (kind === "tool_call_update" && (update?.["status"] === "completed" || update?.["status"] === "failed")) {
    return [{ type: "tool_result", call_id: text(update["toolCallId"]), output: update["rawOutput"] ?? update["content"], is_error: update["status"] === "failed" }];
  }
  return OTHER;
}

function kimi(): LineClassifier {
  return (line, parsed) => {
    const acp = parsed === null ? null : acpUpdate(parsed);
    if (acp !== null) return acp;
    const parse = parseKimiStreamLine(line, { knownSessionId: null });
    if (parse.kind === "assistant") {
      return or([...(parse.text === null ? [] : [{ type: "message" as const, role: "assistant", text: parse.text }]),
        ...parse.toolCalls.map((call): EventFact => ({ type: "tool_call", call_id: call.callId, name: call.name, input: call.input }))]);
    }
    if (parse.kind === "tool_result") return [{ type: "tool_result", call_id: parse.callId, output: parse.output }];
    if (parse.kind === "error") return [{ type: "error", message: parse.message }];
    return OTHER;
  };
}

/** The content blocks of a Claude-shaped message (Qwen prints the same frames). */
function messageBlocks(parsed: Wire): EventFact[] {
  const message = record(parsed["message"]);
  const content = Array.isArray(message?.["content"]) ? message["content"] as unknown[] : [];
  return content.flatMap((entry): EventFact[] => {
    const block = record(entry);
    if (block?.["type"] === "text" && parsed["type"] === "assistant") return [{ type: "message", role: "assistant", text: text(block["text"]) }];
    if (block?.["type"] === "tool_use") return [{ type: "tool_call", call_id: text(block["id"]), name: text(block["name"]), input: block["input"] }];
    if (block?.["type"] === "tool_result") return [{ type: "tool_result", call_id: text(block["tool_use_id"]), output: block["content"], is_error: block["is_error"] === true }];
    return [];
  });
}

/** Classification by the event's own type field, for the wires with no per-line reader. */
const BY_TYPE: Partial<Record<AgentId, (parsed: Wire) => EventFact[]>> = {
  codex(parsed) {
    const item = record(parsed["item"]);
    const kind = parsed["type"];
    if (kind === "turn.completed") return [{ type: "usage", usage: record(parsed["usage"]) ?? {} }];
    if (kind === "error" || kind === "turn.failed") return [{ type: "error", message: text(parsed["message"]) ?? text(record(parsed["error"])?.["message"]) }];
    if (item === null || (kind !== "item.started" && kind !== "item.completed")) return [];
    if (item["type"] === "agent_message") return kind === "item.completed" ? [{ type: "message", role: "assistant", text: text(item["text"]) }] : [];
    if (item["type"] === "error") return [{ type: "error", message: text(item["message"]) }];
    if (item["type"] === "reasoning" || item["type"] === "todo_list") return [];
    // Every other item is a tool: command_execution, mcp_tool_call, file_change, web_search.
    const name = text(item["tool"]) ?? text(item["type"]);
    return kind === "item.started" ? [{ type: "tool_call", call_id: text(item["id"]), name, input: item["command"] ?? item["arguments"] ?? item["changes"] ?? item["query"] }]
      : [{ type: "tool_result", call_id: text(item["id"]), output: item["aggregated_output"] ?? item["result"] ?? null, is_error: item["status"] === "failed" }];
  },
  droid(parsed) {
    const kind = parsed["type"];
    if (kind === "message") return parsed["role"] === "assistant" ? [{ type: "message", role: "assistant", text: text(parsed["text"]) }] : [];
    if (kind === "tool_call") return [{ type: "tool_call", call_id: text(parsed["id"]) ?? text(parsed["toolId"]), name: text(parsed["toolName"]) ?? text(parsed["name"]), input: parsed["parameters"] ?? parsed["input"] }];
    if (kind === "tool_result") return [{ type: "tool_result", call_id: text(parsed["id"]) ?? text(parsed["toolId"]), output: parsed["value"] ?? parsed["output"], is_error: parsed["isError"] === true }];
    if (kind === "completion") return [{ type: "usage", usage: record(parsed["usage"]) ?? {} }];
    if (kind === "error") return [{ type: "error", message: text(parsed["message"]) }];
    return [];
  },
  cursor(parsed) {
    const kind = parsed["type"];
    if (kind === "assistant") return messageBlocks(parsed);
    if (kind === "tool_call") {
      // The payload has one member named after the tool (`editToolCall`, `shellToolCall`), with `args` and, on the
      // completed line, `result`. A result is `{"success": {...}}` or a member that names the failure
      // (`writePermissionDenied`). A payload of another shape is carried whole.
      const payload = record(parsed["tool_call"]);
      const name = payload === null ? undefined : Object.keys(payload).find((key) => key.endsWith("ToolCall") && record(payload[key]) !== null);
      const tool = name === undefined ? null : record(payload?.[name]);
      const named = name === undefined ? {} : { name };
      if (parsed["subtype"] !== "completed") return [{ type: "tool_call", call_id: text(parsed["call_id"]), ...named, input: tool === null ? parsed["tool_call"] : tool["args"] }];
      const result = record(tool?.["result"]);
      return [{ type: "tool_result", call_id: text(parsed["call_id"]), ...named, output: tool === null ? parsed["tool_call"] : tool["result"],
        ...(result === null ? {} : { is_error: !Object.hasOwn(result, "success") }) }];
    }
    if (kind === "usage") return [{ type: "usage", usage: record(parsed["usage"]) ?? parsed }];
    // Cursor's result line names no usage of its own: the usage events before it do.
    if (kind === "result") return [...(record(parsed["usage"]) === null ? [] : [{ type: "usage" as const, usage: record(parsed["usage"])! }]), ...(parsed["is_error"] === true ? [{ type: "error" as const, message: text(parsed["result"]) }] : [])];
    return [];
  },
  qwen(parsed) {
    const kind = parsed["type"];
    if (kind === "assistant" || kind === "user") return messageBlocks(parsed);
    if (kind === "result") return [{ type: "usage", usage: record(parsed["usage"]) ?? {} }, ...(parsed["is_error"] === true ? [{ type: "error" as const, message: text(parsed["result"]) ?? text(record(parsed["error"])?.["message"]) }] : [])];
    return [];
  },
  pi(parsed) {
    const kind = parsed["type"];
    const message = record(parsed["message"]);
    if (kind === "tool_execution_start") return [{ type: "tool_call", call_id: text(parsed["toolCallId"]), name: text(parsed["toolName"]), input: parsed["args"] }];
    if (kind === "tool_execution_end") return [{ type: "tool_result", call_id: text(parsed["toolCallId"]), output: parsed["result"], is_error: parsed["isError"] === true }];
    if (kind !== "message_end" || message?.["role"] !== "assistant") return [];
    const parts = Array.isArray(message["content"]) ? message["content"] as unknown[] : [];
    const said = parts.map((part) => (record(part)?.["type"] === "text" ? text(record(part)?.["text"]) ?? "" : "")).join("");
    return [...(said === "" ? [] : [{ type: "message" as const, role: "assistant", text: said }]),
      ...(record(message["usage"]) === null ? [] : [{ type: "usage" as const, usage: record(message["usage"])! }]),
      ...(message["stopReason"] === "error" ? [{ type: "error" as const, message: text(message["errorMessage"]) ?? "the request failed" }] : [])];
  },
  goose(parsed) {
    const kind = parsed["type"];
    if (kind === "error") return [{ type: "error", message: text(parsed["error"]) ?? text(parsed["message"]) }];
    if (kind === "complete") return [{ type: "usage", usage: { total_tokens: parsed["total_tokens"] ?? null } }];
    const message = record(parsed["message"]);
    const parts = kind === "message" && Array.isArray(message?.["content"]) ? message["content"] as unknown[] : [];
    return parts.flatMap((entry): EventFact[] => {
      const part = record(entry);
      if (part?.["type"] === "text" && message?.["role"] === "assistant") return [{ type: "message", role: "assistant", text: text(part["text"]) }];
      if (part?.["type"] === "toolRequest") return [{ type: "tool_call", call_id: text(part["id"]), name: text(record(record(part["toolCall"])?.["value"])?.["name"]), input: record(record(part["toolCall"])?.["value"])?.["arguments"] }];
      if (part?.["type"] === "toolResponse") return [{ type: "tool_result", call_id: text(part["id"]), output: part["toolResult"], is_error: record(part["toolResult"])?.["status"] === "error" }];
      return [];
    });
  },
  openhands(parsed) {
    const kind = text(parsed["kind"]) ?? "";
    if (kind === "MessageEvent") return parsed["source"] === "agent" ? [{ type: "message", role: "assistant", text: openhandsText(parsed) }] : [];
    if (kind === "ActionEvent") return [{ type: "tool_call", call_id: text(parsed["tool_call_id"]), name: text(parsed["tool_name"]), input: parsed["action"] }];
    if (kind === "ObservationEvent") return [{ type: "tool_result", call_id: text(parsed["tool_call_id"]), output: parsed["observation"], is_error: record(parsed["observation"])?.["is_error"] === true }];
    if (kind.endsWith("ErrorEvent")) return [{ type: kind === "AgentErrorEvent" && parsed["tool_call_id"] !== undefined ? "tool_result" : "error", call_id: text(parsed["tool_call_id"]), is_error: true, message: text(parsed["error"]) ?? text(parsed["detail"]) }];
    return [];
  },
  copilot(parsed) {
    const kind = text(parsed["type"]) ?? "";
    const data = record(parsed["data"]) ?? {};
    // A message that only requests tools has empty content: the tool events that follow say what it asked.
    if (kind === "assistant.message") return text(data["content"]) ? [{ type: "message", role: "assistant", text: text(data["content"]) }] : [];
    if (kind === "assistant.message_delta") return [{ type: "message", role: "assistant", text: text(data["deltaContent"]), delta: true }];
    if (kind === "tool.execution_start") return [{ type: "tool_call", call_id: text(data["toolCallId"]), name: text(data["toolName"]), input: data["arguments"] }];
    if (kind === "tool.execution_complete") return [{ type: "tool_result", call_id: text(data["toolCallId"]), output: data["result"] ?? data["error"], is_error: data["success"] === false }];
    if (kind === "assistant.usage") return [{ type: "usage", usage: data }];
    if (kind === "result") return [{ type: "usage", usage: record(parsed["usage"]) ?? {} }];
    if (kind === "session.error") return [{ type: "error", message: text(data["message"]) }];
    return [];
  },
  cline(parsed) {
    const kind = parsed["type"];
    if (kind === "run_result") return [...(text(parsed["text"]) === undefined ? [] : [{ type: "message" as const, role: "assistant", text: text(parsed["text"]) }]),
      { type: "usage", usage: record(parsed["aggregateUsage"]) ?? record(parsed["usage"]) ?? {} }];
    if (kind === "run_aborted") return [{ type: "error", message: text(parsed["reason"]) ?? "the run was aborted" }];
    // An agent_event carries one event of the agent loop: a tool's start and end, a piece of text, a request's usage.
    const event = kind === "agent_event" ? record(parsed["event"]) : null;
    if (event === null) return [];
    const tool = event["contentType"] === "tool";
    if (event["type"] === "content_start" && tool) return [{ type: "tool_call", call_id: text(event["toolCallId"]), name: text(event["toolName"]), input: event["input"] }];
    if (event["type"] === "content_end" && tool) return [{ type: "tool_result", call_id: text(event["toolCallId"]), output: event["output"] ?? event["error"] ?? null, is_error: event["error"] !== undefined && event["error"] !== null }];
    if (event["type"] === "content_start" && event["contentType"] === "text") return [{ type: "message", role: "assistant", text: text(event["text"]), delta: true }];
    if (event["type"] === "usage") return [{ type: "usage", usage: event }];
    return [];
  },
  agy(parsed) {
    const kind = parsed["event"];
    // The step shapes are the ones src/agy-stream.ts and src/agy-answer.ts read.
    const step = kind === "step_update" ? record(parsed["step_update"]) : null;
    if (step !== null) {
      const info = record(step["tool_info"]);
      const stepType = text(step["step_type"]);
      if (stepType === "user_input") return [];
      if (stepType === "agent_response") return text(step["text_delta"]) === undefined ? [] : [{ type: "message", role: "assistant", text: text(step["text_delta"]), delta: true }];
      if (stepType === "error_message") return [{ type: "error", message: text(record(info?.["error"])?.["message"]) ?? "the step failed" }];
      // Every other step is a tool; agy names no call id, so the step's index pairs the call with its result.
      const name = text(step["tool_name"]) ?? text(info?.["name"]) ?? stepType;
      const call_id = typeof step["step_index"] === "number" ? `step-${step["step_index"]}` : undefined;
      const failed = step["state"] === "ERROR" || (info?.["error"] !== undefined && info?.["error"] !== null);
      return step["state"] === "DONE" || failed || info?.["output"] !== undefined
        ? [{ type: "tool_result", call_id, name, output: info?.["output"] ?? info?.["error"] ?? null, is_error: failed }]
        : [{ type: "tool_call", call_id, name, input: info }];
    }
    const result = kind === "result" ? record(parsed["result"]) : null;
    if (result === null) return [];
    return [...(text(result["response"]) ? [{ type: "message" as const, role: "assistant", text: text(result["response"]) }] : []),
      ...(record(result["usage"]) === null ? [] : [{ type: "usage" as const, usage: record(result["usage"])! }]),
      ...(typeof result["status"] === "string" && result["status"].toUpperCase() !== "SUCCESS" ? [{ type: "error" as const, message: text(result["error"]) || text(result["status"]) }] : [])];
  },
};

function openhandsText(parsed: Wire): string | undefined {
  const content = record(parsed["llm_message"])?.["content"];
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content.map((part) => text(record(part)?.["text"]) ?? "").join("");
}

/** A JSON-RPC frame's payload when the line carries one (Copilot's
 * `--headless --stdio` wire puts a session event in `params.event`). */
function unwrapped(parsed: Wire): Wire {
  return (parsed["jsonrpc"] === "2.0" ? record(record(parsed["params"])?.["event"]) : null) ?? parsed;
}

/** The classifier for one run. It keeps the per-run state its reader needs. */
export function lineClassifier(agent: AgentId): LineClassifier {
  if (agent === "claude" || agent === "zai") return claudeFamily();
  if (agent === "gemini") return gemini();
  if (agent === "opencode") return opencode();
  if (agent === "kimi") return kimi();
  const byType = BY_TYPE[agent];
  return (_line, parsed) => (parsed === null || byType === undefined ? [{ type: "output" }] : or(byType(unwrapped(parsed))));
}
