import { ExperimentFailure, ExperimentFailureCode as Code } from "./experiment-records.js";

type Message = Record<string, unknown>;
interface AcpCall { input?: unknown; argumentsText: string; output?: unknown; settled: boolean }
interface AcpStep { text: string; callIds: string[] }

/**
 * The evidence reader of an experiment run carried over `kimi acp`.
 *
 * Print mode prints one stream-json line per assistant message and per
 * tool result, and the evidence check compares those lines with the
 * session's wire log and the relay (experiment-kimi.ts). `kimi acp`
 * prints JSON-RPC instead. Its `session/update` notifications carry the
 * same facts except one (Kimi 2.10.0 acp-server events-map.ts):
 * - `agent_message_chunk`: the assistant text, as deltas;
 * - `tool_call` and `tool_call_update` with `rawInput`: the call's id,
 *   spelled `<turn id>:<native call id>`, and its parsed arguments;
 * - `tool_call_update` with status `completed` or `failed`: the result,
 *   in `rawOutput`.
 * The tool's name is not reliable there: `title` is the tool's
 * description when it has one. The reader therefore takes each call's
 * name from the wire log record with the same native call id, and
 * produces the stream-json frames print mode would have printed, which
 * the one existing evidence check then reads. Ids, arguments, results and
 * text stay independent of the wire log, so the comparison keeps its
 * meaning for them.
 *
 * The updates name no model step, and the check compares steps. The
 * server sends a step's text and creates each of its calls while that
 * model response streams, and sends results only after it (acp-server
 * session.ts onStreamPart, onToolCallDelta, onToolResult). So a step ends
 * when text follows a call, and when text, thinking or a new call follows
 * the result of one of the step's calls.
 */
export class KimiAcpEvidenceReader {
  private readonly steps: AcpStep[] = [];
  private current: AcpStep = { text: "", callIds: [] };
  /** A call of the current step has its result: the model's response is over. */
  private answered = false;
  private readonly calls = new Map<string, AcpCall>();
  private sessionId?: string;

  /** One JSON-RPC message from the server's stdout. */
  accept(message: Message): void {
    // A line that parses to `null`, a number, a string or an array is not a JSON-RPC message.
    if (message === null || typeof message !== "object" || Array.isArray(message)) {
      throw new ExperimentFailure(Code.Protocol, "Kimi ACP server printed a line that is not a JSON-RPC message");
    }
    const result = message.result as Message | null | undefined;
    if (message.method === undefined && result !== null && typeof result === "object") {
      if (typeof result.sessionId === "string" && result.sessionId !== "") this.sessionId ??= result.sessionId;
      // The prompt's response ends the turn, and with it the last step.
      if (result.stopReason !== undefined) this.closeStep();
      return;
    }
    if (message.method !== "session/update") return;
    const update = (message.params as { update?: Message } | null)?.update;
    if (update === null || typeof update !== "object") return;
    if (update.sessionUpdate === "agent_thought_chunk") {
      if (this.answered) this.closeStep();
      return;
    }
    if (update.sessionUpdate === "agent_message_chunk") {
      const content = update.content as { type?: unknown; text?: unknown } | null;
      if (content?.type !== "text" || typeof content.text !== "string") return;
      // Text after a step's tool calls belongs to the next model response.
      if (this.current.callIds.length > 0) this.closeStep();
      this.current.text += content.text;
      return;
    }
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
    if (typeof update.toolCallId !== "string" || update.toolCallId === "") {
      throw new ExperimentFailure(Code.Protocol, "Kimi ACP tool call update carries no call id");
    }
    let call = this.calls.get(update.toolCallId);
    if (call === undefined) {
      call = { argumentsText: "", settled: false };
      this.calls.set(update.toolCallId, call);
      // A call first seen after a result belongs to the next model response:
      // two steps that hold calls and no text are still two steps.
      if (this.answered) this.closeStep();
      this.current.callIds.push(update.toolCallId);
    }
    if (update.rawInput !== undefined) call.input = update.rawInput;
    const settles = update.status === "completed" || update.status === "failed";
    if (settles) {
      if (call.settled) throw new ExperimentFailure(Code.Protocol, "Kimi ACP reported two results for one tool call");
      call.settled = true; call.output = update.rawOutput;
      if (this.current.callIds.includes(update.toolCallId)) this.answered = true;
    } else if (call.input === undefined && !call.settled && update.status !== undefined) {
      // A call whose arguments never parsed gets no rawInput; the argument
      // text so far rides the update's one text block.
      const text = argumentText(update.content);
      if (text !== undefined) call.argumentsText = text;
    }
  }

  private closeStep(): void {
    if (this.current.text !== "" || this.current.callIds.length > 0) this.steps.push(this.current);
    this.current = { text: "", callIds: [] };
    this.answered = false;
  }

  /**
   * The frames print mode would have printed, in its order: each
   * assistant message, its tool results, and the resume hint that names
   * the session. `nativeName` answers a native call id with the tool name
   * the wire log recorded, or undefined when the log has no such call.
   */
  frames(nativeName: (callId: string) => string | undefined): Message[] {
    this.closeStep();
    const frames: Message[] = [];
    const native = (id: string): { id: string; name: string } => {
      // `<turn id>:<native call id>`; either part may hold a colon, so the
      // shortest suffix the wire log knows is the native id.
      for (let at = id.lastIndexOf(":"); at !== -1; at = at === 0 ? -1 : id.lastIndexOf(":", at - 1)) {
        const name = nativeName(id.slice(at + 1));
        if (name !== undefined) return { id: id.slice(at + 1), name };
      }
      const name = nativeName(id);
      if (name !== undefined) return { id, name };
      throw new ExperimentFailure(Code.HarnessLogMissing, `Kimi ACP tool call ${JSON.stringify(id)} has no record in the wire log`);
    };
    for (const step of this.steps) {
      const resolved = step.callIds.map((id) => ({ ...native(id), call: this.calls.get(id)! }));
      frames.push({ role: "assistant", ...(step.text === "" ? {} : { content: step.text }),
        ...(resolved.length === 0 ? {} : { tool_calls: resolved.map(({ id, name, call }) => ({ type: "function", id,
          function: { name, arguments: call.input === undefined ? call.argumentsText : JSON.stringify(call.input) } })) }) });
      for (const { id, call } of resolved) {
        if (!call.settled) continue;
        frames.push({ role: "tool", tool_call_id: id,
          content: typeof call.output === "string" ? call.output : JSON.stringify(call.output ?? null) });
      }
    }
    if (this.sessionId !== undefined) {
      frames.push({ role: "meta", type: "session.resume_hint", session_id: this.sessionId,
        command: `kimi -r ${this.sessionId}`, content: `To resume this session: kimi -r ${this.sessionId}` });
    }
    return frames;
  }
}

function argumentText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  for (const block of content as ({ type?: unknown; content?: { type?: unknown; text?: unknown } } | null)[]) {
    if (block?.type === "content" && block.content?.type === "text" && typeof block.content.text === "string") return block.content.text;
  }
  return undefined;
}
