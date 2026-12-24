/**
 * The arguments of one headless cursor-agent launch, after the entry
 * point: the wire format, the sandbox switch, the model, the tool
 * selection, the autonomy flags and the MCP approval. Extracted from
 * adapters/cursor.ts (file-size split) without behavior change.
 */
import type { AutonomyLevel, RunRequest } from "./types.js";

/** The one no-op entry of the tool allowlist (see the tools-none comment below). */
export const CURSOR_NO_OP_TOOL = "reflect_tool_call";
/** The allowlist entry of every MCP tool (proto ToolCall oneof name, cursor-agent 2026.12.10). */
export const CURSOR_MCP_TOOL = "mcp_tool_call";

/**
 * The tools of a read-only launch, as an allowlist of proto ToolCall names
 * (cursor-agent 2026.12.23 index.js, the `ToolCall` descriptor): reading,
 * listing and searching files, the plan and todo tools, the lookup of the
 * native tool catalog (`get_mcp_tools_tool_call`, through which the model
 * finds WebFetch and WebSearch), and the two web tools. No shell, edit,
 * delete, MCP, subagent or mode-switch tool is in it.
 */
export const CURSOR_READ_ONLY_TOOLS: readonly string[] = [
  "read_tool_call", "glob_tool_call", "grep_tool_call", "ls_tool_call", "sem_search_tool_call", "read_lints_tool_call",
  "read_todos_tool_call", "update_todos_tool_call", "create_plan_tool_call", "ask_question_tool_call", CURSOR_NO_OP_TOOL,
  "get_mcp_tools_tool_call", "web_search_tool_call", "web_fetch_tool_call",
];
/** The tools of a low launch: the read-only set and the two file-changing tools. */
export const CURSOR_LOW_TOOLS: readonly string[] = [...CURSOR_READ_ONLY_TOOLS, "edit_tool_call", "delete_tool_call"];

/** What decides the autonomy flags of one launch beside the level. */
export interface CursorAutonomyFacts {
  /** `--tools none`: the caller's own allowlist is the tool set. */
  toolsNone?: boolean;
  /** `--no-web`: the web tools are removed, so nothing needs the web approval. */
  noWeb?: boolean;
  /** An experiment run (`--experiment-mcp`, `--experiment-project-settings`):
   * its approvals are the experiment's subject and stay Cursor's own. */
  experiment?: boolean;
  /** codemux attaches an MCP server to this launch (`--enable-playwright-mcp`):
   * the allowlist then keeps the MCP entry, or the server's tools would not
   * be offered. The CLI refuses that option below high on Cursor today
   * (src/adapters/cursor.ts, src/session/cli-request.ts), so this decides
   * only for a caller that builds the command directly. */
  mcpServer?: boolean;
  /** The operator's Cursor configuration has allow rules or MCP servers
   * (src/cursor-operator-rules.ts): a `low` launch keeps Cursor's own flags,
   * so those rules work as before; the web tools are then denied as before. */
  operatorRules?: boolean;
}

/** Cursor's own flags per level: plan mode, its default approvals, the
 * classifier, and force. The TUI launches with these at every level: there
 * the operator answers the web approval ("Allow web fetch?"), and a
 * tool allowlist would take away the shell commands the operator may approve. */
export function cursorNativeAutonomyArgs(level: AutonomyLevel): string[] {
  if (level === "read-only") return ["--mode", "plan"];
  if (level === "low") return [];
  return level === "medium" ? ["--auto-review"] : ["--force"];
}

/**
 * The autonomy flags of a Cursor launch (run, check, session turn, TUI).
 *
 * A headless run answers the model's web approval itself: a web search is
 * approved under `--force` or the `autoAcceptWebSearch` setting, and a web
 * fetch under `--force` alone (2026.12.23, 4222.index.js, the print loop's
 * `query`: `approveWebSearch:_||...autoAcceptWebSearch===!0,approveWebFetch:_`,
 * where `_` is `V.force??!1`). Without `--force` both end in
 * `{"rejected":{"reason":"User Rejected"}}`, and the model answers from
 * memory. Fetching and searching read, so read-only and low carry
 * `--force` with an allowlist of tools: `--force` approves what the
 * allowlist leaves, and the allowlist leaves no shell, MCP, subagent or
 * mode-switch tool (read-only: no file-changing tool either). The names
 * are validated by cursor-agent, which exits 1 on an unknown one, so a
 * renamed tool fails the launch instead of widening the set.
 *
 * `--tools none`, `--no-web` and the experiment runs keep the flags without
 * `--force`: the first two leave no web tool to approve, and an experiment's
 * approvals are its subject.
 */
export function cursorAutonomyArgs(level: AutonomyLevel, facts: CursorAutonomyFacts = {}): string[] {
  const native = cursorNativeAutonomyArgs(level);
  if (level === "medium" || level === "high") return native;
  if (facts.toolsNone || facts.noWeb || facts.experiment) return native;
  if (level === "low" && facts.operatorRules) return native;
  const tools = [...(level === "read-only" ? CURSOR_READ_ONLY_TOOLS : CURSOR_LOW_TOOLS), ...(facts.mcpServer ? [CURSOR_MCP_TOOL] : [])];
  return [...native, "--force", "--allowed-tools", tools.join(",")];
}

/** The facts of a run request that decide its autonomy flags. */
export function cursorAutonomyFacts(request: Pick<RunRequest, "tools" | "web" | "experimentMcp" | "experimentProjectSettings" | "enablePlaywrightMcp">): CursorAutonomyFacts {
  return { toolsNone: request.tools === "none", noWeb: request.web === false, mcpServer: request.enablePlaywrightMcp === true,
    experiment: request.experimentMcp !== undefined || request.experimentProjectSettings === true };
}

export function cursorRunArgs(request: RunRequest, model: string | undefined, autonomyArgs: readonly string[], experiment = false): string[] {
  const cmd = [
    "--print",
    "--output-format",
    // Every run launches on the stream-json wire, plain runs included:
    // the text format prints only the buffer after the last tool call
    // (`de`, 1706.index.js result writer), so a tool-using run exited 0
    // with stdout "\n" while its reply rode the result line's `result`
    // (K, the full accumulated text) on the stream and json wires —
    // the usage events the ledger sums ride stream-json only
    // (src/result-envelope/cursor.ts, cursor 2026.11.05, read
    // 2026-11-09).
    "stream-json",
    "--trust",
  ];
  if (request.sandboxed) {
    cmd.push("--sandbox", "disabled");
  }
  if (model) {
    cmd.push("--model", model);
  }
  if (request.web === false) {
    // --exclude-tools parses a comma-separated list validated against
    // the proto ToolCall oneof field names, aborting with exit 1 on any
    // unknown value ("Invalid --exclude-tools value(s): ${s}. Expected
    // one of: ${r.join(", ")}", 1706.index.js option module) — fail
    // closed. web_search_tool_call and web_fetch_tool_call are the live
    // web tools (proto descriptor, index.js class lo at offset 5173140;
    // the renderer pairs them with "Searched web" and "Fetched";
    // fetch_tool_call is a legacy entry no renderer prints), so `--no-web`
    // removes exactly the two.
    cmd.push(
      "--exclude-tools",
      "web_search_tool_call,web_fetch_tool_call"
    );
  }
  if (request.tools === "none") {
    // "Allow only proto ToolCall oneof tool(s) for this session"
    // (--allowed-tools help): an allowlist, so a tool a later build
    // adds stays excluded, and reflect_tool_call is the one no-op entry
    // — the model may call it and it answers nothing. Values are
    // validated against the proto names with exit 1 on any unknown
    // name (1706.index.js), so a renamed tool fails the run instead of
    // quietly restoring the tool set.
    // An experiment run keeps the MCP entry too: its private home defines the
    // experiment server alone (src/cursor-experiment-run.ts).
    cmd.push("--allowed-tools", experiment ? `${CURSOR_NO_OP_TOOL},${CURSOR_MCP_TOOL}` : CURSOR_NO_OP_TOOL);
  }
  cmd.push(...autonomyArgs);
  if (request.enablePlaywrightMcp || experiment) {
    // The server of the per-run file, or of an experiment's private
    // home, needs an approval, and a headless run has no one to ask
    // (src/cursor-mcp.ts, src/cursor-experiment-run.ts).
    cmd.push("--approve-mcps");
  }
  return cmd;
}
