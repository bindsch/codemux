/**
 * The permission channel of a kimi session.
 *
 * Kimi's print mode forces its permission mode to `auto` and asks nobody
 * (kimi-session.ts). Its ACP server, `kimi acp`, starts a session in the
 * `default` mode, "Manual approvals; tools execute normally", and sends
 * `session/request_permission` before a tool call that needs approval
 * (Kimi 2.10.0, packages/acp-server/src: modes.ts, approval.ts,
 * server.ts, read in the installed binary). The request's options are
 * `approve_once`, `approve_always` and `reject`; codemux answers with the
 * once option or the reject option.
 *
 * A turn at `--auto low` (acp-ask-mode.ts) therefore runs as one ACP
 * connection through the print bridge (acp-print-bridge.ts): the turn's
 * command becomes `kimi acp` under the same environment assignments, the
 * session is reopened by its native id (`session/resume`, the same store
 * `--session` reads), `--model` goes in as `session/set_model`, and the
 * mode is set to `default` on every turn, because a session keeps the
 * mode of its last turn and a print turn leaves `auto`. What the turn did
 * is rendered in the print wire the driver reads: assistant lines, tool
 * lines, and the closing resume hint.
 *
 * `kimi acp` takes no `--skills-dir` and no `--agent-file`. A hermetic
 * session without `--experiment-project-settings` passes `--skills-dir`
 * to keep the user's and the project's skills out. Under ACP the user's
 * are out already (the private home holds none), and the project's are
 * the two directories Kimi discovers (packages/agent-core-v2
 * skill/catalog/skillRoots.ts, 2.10.0): `.kimi-code/skills` and
 * `.agents/skills` under the nearest directory with `.git`. The sandbox
 * of a hermetic turn hides `.kimi-code` and `.agents` from the turn's
 * process (src/hermetic-shadow.ts, HERMETIC_SHADOW_NAMES.kimi), and Kimi
 * skips a skill root it cannot read, so the ACP server loads no project
 * skill either. A turn at `--auto low` is always sandboxed
 * (requiresSandboxForAutonomy). A plan asked for without that sandbox
 * keeps the print mode in a project that has one of the directories.
 */
import { lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { TurnChild } from "./kimi-machine/types.js";
import { KimiSessionDriver, type KimiDriverOptions } from "./kimi-driver.js";
import { shadowsHermeticInstructions } from "../hermetic-shadow.js";
import { acpAsks } from "./acp-ask-mode.js";
import { AcpPrintBridge, acpOutputText, type AcpPrintChild, type AcpPrintPlan, type AcpPrintRenderer } from "./acp-print-bridge.js";
import { KIMI_SESSION_ID_PATTERN, kimiSessionCapabilities } from "./kimi-session.js";
import { buildInputAck } from "./protocol.js";

/** The project skill directories Kimi would discover from a working directory. */
export function kimiProjectSkillDirs(cwd: string): string[] {
  let root = resolve(cwd);
  for (let directory = root; ; directory = dirname(directory)) {
    if (lstatSync(join(directory, ".git"), { throwIfNoEntry: false }) !== undefined) { root = directory; break; }
    if (dirname(directory) === directory) break;
  }
  return [join(root, ".kimi-code", "skills"), join(root, ".agents", "skills")].filter((path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined);
}

/** The ACP plan of a print command (buildKimiSessionCommand), or null when the command names what `kimi acp` cannot take. */
export function kimiAcpPlan(argv: readonly string[], cwd: string, projectSkillsHidden = false): AcpPrintPlan | null {
  // The command's own words end with `--output-format stream-json --prompt <text>`: the text is never read as a flag.
  const at = argv.indexOf("kimi"), prompt = argv.length - 2, format = prompt - 2;
  if (at < 0 || format <= at || argv[format] !== "--output-format" || argv[prompt] !== "--prompt") return null;
  const flag = (name: string): string | undefined => { const index = argv.indexOf(name, at); return index > at && index < format ? argv[index + 1] : undefined; };
  if (flag("--agent-file") !== undefined) return null;
  if (flag("--skills-dir") !== undefined && !projectSkillsHidden && kimiProjectSkillDirs(cwd).length > 0) return null;
  const model = flag("--model"), resumeId = flag("--session");
  return {
    argv: [...argv.slice(0, at + 1), "acp"],
    prompt: argv[prompt + 1] ?? "",
    ...(resumeId === undefined ? {} : { resumeId }),
    configure: async (call) => {
      await call("session/set_mode", { modeId: "default" });
      if (model !== undefined) await call("session/set_model", { modelId: model });
    },
  };
}

/** Kimi's stream-json print wire (kimi-session.ts parseKimiStreamLine). */
export const KIMI_PRINT_RENDERER: AcpPrintRenderer = {
  session: () => [],
  text: (_id, text) => [JSON.stringify({ role: "assistant", content: text })],
  toolCall: (_id, call) => [JSON.stringify({ role: "assistant", tool_calls: [{ type: "function", id: call.id, function: { name: call.name, arguments: JSON.stringify(call.input) } }] })],
  toolResult: (_id, call, output) => [JSON.stringify({ role: "tool", tool_call_id: call.id, content: acpOutputText(output) })],
  end: (id) => [JSON.stringify({ role: "meta", type: "session.resume_hint", session_id: id, command: `kimi -r ${id}`, content: `To resume this session: kimi -r ${id}` })],
  error: (_id, message) => [JSON.stringify({ type: "error", message })],
};

export class KimiAskSessionDriver extends KimiSessionDriver {
  private readonly bridge: AcpPrintBridge;
  private readonly capabilities = kimiSessionCapabilities();

  constructor(options: KimiDriverOptions & { permissionTimeoutMs?: number }) {
    const asks = acpAsks({ autonomy: options.autonomy, denyPolicy: options.permissionPolicy === "deny", tools: options.tools });
    // The hermetic turn's sandbox hides the project's skill directories from `kimi acp`.
    const hidden = shadowsHermeticInstructions({ agent: "kimi", hermetic: options.hermetic, sandboxed: options.sandboxed, experimentProjectSettings: options.experimentProjectSettings });
    const bridge = new AcpPrintBridge({ label: "Kimi", idPattern: KIMI_SESSION_ID_PATTERN, cwd: options.cwd, autonomy: options.autonomy,
      permissionTimeoutMs: options.permissionTimeoutMs, plan: (argv) => (asks ? kimiAcpPlan(argv, options.cwd, hidden) : null), render: KIMI_PRINT_RENDERER });
    super({ ...options, askRules: asks, spawnTurn: (argv, abandoned, checks) =>
      bridge.spawn((command) => options.spawnTurn(command, abandoned, checks) as Promise<TurnChild & AcpPrintChild>, argv, false) });
    this.bridge = bridge;
    bridge.attach({
      emit: (build) => this.emit(build(++this.seq, this.state.sessionId ?? "")),
      ack: (input, ok, reason) => this.emit(buildInputAck(++this.seq, this.state.sessionId ?? "", input, ok, reason)),
      line: (line) => super.handleHarnessLine(line),
    });
  }

  override handleHarnessLine(line: string): void {
    if (!this.bridge.handleLine(line)) super.handleHarnessLine(line);
  }

  override handleCallerLine(line: string): void {
    if (line.trim() !== "" && this.state.phase !== "ended" && this.bridge.callerLine(line, {
      nextInputSeq: () => ++this.state.inputSeq, capabilities: this.capabilities,
      hasActiveTurn: this.state.turn !== null, shuttingDown: this.state.end.cause !== null })) return;
    super.handleCallerLine(line);
    // The line began the session's end (a shutdown): the caller answers nothing from here on.
    if (this.state.end.cause !== null) this.bridge.shutdown();
  }

  /** The caller's input closed: a pending request can no longer be answered. */
  override handleCallerEnd(error?: unknown): void { this.bridge.shutdown(); super.handleCallerEnd(error); }

  override dispose(): void { this.bridge.shutdown(); super.dispose(); }
}
