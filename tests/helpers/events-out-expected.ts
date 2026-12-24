/** The events the classifier reads from each harness's fixture (tests/events-out-harnesses.test.ts), by type. */
import type { EventType } from "../../src/events-out-classify.js";
import type { AgentId } from "../../src/types.js";

export const EXPECTED_COUNTS: Readonly<Record<AgentId, Partial<Record<EventType, number>>>> = {
  agy: { other: 2, usage: 1, error: 1 },
  aider: { output: 2 },
  claude: { other: 1, message: 3, tool_call: 1, tool_result: 1, usage: 2 },
  cline: { other: 6, usage: 2, tool_call: 1, tool_result: 1, message: 2 },
  codex: { other: 2, tool_call: 1, tool_result: 1, message: 1, usage: 1 },
  copilot: { other: 13, tool_call: 1, tool_result: 1, message: 1, usage: 1 },
  cursor: { other: 4, tool_call: 3, tool_result: 3, message: 1, usage: 1 },
  droid: { other: 2, tool_call: 1, tool_result: 1, message: 1, usage: 1 },
  goose: { output: 2, tool_call: 1, tool_result: 1, message: 1, usage: 1 },
  gemini: { other: 2, tool_call: 1, tool_result: 1, message: 1, usage: 1 },
  kimi: { other: 2, tool_call: 1, tool_result: 1, message: 1 },
  opencode: { other: 1, tool_call: 1, tool_result: 1, usage: 1, message: 1 },
  openhands: { output: 2, other: 1, tool_call: 1, tool_result: 1, message: 1 },
  pi: { other: 14, usage: 2, tool_call: 1, tool_result: 1, message: 1 },
  qwen: { other: 2, tool_call: 1, tool_result: 1, message: 1, usage: 1 },
  zai: { other: 1, tool_call: 1, tool_result: 1, message: 1, usage: 1 },
};
