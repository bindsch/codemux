import { describe, expect, test } from "bun:test";
import { copilotRequestUsage } from "../src/copilot-usage.js";
import { ownLoginSessionCapabilities, sessionCapabilities } from "../src/session/capabilities.js";
import { ClaudeStreamParser } from "../src/session/claude-session.js";
import { parseOpenCodeRunLine } from "../src/session/opencode-session.js";
import { PI_DRIVER_PROFILE } from "../src/session/pi-driver.js";
import { AGENT_IDS } from "../src/types.js";

const ID = "11111111-1111-4111-8111-111111111111";

describe("usage events while a turn runs", () => {
  test("the agents that stream usage", () => {
    expect(AGENT_IDS.filter((agent) => ownLoginSessionCapabilities(agent).usage_stream)).toEqual(["claude", "codex", "copilot", "opencode", "pi", "zai"]);
  });

  test.each(["claude", "zai"] as const)("%s: message_start and message_delta make one request's usage", (agent) => {
    expect(sessionCapabilities(agent).usage_stream).toBe(true);
    const parser = new ClaudeStreamParser();
    const feed = (event: unknown) => parser.feed(JSON.stringify({ type: "stream_event", session_id: ID, parent_tool_use_id: null, event }), { expectedSessionId: ID });
    expect(feed({ type: "message_start", message: { id: "m", usage: { input_tokens: 7, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 1 } } })).toEqual([{ kind: "unknown" }]);
    expect(feed({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 11 } })).toEqual([{
      kind: "request_usage", usage: { input_tokens: 7, output_tokens: 11, cached_input_tokens: 5, total_tokens: 23, cost_usd: null },
    }]);
    // The next request does not inherit the last one's input counts.
    expect(feed({ type: "message_delta", delta: {}, usage: { output_tokens: 4 } })).toEqual([{
      kind: "request_usage", usage: { input_tokens: null, output_tokens: 4, cached_input_tokens: null, total_tokens: null, cost_usd: null },
    }]);
    expect(feed({ type: "message_delta", delta: {} })).toEqual([{ kind: "unknown" }]);
  });

  test("pi: an assistant message_end names that request's usage", () => {
    const usage = { input: 5, output: 3, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 8, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const line = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "DONE" }], api: "openai-completions", provider: "codemux", model: "stand-in", usage, stopReason: "stop" } });
    expect(PI_DRIVER_PROFILE.peekLine!(line)).toMatchObject({ usage: { input_tokens: 5, output_tokens: 3 } });
    expect(PI_DRIVER_PROFILE.peekLine!(JSON.stringify({ type: "message_end", message: { role: "user", content: [] } }))).toBeNull();
    expect(PI_DRIVER_PROFILE.peekLine!(JSON.stringify({ type: "turn_end", message: { role: "assistant", usage } }))).toBeNull();
  });

  test("copilot: an assistant.usage event's data is one request's usage", () => {
    expect(copilotRequestUsage({ model: "m", inputTokens: 9, outputTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 0 }))
      .toEqual({ input_tokens: 5, output_tokens: 3, cached_input_tokens: 4, total_tokens: 12, cost_usd: null });
    expect(copilotRequestUsage({ inputTokens: 9 })).toBeNull();
    expect(copilotRequestUsage(undefined)).toBeNull();
  });

  test("opencode: a step_finish line still parses to the usage the driver emits", () => {
    const line = JSON.stringify({ type: "step_finish", timestamp: 1, sessionID: "ses_d5caec5ceffe5eagkAcYrOtgst",
      part: { type: "step-finish", reason: "stop", cost: 0, tokens: { total: 12, input: 5, output: 3, reasoning: 0, cache: { read: 4, write: 0 } } } });
    expect(parseOpenCodeRunLine(line, { knownSessionId: "ses_d5caec5ceffe5eagkAcYrOtgst" })).toMatchObject({ kind: "step_finish", usage: { input_tokens: 5, output_tokens: 3, cached_input_tokens: 4 } });
  });
});

describe("text deltas", () => {
  test("the agents that stream deltas", () => {
    expect(AGENT_IDS.filter((agent) => ownLoginSessionCapabilities(agent).deltas)).toEqual(["claude", "cline", "codex", "copilot", "gemini", "pi", "zai"]);
  });

  test("pi: a message_update text_delta is a delta; other pieces are not", () => {
    const update = (piece: unknown) => JSON.stringify({ type: "message_update", usage: {}, assistantMessageEvent: piece });
    expect(PI_DRIVER_PROFILE.peekLine!(update({ type: "text_delta", contentIndex: 0, delta: "DO" }))).toEqual({ delta: "DO" });
    expect(PI_DRIVER_PROFILE.peekLine!(update({ type: "text_delta", contentIndex: 0, delta: "" }))).toBeNull();
    expect(PI_DRIVER_PROFILE.peekLine!(update({ type: "toolcall_delta", contentIndex: 0, delta: "{" }))).toBeNull();
    expect(PI_DRIVER_PROFILE.peekLine!(update({ type: "text_end", contentIndex: 0, content: "DONE" }))).toBeNull();
    expect(PI_DRIVER_PROFILE.peekLine!('{"type":"message_update" broken')).toBeNull();
    expect(PI_DRIVER_PROFILE.peekLine!('{"type":"agent_settled"}')).toBeNull();
  });
});
