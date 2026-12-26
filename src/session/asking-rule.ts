/**
 * The asking rule of a session at `--auto low` (docs/session-protocol.md,
 * "What a session asks at low"):
 *
 *   The caller is asked before every tool call that writes, executes or
 *   reaches the network. A read inside the working directory is not asked.
 *
 * Each harness with a permission channel follows it through its own
 * permission configuration where it has one, and through codemux's answer
 * to the harness's own request where it has none. `ASKING_RULE` names the
 * carrier per harness; tests/session-asking-rule.test.ts checks every row
 * against the command, the settings or the driver that carries it.
 */
import type { AgentId } from "../types.js";
import { pathInsideScope } from "./ceiling/paths.js";

/** The harnesses whose sessions have a permission channel. */
export const ASKING_AGENTS = ["claude", "zai", "codex", "gemini", "cline", "copilot", "pi", "qwen", "kimi", "opencode", "goose", "openhands", "droid", "aider"] as const satisfies readonly AgentId[];
export type AskingAgent = (typeof ASKING_AGENTS)[number];

export interface AskingRuleRow {
  /**
   * What makes the harness follow the rule:
   * - `setting`: the harness's own permission setting, passed at launch;
   * - `extension`: an extension codemux loads into the harness, which asks;
   * - `answer`: the harness asks about every call, and codemux answers a
   *   read inside the working directory itself, without a
   *   `permission_request`.
   */
  carrier: "setting" | "extension" | "answer";
  /** The setting, in the harness's own words. */
  how: string;
  /** What runs unasked. */
  unasked: string;
}

export const ASKING_RULE: Readonly<Record<AskingAgent, AskingRuleRow>> = {
  claude: { carrier: "setting", how: "--permission-mode manual with --permission-prompt-tool stdio, and no allow rule",
    unasked: "Read, Grep, Glob, LS inside the working directory, and the shell commands Claude Code itself classifies as read-only" },
  zai: { carrier: "setting", how: "--permission-mode manual with --permission-prompt-tool stdio, and no allow rule",
    unasked: "Read, Grep, Glob, LS inside the working directory, and the shell commands the harness itself classifies as read-only" },
  codex: { carrier: "setting", how: "approvalPolicy on-request in a read-only sandbox without network",
    unasked: "every command that runs inside the read-only sandbox: it can write nothing and reach no network" },
  gemini: { carrier: "setting", how: "--approval-mode default", unasked: "its reading tools (read_file, list_directory, glob, search_file_content)" },
  cline: { carrier: "answer", how: "--auto-approve false asks about every call; codemux answers a request of kind `read` or `search` that names at least one path, all inside the working directory",
    unasked: "read_files, and a search that names its paths, inside the working directory" },
  copilot: { carrier: "setting", how: "session.permissions.configure: approveAllReadPermissionRequests true, approveAllToolPermissionRequests false, paths and urls restricted",
    unasked: "reads inside the working directory" },
  pi: { carrier: "extension", how: "the codemux-ask extension asks before every tool that is not read, grep, find or ls", unasked: "read, grep, find, ls" },
  qwen: { carrier: "setting", how: "--approval-mode default on the stream-json input wire", unasked: "its reading tools (read_file, glob, grep_search, list_directory)" },
  kimi: { carrier: "setting", how: "the manual mode of `kimi acp` with permission.rules that ask for Write, Edit, Bash, WebSearch and FetchURL",
    unasked: "Read, Grep, Glob and its other tools that change nothing" },
  opencode: { carrier: "setting", how: "OPENCODE_PERMISSION asks for edit, bash, webfetch and websearch", unasked: "read, glob, grep, list" },
  goose: { carrier: "answer", how: "GOOSE_MODE=approve asks about every call; codemux answers the developer extension's `tree` inside the working directory",
    unasked: "the directory listing `tree` inside the working directory; Goose reads files through its shell tool, which asks" },
  openhands: { carrier: "answer", how: "the always-ask mode of `openhands acp` asks about every action; codemux answers a request whose pending actions are all reads inside the working directory or thoughts",
    unasked: "file_editor `view` inside the working directory, and `think`" },
  droid: { carrier: "setting", how: "autonomyLevel off (Droid's normal mode) in droid.initialize_session on the JSON-RPC wire",
    unasked: "its reading tools (Read, LS, Grep, Glob)" },
  aider: { carrier: "answer", how: "aider's own confirmations, read from its output with --no-fancy-input; codemux answers `Add file to the chat?` inside the working directory",
    unasked: "`Add file to the chat?` inside the working directory; aider runs no shell command in a session (--no-suggest-shell-commands)" },
};

/**
 * The harnesses that do not follow the rule in every session, with the
 * exception. Each is a gap of the parity cell
 * `session.permission-channel.same-asking-rule`.
 */
export const ASKING_RULE_EXCEPTIONS: Readonly<Partial<Record<AskingAgent, string>>> = {
  kimi: "a session without a private Kimi home (no --hermetic, no --enable-playwright-mcp, no strict sandbox) runs Write and Edit in a Git working directory, WebSearch and FetchURL unasked",
  codex: "a command that fits the read-only sandbox executes unasked (approvalPolicy on-request asks only for what the sandbox refuses), and no live session has shown what Codex asks",
};

/** The ask rules of an asking OpenCode turn (`OPENCODE_PERMISSION`); `mcp` adds the attached MCP server's tools. */
export function openCodeAskPermission(mcp: boolean): Record<string, "ask"> {
  return { edit: "ask", bash: "ask", webfetch: "ask", websearch: "ask", ...(mcp ? { "playwright_*": "ask" } : {}) };
}

/** The tools an asking Kimi session asks about by rule, beside what its manual mode asks about already. */
export const KIMI_ASK_TOOLS: readonly string[] = ["Write", "Edit", "Bash", "WebSearch", "FetchURL"];

/** Whether a path a tool call names lies inside the session's working directory. A value that is no path is outside. */
export function insideWorkingDirectory(path: unknown, cwd: string): boolean {
  if (typeof path !== "string" || path === "" || path.includes("\0")) return false;
  // The path goes to pathInsideScope as written. It joins a relative path
  // without collapsing `..`, so that `link/../secret` is judged where the
  // kernel opens it: `..` applies to the link's target, not to its name.
  // `resolve(cwd, path)` here collapsed it by text first and judged
  // `cwd/secret` (review a31).
  return pathInsideScope(path, cwd).allowable;
}

type JsonObject = Record<string, unknown>;
const record = (value: unknown): value is JsonObject => value !== null && typeof value === "object" && !Array.isArray(value);

/** The paths an ACP tool call's arguments name: `path`, `paths[]`, and `files[].path` (Cline's read_files). */
function namedPaths(input: unknown): unknown[] {
  if (!record(input)) return [];
  const files = Array.isArray(input["files"]) ? input["files"].map((file) => (record(file) ? file["path"] : file)) : [];
  return [...("path" in input ? [input["path"]] : []), ...(Array.isArray(input["paths"]) ? input["paths"] : []), ...files];
}

/**
 * Whether an ACP tool call is a read inside the working directory: its
 * kind is `read`, or `search`, and every path its arguments name is
 * inside. A call that names no recognized path asks, whatever its kind:
 * a harness may name the target under a key this rule does not know, so
 * no path is not proof that the call stays inside (review a35).
 */
export function acpReadInside(toolCall: JsonObject, cwd: string): boolean {
  const kind = toolCall["kind"];
  if (kind !== "read" && kind !== "search") return false;
  const paths = namedPaths(toolCall["rawInput"]);
  if (paths.length === 0) return false;
  return paths.every((path) => insideWorkingDirectory(path, cwd));
}
