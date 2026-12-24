/**
 * Droid's stream-jsonrpc wire, for the session's permission channel
 * (droid-ask-driver.ts). Facts read in Droid 0.221.0 (the installed
 * binary's schemas and `droid exec --help`; excerpts in
 * scratch/parity/review26/perm2/evidence/task3-research):
 *
 * - `droid exec --input-format stream-jsonrpc --output-format
 *   stream-jsonrpc` reads and writes one JSON object per line:
 *   `{jsonrpc: "2.0", factoryApiVersion: "1.0.0", type: "request" |
 *   "response" | "notification", ...}`. The help text: "CLI flags do not
 *   configure JSON-RPC sessions", so the session's settings travel in the
 *   requests.
 * - The client opens a session with `droid.initialize_session` (`machineId`
 *   and `cwd` required; `interactionMode`, `autonomyLevel`, `modelId`,
 *   `reasoningEffort` optional) or reopens one with `droid.load_session`
 *   (`sessionId`), then sends `droid.add_user_message` with a `messageId`
 *   and the text.
 * - The worker reports the turn as `droid.session_notification`
 *   notifications (`create_message`, `tool_call`, `agent_turn_completed`,
 *   `error`, and others), and asks before a tool call with a
 *   `droid.request_permission` request: `toolUses[]`, each with the
 *   `toolUse` (`id`, `name`, `input`) and a `confirmationType`, and the
 *   `options` it accepts. The answer is a response whose result is
 *   `{selectedOption}`: `proceed_once` allows this one request, `cancel`
 *   declines it.
 *
 * This module holds the frames and the rendering of a turn in the
 * stream-json wire the turn engine already reads
 * (src/result-envelope/droid.ts), so the rest of the Droid session code
 * is unchanged.
 */
type JsonObject = Record<string, unknown>;
const record = (value: unknown): value is JsonObject => value !== null && typeof value === "object" && !Array.isArray(value);

export const DROID_RPC_FORMAT = "stream-jsonrpc";
/** The autonomy level of an asking session: Droid's normal mode, which asks before edits and commands and runs its reading tools by itself. */
export const DROID_ASK_AUTONOMY = "off";
/** The machine a session names itself as: a label, not a registered machine. */
export const DROID_MACHINE_ID = "codemux";

/** Whether a turn's command runs Droid on the JSON-RPC wire. */
export function droidCommandAsks(argv: readonly string[]): boolean {
  return argv.some((arg, index) => argv[index - 1] === "--input-format" && arg === DROID_RPC_FORMAT);
}

export interface DroidAskPlan {
  /** The command on the JSON-RPC wire, without the flags that wire ignores. */
  argv: string[];
  /** The native session the print command resumed. */
  resumeId?: string;
  /** The model and effort the print command named: sent in the request that opens the session. */
  modelId?: string;
  reasoningEffort?: string;
}

/** The JSON-RPC form of a print command (buildDroidSessionCommand), or null when it is none. */
export function droidAskPlan(argv: readonly string[]): DroidAskPlan | null {
  const exec = argv.indexOf("exec"), format = argv.indexOf("--output-format", exec);
  if (exec < 0 || format < 0 || argv[format + 1] !== "stream-json") return null;
  const out = [...argv.slice(0, format), "--input-format", DROID_RPC_FORMAT, "--output-format", DROID_RPC_FORMAT];
  const plan: DroidAskPlan = { argv: out };
  for (let index = format + 2; index < argv.length; index += 1) {
    const flag = argv[index]!, value = argv[index + 1];
    // The session and its directory are named in the request; the wire refuses --fork.
    if (flag === "-s" || flag === "--fork") { if (value !== undefined) plan.resumeId = value; index += 1; continue; }
    if (flag === "--cwd") { index += 1; continue; }
    if (flag === "--reasoning-effort" && value !== undefined) plan.reasoningEffort = value;
    out.push(flag);
  }
  const model = argv.indexOf("-m", exec);
  if (model > exec && model < format && argv[model + 1] !== undefined) plan.modelId = argv[model + 1]!;
  return plan;
}

let serial = 0;
const frame = (body: JsonObject): string => `${JSON.stringify({ jsonrpc: "2.0", factoryApiVersion: "1.0.0", ...body })}\n`;
/** One client request; `id` is the string the response will carry. */
export function droidRequest(method: string, params: JsonObject): { id: string; line: string } {
  const id = `codemux-${++serial}`;
  return { id, line: frame({ type: "request", id, method, params }) };
}

/** The request that opens a new session or reopens a stored one. */
export function droidOpenRequest(plan: DroidAskPlan, cwd: string): { id: string; line: string } {
  if (plan.resumeId !== undefined) return droidRequest("droid.load_session", { sessionId: plan.resumeId });
  return droidRequest("droid.initialize_session", { machineId: DROID_MACHINE_ID, cwd, interactionMode: "auto", autonomyLevel: DROID_ASK_AUTONOMY,
    ...(plan.modelId === undefined ? {} : { modelId: plan.modelId }), ...(plan.reasoningEffort === undefined ? {} : { reasoningEffort: plan.reasoningEffort }) });
}

/** The settings a reopened session takes again: a stored session keeps the level of its last turn. */
export function droidSettingsRequest(plan: DroidAskPlan): { id: string; line: string } {
  return droidRequest("droid.update_session_settings", { interactionMode: "auto", autonomyLevel: DROID_ASK_AUTONOMY,
    ...(plan.modelId === undefined ? {} : { modelId: plan.modelId }), ...(plan.reasoningEffort === undefined ? {} : { reasoningEffort: plan.reasoningEffort }) });
}

/** The answer to one `droid.request_permission`. */
export function droidPermissionResponse(id: string, choice: "allow" | "deny"): string {
  return frame({ type: "response", id, result: { selectedOption: choice === "allow" ? "proceed_once" : "cancel" } });
}

export interface DroidToolUse { id: string; name: string; input: JsonObject; confirmationType: string | null }

export type DroidRpcLine =
  | { kind: "response"; id: string; result: JsonObject | null; error: string | null }
  | { kind: "ask"; id: string; toolUses: DroidToolUse[] }
  | { kind: "notification"; notification: JsonObject }
  /** Another line of the wire, which the turn does not use. */
  | { kind: "other" };

/** Reads one stdout line; null for a line that is no frame of the wire. */
export function parseDroidRpcLine(line: string): DroidRpcLine | null {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return null; }
  if (!record(value) || value["jsonrpc"] !== "2.0") return null;
  if (value["type"] === "response" && typeof value["id"] === "string") {
    const error = record(value["error"]) ? String(value["error"]["message"] ?? "unknown error") : null;
    return { kind: "response", id: value["id"], result: record(value["result"]) ? value["result"] : null, error };
  }
  const params = record(value["params"]) ? value["params"] : {};
  if (value["type"] === "request" && value["method"] === "droid.request_permission" && typeof value["id"] === "string") {
    const uses = Array.isArray(params["toolUses"]) ? params["toolUses"] : [];
    const toolUses = uses.flatMap((entry): DroidToolUse[] => {
      const use = record(entry) && record(entry["toolUse"]) ? entry["toolUse"] : null;
      if (use === null || typeof use["name"] !== "string" || use["name"] === "") return [];
      return [{ id: typeof use["id"] === "string" ? use["id"] : "", name: use["name"], input: record(use["input"]) ? use["input"] : {},
        confirmationType: typeof (entry as JsonObject)["confirmationType"] === "string" ? (entry as JsonObject)["confirmationType"] as string : null }];
    });
    return { kind: "ask", id: value["id"], toolUses };
  }
  if (value["type"] === "notification" && value["method"] === "droid.session_notification" && record(params["notification"])) {
    return { kind: "notification", notification: params["notification"] };
  }
  return { kind: "other" };
}

const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);

/** A turn's token counts in the keys of the stream-json completion event. */
export function droidCompletionUsage(tokenUsage: unknown): JsonObject {
  if (!record(tokenUsage)) return {};
  const usage: JsonObject = {};
  const put = (key: string, ...names: string[]): void => { for (const name of names) { const value = count(tokenUsage[name]); if (value !== undefined) { usage[key] = value; return; } } };
  put("input_tokens", "inputTokens");
  put("output_tokens", "outputTokens");
  put("cache_read_input_tokens", "cacheReadTokens", "cacheReadInputTokens");
  put("cache_creation_input_tokens", "cacheCreationTokens", "cacheWriteTokens", "cacheCreationInputTokens");
  put("thinking_tokens", "thinkingTokens");
  return usage;
}

/** Renders one turn's notifications as stream-json lines. One object per turn. */
export class DroidStreamRenderer {
  private finalText = "";
  private readonly seenCalls = new Set<string>();

  constructor(private readonly sessionId: string) {}

  /** The line that names the session, before anything else of the turn. */
  init(cwd: string): string { return JSON.stringify({ type: "system", subtype: "init", cwd, session_id: this.sessionId, tools: [] }); }

  /** The lines of one notification; `done` when it ended the turn. */
  render(notification: JsonObject): { lines: string[]; done: boolean } {
    const lines: string[] = [];
    const type = notification["type"];
    if (type === "create_message" && record(notification["message"])) {
      const message = notification["message"];
      const content = Array.isArray(message["content"]) ? message["content"] : [];
      if (message["role"] === "assistant") {
        const text = content.filter((block): block is JsonObject => record(block) && block["type"] === "text" && typeof block["text"] === "string").map((block) => block["text"] as string).join("");
        if (text !== "") { this.finalText = text; lines.push(JSON.stringify({ type: "message", role: "assistant", id: message["id"] ?? null, text, session_id: this.sessionId })); }
      }
      for (const block of content) {
        if (!record(block)) continue;
        if (block["type"] === "tool_use" && typeof block["id"] === "string") lines.push(...this.call(block));
      }
    } else if (type === "tool_result") {
      // A call's result is a notification of its own (0.221.0).
      lines.push(JSON.stringify({ type: "tool_result", id: notification["toolUseId"] ?? null, isError: notification["isError"] === true, value: notification["content"] ?? null, session_id: this.sessionId }));
    } else if (type === "error") {
      lines.push(JSON.stringify({ type: "error", message: typeof notification["message"] === "string" ? notification["message"] : "unknown error", session_id: this.sessionId }));
    } else if (type === "agent_turn_completed") {
      lines.push(JSON.stringify({ type: "completion", finalText: this.finalText, numTurns: 1, session_id: this.sessionId, usage: droidCompletionUsage(notification["tokenUsage"]) }));
      return { lines, done: true };
    }
    return { lines, done: false };
  }

  /** A call's own `tool_call` notifications arrive while its arguments are still streaming, the first with none.
   * The assistant message names the finished call, so the line is rendered from there, once per call id. */
  private call(use: JsonObject): string[] {
    const id = typeof use["id"] === "string" ? use["id"] : "";
    if (id === "" || this.seenCalls.has(id)) return [];
    this.seenCalls.add(id);
    return [JSON.stringify({ type: "tool_call", id, toolName: use["name"] ?? null, parameters: record(use["input"]) ? use["input"] : {}, session_id: this.sessionId })];
  }
}
