// What `codemux run --events-out` holds on each harness (docs/events-out.md).
// This table has no imports beyond types, so the parity declarations read it.
import type { AgentId } from "./types.js";

/** What the normalized file of a harness holds:
 * `full` — messages, tool calls, tool results and usage as the run goes;
 * `messages-only` — messages (and usage), no tool events;
 * `final-only` — the final answer alone, written when the run ends. */
export type EventsContents = "full" | "messages-only" | "final-only";

/** Per harness: what its stdout is, and what the normalized file holds. */
export const EVENTS_COVERAGE: Readonly<Record<AgentId, { source: string; contents: EventsContents; note?: string }>> = {
  agy: { source: "`--output-format=stream-json` lines", contents: "full", note: "A tool step names no call id: `call_id` is the step's index. A tool with no running step in the stream has a `tool_result` and no `tool_call`. Usage is in the final `result` line." },
  aider: { source: "the terminal transcript (Aider has no event stream)", contents: "final-only", note: "Each transcript line is an `output` event; the answer is one `message` written at the end, read from the run's chat history." },
  claude: { source: "`--output-format stream-json --verbose` lines", contents: "full" },
  cline: { source: "`--json` lines", contents: "full", note: "Text arrives in pieces (`delta`); the whole answer is the `message` of the last line." },
  codex: { source: "`exec --json` lines", contents: "full" },
  copilot: { source: "`--output-format json` lines; with `--result-json`, the JSON-RPC frames of `--headless --stdio`", contents: "full", note: "With `--result-json` on an unrestricted network the native file holds Content-Length frames, not lines." },
  cursor: { source: "`--output-format stream-json` lines", contents: "full", note: "The tool's name is the member of the line's payload that holds the call (`editToolCall`, `shellToolCall`); `input` is its `args` and `output` its `result`." },
  droid: { source: "`exec --output-format stream-json` lines", contents: "full" },
  goose: { source: "`run --output-format stream-json` lines", contents: "full", note: "Goose prints an answer in pieces, and each piece is one `message`." },
  gemini: { source: "`--output-format stream-json` lines", contents: "full" },
  kimi: { source: "`--output-format stream-json` lines; for a prompt from a file, the JSON-RPC lines of `kimi acp`", contents: "full", note: "Usage is not in Kimi's stream; it is in the run envelope." },
  opencode: { source: "`run --format json` lines", contents: "full", note: "A tool's call and result arrive on one line, when the tool has finished." },
  openhands: { source: "`--headless --json` lines, with status text between them", contents: "full", note: "Usage is not in the stream; it is in the run envelope." },
  pi: { source: "`--mode json` lines", contents: "full" },
  qwen: { source: "`--output-format stream-json` lines", contents: "full" },
  zai: { source: "`--output-format stream-json --verbose` lines", contents: "full" },
};
