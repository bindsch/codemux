/**
 * The tools of a Cursor launch with `--no-web`, as an allowlist of proto
 * ToolCall names.
 *
 * `--exclude-tools web_search_tool_call,web_fetch_tool_call` does not remove
 * the web tools: cursor-agent 2026.12.23 only forwards the list to its server
 * (`x-cursor-agent-exclude-tools`), and the model still found WebSearch and
 * WebFetch in the native tool catalog and used both. `--allowed-tools` with
 * the web names left out removed them, catalog included (live on 2026-12-29).
 *
 * The task tool is left out too: a subagent has its own tool set. The names
 * exist in 2026.08.11 and 2026.12.23. cursor-agent exits 1 on a name it does
 * not know, so a renamed tool, or a build before 2026.08.11 that lacks one,
 * fails the launch, and a tool a later build adds stays off.
 */
export const CURSOR_NO_WEB_TOOLS: readonly string[] = [
  "read_tool_call", "glob_tool_call", "grep_tool_call", "ls_tool_call", "sem_search_tool_call", "read_lints_tool_call",
  "edit_tool_call", "delete_tool_call", "shell_tool_call", "write_shell_stdin_tool_call", "await_tool_call",
  "read_todos_tool_call", "update_todos_tool_call", "create_plan_tool_call", "ask_question_tool_call", "switch_mode_tool_call",
  "get_mcp_tools_tool_call", "mcp_tool_call", "list_mcp_resources_tool_call", "read_mcp_resource_tool_call",
  "generate_image_tool_call", "reflect_tool_call",
];

/** The tool arguments of `--no-web`. `--tools none` has a narrower allowlist of its own. */
export function cursorNoWebArgs(request: { web?: boolean; tools?: string }): string[] {
  return request.web === false && request.tools !== "none" ? ["--allowed-tools", CURSOR_NO_WEB_TOOLS.join(",")] : [];
}
