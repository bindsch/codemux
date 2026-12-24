import type { CodemuxResultBlock, ResultUsageBlock, RunRequest, RunResult } from "../types.js";
import { appendDiagnostic, boundResultEnvelope, emptyUsage } from "./common.js";
import { openhandsConversationId } from "./openhands-usage.js";
import {
  AnswerCollector, answerBlockFields, completeAnswer, withTruncationNotice, type AnswerTranscript,
} from "../answer-complete.js";
import { malformedFrameText } from "../stream-frame-lines.js";

/**
 * Parses the JSONL stream openhands prints for a headless run launched
 * with `--json` (1.16.0: entrypoint.py's `json_mode = args.json and
 * args.headless` wires openhands_cli/utils.py's json_callback, which
 * prints `json.dumps(event.model_dump())` — one line per conversation
 * event, SystemPromptEvent excepted; read 2026-11-09). The answer text is
 * the LAST MessageEvent with `source == "agent"`: its `llm_message.content`
 * is a list of content blocks whose text parts join into the reply
 * (openhands/sdk/event/llm_convertible/message.py at 1.21.0). The text
 * the agent writes before a tool call rides the ActionEvent instead, as
 * its `thought` blocks (set on the first action of one LLM response,
 * response_dispatch.py: `thought=thought_content if i == 0 else []`),
 * and a run that ends through the finish tool carries its closing text
 * as the FinishAction's `message` (sdk/tool/builtins/finish.py). The
 * answer is every one of those texts after the last user MessageEvent,
 * in order (lane AN1). No event carries a finish reason, so `truncated`
 * stays false. ConversationErrorEvent is terminal; AgentErrorEvent is a
 * recoverable tool observation. NO event carries token
 * usage: the TokenUsage metrics live in the conversation state, not the
 * event stream, and the CLI prints no metrics line in json mode. The
 * adapter reads the usage block from the conversation's saved state
 * (openhands-usage.ts) and passes it in; without one every field is null.
 *
 * A line that is not a JSON frame fails the answer, as on the other JSONL
 * wires (src/stream-frame-lines.ts), with one difference: this stream
 * ends in plain text. entrypoint.py prints its exit lines after the
 * events (`Goodbye!`, `Conversation ID: <hex>`, the resume hint), so
 * plain text after the last frame is not malformed. Malformed is a line
 * that opens with `{` or `[` and does not parse, and any other text with
 * a frame after it. The last line is exempt when it has no newline.
 *
 * Two lines between the frames are the harness's own and are not
 * malformed: a headless run prints `Agent is working` before the
 * conversation runs and `Agent finished` after it
 * (openhands_cli/tui/core/conversation_runner.py at 1.16.0, the
 * `if headless:` branch of `_run_conversation_sync`). The user's
 * MessageEvent is printed before the first of them, so every headless
 * stream has that line between two frames. The reader used to fail each
 * such run (seen live on 2026-12-23, tests/fixtures/openhands-1.16.0-headless-stream.txt).
 */
/** The status lines a headless OpenHands run prints around the conversation. */
const OPENHANDS_STATUS_LINES: ReadonlySet<string> = new Set(["Agent is working", "Agent finished"]);
/** The field openhands's --result-json envelope spells its answer text
 * with; the harness's own MessageEvent names its answer `llm_message`.
 * The release gate's probe C verifies this exact field per agent, so the
 * parser and the gate share one name (review round 16, edges 3). */
export const OPENHANDS_ANSWER_FIELD = "llm_message";

export interface OpenhandsEnvelopeInfo {
  /** The complete answer (every assistant text), null when none. */
  answer: string | null;
  transcript: AnswerTranscript;
  errorText: string | null;
}

/** The 1-based number of the first malformed line of an openhands stream
 * (the rule in this file's header), or null. */
export function openhandsMalformedLine(stdout: string): number | null {
  const lines = stdout.split("\n");
  let sawFrame = false;
  let text: number | null = null;
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let value: unknown;
    try { value = JSON.parse(trimmed); } catch { value = undefined; }
    if (typeof value === "object" && value !== null) {
      // Text between two frames is not the exit text.
      if (text !== null) return text;
      sawFrame = true;
      continue;
    }
    // A cut last line is exit text only when it does not open a frame: a
    // partly written frame can be the conversation error (review 24).
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) return index + 1;
    if (index === lines.length - 1 || OPENHANDS_STATUS_LINES.has(trimmed)) continue;
    if (sawFrame) text ??= index + 1;
  }
  return null;
}

function textBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  return blocks
    .filter((block): block is Record<string, unknown> => typeof block === "object" && block !== null)
    .map((block) => block.type === "text" && typeof block.text === "string" ? block.text : "")
    .join("");
}

function messageText(llmMessage: unknown): string | null {
  if (typeof llmMessage !== "object" || llmMessage === null) return null;
  const content = (llmMessage as Record<string, unknown>).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "object" && part !== null) {
      const record = part as Record<string, unknown>;
      // TextContent blocks carry `type: "text"` and `text`; any other
      // block (images) contributes nothing to the answer.
      if (record.type === "text" && typeof record.text === "string") parts.push(record.text);
    }
  }
  return parts.length > 0 ? parts.join("") : null;
}

export function parseOpenhandsResultEnvelope(stdout: string): OpenhandsEnvelopeInfo | null {
  let sawWire = false;
  const collector = new AnswerCollector();
  let errorText: string | null = null;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let parsed: unknown;
    // Not a frame: openhandsMalformedLine below decides whether it fails the answer.
    try { parsed = JSON.parse(trimmed); } catch { continue; }
    if (typeof parsed !== "object" || parsed === null) continue;
    const event = parsed as Record<string, unknown>;
    sawWire = true;
    // The event class name rides pydantic's DiscriminatedUnionMixin `kind`
    // field; the serialized line carries it as `kind`.
    if (event.kind === "MessageEvent" && event.source === "user") {
      collector.userTurn();
    } else if (event.kind === "MessageEvent" && event.source === "agent") {
      collector.message(messageText(event.llm_message) ?? "");
    } else if (event.kind === "ActionEvent") {
      const thought = textBlocks(event.thought);
      const action = event.action as Record<string, unknown> | null | undefined;
      const finish = action?.kind === "FinishAction" && typeof action.message === "string" ? action.message : "";
      // One LLM response's actions share its thought, and the finish
      // message is its own message. Any other action is a tool call: it
      // opens an empty message (the cursor rule), so a run that ends on a
      // tool call reports final_message "" while its text stays in the
      // answer.
      if (thought !== "") collector.message(thought);
      if (finish !== "") collector.message(finish);
      else if (action?.kind !== "FinishAction") { collector.close(); collector.text(""); }
    } else if (event.kind === "ConversationErrorEvent") {
      // SDK conversation failures carry code/detail, not a tool observation's
      // error field. Even a malformed diagnostic must not turn failure into success.
      const details = [event.code, event.detail].filter((value): value is string =>
        typeof value === "string" && value.trim() !== "");
      errorText = details.join(": ") || "conversation failed without a diagnostic";
    }
  }
  if (!sawWire) return null;
  const transcript = collector.transcript();
  // A lost frame can be an agent message or the conversation error.
  const malformedLine = openhandsMalformedLine(stdout);
  if (malformedLine !== null) errorText ??= `a malformed stream: ${malformedFrameText(malformedLine)}`;
  return { answer: completeAnswer(transcript, null), transcript, errorText };
}

/**
 * Finishes a `--result-json` run for openhands: the envelope is codemux's
 * own — the folded answer text, the usage block the adapter read from the
 * saved conversation state, and the codemux block. Stdout with no JSON lines breaks the
 * contract the launch made (it ran with `--json --headless`), so the run
 * fails loudly. A stream with no agent message fails too — the harness
 * exited without a reply — and so does a conversation error: the structured
 * report is read, not the process exit trusted.
 */
export function openhandsResult(result: RunResult, request: RunRequest, usage: ResultUsageBlock = emptyUsage()): RunResult {
  const agent = "openhands" as const;
  const parsed = parseOpenhandsResultEnvelope(result.stdout);
  if (parsed === null) {
    return {
      ...result,
      stderr: appendDiagnostic(
        result.stderr,
        `codemux: ${agent} printed no wire events, ` +
          "so this --result-json run carries no codemux block"
      ),
      exitCode: result.exitCode === 0 ? 1 : result.exitCode,
      success: false,
    };
  }
  const failure =
    parsed.errorText !== null
      ? `error event (${parsed.errorText})`
      : parsed.answer === null || parsed.answer.trim() === ""
        ? "no agent message"
        : null;
  // The event stream carries no model name, so the block reports the model
  // codemux selected, else null. No conversation id rides the EVENTS (the
  // state events are websocket-only), and the run envelope does not parse
  // the tail entrypoint.py prints after them names it (`Conversation ID:
  // <hex>`, entrypoint.py:230-238, printed for every main-command run
  // including headless). session_id is that id; no codemux run resumes
  // the conversation.
  const block: CodemuxResultBlock = {
    agent,
    labels: request.labels ?? null,
    model_alias: request.modelAlias ?? null,
    model: request.model ?? null,
    served_model: null,
    usage,
    session_id: openhandsConversationId(result.stdout),
    recording: null,
    failure_code: failure !== null ? "harness-error" : null,
    ...answerBlockFields(parsed.transcript),
  };
  const envelope = `${JSON.stringify({ [OPENHANDS_ANSWER_FIELD]: parsed.answer ?? "", usage, codemux: block })}\n`;
  if (failure !== null) {
    return boundResultEnvelope(
      agent,
      {
        ...result,
        stdout: envelope,
        stderr: appendDiagnostic(
          result.stderr,
          `codemux: ${agent} reported ${failure}, ` +
            `so this --result-json run fails even though the harness exited ${result.exitCode}`
        ),
        exitCode: result.exitCode === 0 ? 1 : result.exitCode,
        success: false,
        usage,
        servedModel: null,
      },
      usage,
      null
    );
  }
  return boundResultEnvelope(
    agent,
    {
      ...result,
      stdout: envelope,
      usage,
      servedModel: null,
    },
    usage,
    null
  );
}

/** A plain run: the same `--json` wire (every launch asks for it, lane
 * AN1), printed as the complete answer. Stdout with no JSON line is not
 * the wire (the startup text of a run that never started, an older
 * binary) and comes back null so the adapter keeps its own verdict. A
 * conversation error fails the run with the answer so far on stdout. */
export function openhandsPlainResult(result: RunResult, usage: ResultUsageBlock = emptyUsage()): RunResult | null {
  const parsed = parseOpenhandsResultEnvelope(result.stdout);
  if (parsed === null) return null;
  const answer = parsed.answer ?? "";
  const stdout = answer === "" || answer.endsWith("\n") ? answer : `${answer}\n`;
  const base: RunResult = { ...result, stdout, usage, servedModel: null };
  if (parsed.errorText === null) return withTruncationNotice(base, "openhands", parsed.transcript);
  return {
    ...base,
    stderr: appendDiagnostic(result.stderr,
      `codemux: openhands reported error event (${parsed.errorText}), so this run fails even though the harness exited ${result.exitCode}`),
    exitCode: result.exitCode === 0 ? 1 : result.exitCode,
    success: false,
  };
}
