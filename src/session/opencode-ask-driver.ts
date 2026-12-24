/**
 * The permission channel of an opencode session.
 *
 * `opencode run` answers its own `permission.asked` events, "once" under
 * `--auto` and "reject" otherwise (opencode-session.ts). Its ACP server,
 * `opencode acp`, forwards each one to the client as
 * `session/request_permission` with the options `once`, `always` and
 * `reject`, and replies to OpenCode with the client's choice (OpenCode
 * 1.19.5, the ACP permission handler in the installed binary). codemux
 * answers with the once option or the reject option.
 *
 * A turn at `--auto low` (acp-ask-mode.ts) therefore runs as one ACP
 * connection through the print bridge (acp-print-bridge.ts): the turn's
 * command becomes `opencode acp` under the same environment assignments
 * and with the same `--pure`, the session is reopened by its native id
 * (`session/resume`, the same store `--session` reads), and `--agent`,
 * `--model` and `--variant` go in as `session/set_mode`,
 * `session/set_model` and the `effort` config option. What the turn did
 * is rendered in the `run --format json` wire the driver reads.
 *
 * What OpenCode asks about follows the asking rule (asking-rule.ts). The
 * `build` agent allows edits and shell commands by itself, so the turn's
 * environment carries `OPENCODE_PERMISSION` with `ask` for `edit`, `bash`,
 * `webfetch` and `websearch`, which OpenCode merges over the `permission`
 * of every config layer. Beside it OpenCode asks, as before, when a tool
 * reaches outside the working directory (`external_directory`), reads an
 * environment file, or repeats a call (`doom_loop`). An operator's or a
 * project's rule for one agent (`agent.<name>.permission`) is evaluated
 * after the global rules and still wins.
 *
 * Usage: the ACP result names the last model response only, so the turn's
 * usage is read from OpenCode's store, where the session row keeps running
 * totals (`opencode.db`, table `session`, columns `tokens_*` and `cost`):
 * the difference between the reading before the turn and the one after
 * the prompt's result. It is rendered as one `step_finish` line, so an
 * asking turn reports one `usage` event with the turn's sum.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { opencodeRealDataDir } from "../adapters/opencode-home.js";
import { acpAsks } from "./acp-ask-mode.js";
import { openCodeAskPermission } from "./asking-rule.js";
import { AcpPrintBridge, acpOutputText, type AcpPrintPlan, type AcpPrintRenderer } from "./acp-print-bridge.js";
import { OpenCodeSessionDriver, type OpenCodeDriverOptions } from "./opencode-driver.js";
import { OPENCODE_SESSION_ID_PATTERN } from "./opencode-session.js";
import { buildInputAck } from "./protocol.js";

type JsonObject = Record<string, unknown>;
type Totals = { input: number; output: number; reasoning: number; read: number; write: number; cost: number };
const ZERO: Totals = { input: 0, output: 0, reasoning: 0, read: 0, write: 0, cost: 0 };

/** One session's running totals in OpenCode's store, or null when the store names none. */
export function readOpenCodeStoreTotals(dataDir: string, sessionId: string): Totals | null {
  const path = join(dataDir, "opencode.db");
  if (!existsSync(path)) return null;
  let database: Database | null = null;
  try {
    database = new Database(path, { readonly: true });
    const row = database.query("SELECT tokens_input AS input, tokens_output AS output, tokens_reasoning AS reasoning, tokens_cache_read AS read, " +
      "tokens_cache_write AS write, cost FROM session WHERE id = ?").get(sessionId) as Record<string, unknown> | null;
    if (row === null) return null;
    const totals = { ...ZERO };
    for (const key of Object.keys(ZERO) as (keyof Totals)[]) {
      const value = row[key];
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
      totals[key] = value;
    }
    return totals;
  } catch { return null; }
  finally { try { database?.close(); } catch { /* read-only handle */ } }
}

/** The `step_finish` part of what a turn added to the store's totals; null when a total went down. */
export function openCodeTurnPart(before: Totals, after: Totals): JsonObject | null {
  const delta = { ...ZERO };
  for (const key of Object.keys(ZERO) as (keyof Totals)[]) {
    delta[key] = after[key] - before[key];
    if (delta[key] < 0) return null;
  }
  return { tokens: { input: delta.input, output: delta.output, reasoning: delta.reasoning, cache: { read: delta.read, write: delta.write },
    total: delta.input + delta.output + delta.reasoning + delta.read + delta.write }, cost: delta.cost };
}

/** The ACP plan of a print command (buildOpenCodeTurnCommand), or null when it is no `run` command. */
export function openCodeAcpPlan(argv: readonly string[], environment: NodeJS.ProcessEnv = process.env): AcpPrintPlan | null {
  const at = argv.indexOf("opencode"), run = argv.indexOf("run", at);
  if (at < 0 || run < 0 || argv[run + 1] !== "--format") return null;
  const flag = (name: string): string | undefined => { const index = argv.indexOf(name, run); return index < 0 ? undefined : argv[index + 1]; };
  const model = flag("--model"), agent = flag("--agent"), variant = flag("--variant"), resumeId = flag("--session");
  // The store the turn's process writes: the data home its own command names, else the operator's.
  const redirected = argv.slice(0, at).findLast((word) => word.startsWith("XDG_DATA_HOME="))?.slice("XDG_DATA_HOME=".length);
  const dataDir = redirected === undefined ? opencodeRealDataDir(environment) : join(redirected, "opencode");
  const before = resumeId === undefined ? ZERO : readOpenCodeStoreTotals(dataDir, resumeId);
  // The asking rule (asking-rule.ts): OPENCODE_PERMISSION is merged over every config layer's `permission`.
  const ask = `OPENCODE_PERMISSION=${JSON.stringify(openCodeAskPermission(argv.slice(0, at).some((word) => word.startsWith("OPENCODE_CONFIG_CONTENT=") && word.includes('"playwright"'))))}`;
  const prefix = argv[0] === "env" ? [...argv.slice(0, at).filter((word) => !word.startsWith("OPENCODE_PERMISSION=")), ask] : ["env", ask, ...argv.slice(0, at)];
  return {
    argv: [...prefix, ...argv.slice(at, run), "acp"],
    ...(resumeId === undefined ? {} : { resumeId }),
    configure: async (call) => {
      if (agent !== undefined) await call("session/set_mode", { modeId: agent });
      if (model !== undefined) await call("session/set_model", { modelId: model });
      if (variant !== undefined) await call("session/set_config_option", { configId: "effort", value: variant });
    },
    usage: (sessionId) => {
      const after = readOpenCodeStoreTotals(dataDir, sessionId);
      return before === null || after === null ? null : openCodeTurnPart(before, after);
    },
  };
}

const count = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);

/** The `step_finish` part of a turn's usage: the store's difference as read, or the ACP result's `usage` (the last model response). */
function stepFinishPart(usage: JsonObject): JsonObject {
  if (usage["tokens"] !== undefined) return usage;
  return { tokens: { input: count(usage["inputTokens"]), output: count(usage["outputTokens"]), reasoning: count(usage["thoughtTokens"]) ?? 0,
    cache: { read: count(usage["cachedReadTokens"]) ?? 0, write: count(usage["cachedWriteTokens"]) ?? 0 }, total: count(usage["totalTokens"]) } };
}

/** OpenCode's `run --format json` wire (opencode-session.ts parseOpenCodeRunLine). */
export const OPENCODE_PRINT_RENDERER: AcpPrintRenderer = {
  session: (id) => [JSON.stringify({ type: "step_start", timestamp: Date.now(), sessionID: id, part: { type: "step-start" } })],
  text: (id, text) => [JSON.stringify({ type: "text", timestamp: Date.now(), sessionID: id, part: { type: "text", text } })],
  toolCall: () => [],
  toolResult: (id, call, output, isError) => {
    const text = acpOutputText(output);
    return [JSON.stringify({ type: "tool_use", timestamp: Date.now(), sessionID: id, part: { type: "tool", id: call.id, tool: call.name,
      state: { status: isError ? "error" : "completed", input: call.input, output: text, ...(isError ? { error: text === "" ? "the tool call did not complete" : text } : {}) } } })];
  },
  end: (id, usage) => (usage === null ? [] : [JSON.stringify({ type: "step_finish", timestamp: Date.now(), sessionID: id, part: { type: "step-finish", ...stepFinishPart(usage) } })]),
  error: (id, message) => (id === null ? [] : [JSON.stringify({ type: "error", timestamp: Date.now(), sessionID: id, error: { name: "AcpTurnError", data: { message } } })]),
};

export class OpenCodeAskSessionDriver extends OpenCodeSessionDriver {
  private readonly bridge: AcpPrintBridge;
  private inputEnded = false;

  constructor(options: OpenCodeDriverOptions & { permissionTimeoutMs?: number }) {
    const asks = acpAsks({ autonomy: options.autonomy, denyPolicy: options.permissionPolicy === "deny", tools: options.tools });
    const bridge = new AcpPrintBridge({ label: "OpenCode", idPattern: OPENCODE_SESSION_ID_PATTERN, cwd: options.cwd, autonomy: options.autonomy,
      permissionTimeoutMs: options.permissionTimeoutMs, plan: (argv) => (asks ? openCodeAcpPlan(argv) : null), render: OPENCODE_PRINT_RENDERER });
    super({ ...options, spawnTurn: (argv, abandoned, checks) => bridge.spawn((command) => options.spawnTurn(command, abandoned, checks), argv, true) });
    this.bridge = bridge;
    bridge.attach({
      emit: (build) => this.emit(build(++this.seq, this.sessionIdOrEmpty())),
      ack: (input, ok, reason) => this.emit(buildInputAck(++this.seq, this.sessionIdOrEmpty(), input, ok, reason)),
      line: (line) => super.handleHarnessLine(line),
    });
  }

  override handleHarnessLine(line: string): void {
    if (!this.bridge.handleLine(line)) super.handleHarnessLine(line);
  }

  override handleCallerEnd(error?: unknown): void { this.inputEnded = true; super.handleCallerEnd(error); }

  override handleCallerLine(line: string): void {
    if (line.trim() !== "" && !this.finished && this.bridge.callerLine(line, {
      nextInputSeq: () => this.fsm.nextInputSeq(), capabilities: this.capabilities,
      hasActiveTurn: this.fsm.state === "turn_active", shuttingDown: this.inputEnded })) return;
    super.handleCallerLine(line);
  }

  /** The end path's first step: the caller can answer nothing from here on. */
  protected override clearTimers(): void { this.bridge.shutdown(); super.clearTimers(); }
}
