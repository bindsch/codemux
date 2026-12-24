/** Cursor's web tools at read-only and low (src/cursor-run-command.ts).
 *
 * A headless cursor-agent approves a web fetch only under --force and a web
 * search only under --force or the autoAcceptWebSearch setting (2026.12.23,
 * the print loop's `query`). Without it both calls end in
 * `{"rejected":{"reason":"User Rejected"}}`: live through codemux on
 * 2026-12-24 at `--mode plan`. Read-only and low therefore carry --force
 * with an allowlist of tools; these tests pin the flags and what the
 * allowlist leaves out. The live proof per level is in the web-access
 * parity cells (src/parity/reasons-web-access.ts). */
import { describe, expect, test } from "bun:test";
import { CursorAdapter } from "../src/adapters/cursor.js";
import {
  CURSOR_LOW_TOOLS, CURSOR_MCP_TOOL, CURSOR_READ_ONLY_TOOLS, cursorAutonomyArgs, cursorAutonomyFacts, cursorNativeAutonomyArgs,
  cursorRunArgs,
} from "../src/cursor-run-command.js";
import { buildCursorSessionCommand, cursorSessionAutonomyFlags } from "../src/session/cursor-session.js";
import { AUTONOMY_LEVELS } from "../src/types.js";

const adapter = new CursorAdapter((name) => (name === "agent" ? "/fake/agent" : null), { HOME: "/nonexistent-codemux-home" });
const BASE = ["agent", "--print", "--output-format", "stream-json", "--trust"];
const RO = CURSOR_READ_ONLY_TOOLS.join(",");
const LOW = CURSOR_LOW_TOOLS.join(",");
/** Tools that change files, run commands, call servers, start subagents or leave plan mode. */
const WRITING = ["edit_tool_call", "delete_tool_call", "apply_agent_diff_tool_call"];
const EXECUTING = ["shell_tool_call", "write_shell_stdin_tool_call", "mcp_tool_call", "task_tool_call", "switch_mode_tool_call",
  "computer_use_tool_call", "create_agent_tool_call", "generate_image_tool_call"];

describe("cursor autonomy flags with web access", () => {
  test("read-only: plan mode, --force, and an allowlist with both web tools and no writing or executing tool", () => {
    expect(adapter.buildRunCommand({ agent: "cursor", prompt: "p", autonomy: "read-only" }))
      .toEqual([...BASE, "--mode", "plan", "--force", "--allowed-tools", RO]);
    expect(CURSOR_READ_ONLY_TOOLS).toContain("web_fetch_tool_call");
    expect(CURSOR_READ_ONLY_TOOLS).toContain("web_search_tool_call");
    // The model finds WebFetch and WebSearch through the native tool catalog.
    expect(CURSOR_READ_ONLY_TOOLS).toContain("get_mcp_tools_tool_call");
    for (const tool of [...WRITING, ...EXECUTING]) expect(CURSOR_READ_ONLY_TOOLS, tool).not.toContain(tool);
  });

  test("low: --force and the read-only allowlist plus the two file-changing tools; still no shell, MCP or subagent tool", () => {
    expect(adapter.buildRunCommand({ agent: "cursor", prompt: "p", autonomy: "low" }))
      .toEqual([...BASE, "--force", "--allowed-tools", LOW]);
    expect(CURSOR_LOW_TOOLS).toEqual([...CURSOR_READ_ONLY_TOOLS, "edit_tool_call", "delete_tool_call"]);
    for (const tool of EXECUTING) expect(CURSOR_LOW_TOOLS, tool).not.toContain(tool);
  });

  test("medium and high are Cursor's own flags, with no allowlist", () => {
    expect(adapter.buildRunCommand({ agent: "cursor", prompt: "p", autonomy: "medium" })).toEqual([...BASE, "--auto-review"]);
    expect(adapter.buildRunCommand({ agent: "cursor", prompt: "p", autonomy: "high" })).toEqual([...BASE, "--force"]);
  });

  test("--force never appears at read-only or low without the allowlist", () => {
    for (const level of ["read-only", "low"] as const) {
      for (const facts of [{}, { toolsNone: true }, { noWeb: true }, { experiment: true }]) {
        const args = cursorAutonomyArgs(level, facts);
        expect(args.includes("--force"), `${level} ${JSON.stringify(facts)}`).toBe(args.includes("--allowed-tools"));
      }
    }
  });

  test("--tools none keeps its own allowlist alone: cursor-agent adds the values of two --allowed-tools", () => {
    for (const autonomy of ["read-only", "low"] as const) {
      const argv = adapter.buildRunCommand({ agent: "cursor", prompt: "p", autonomy, tools: "none" });
      expect(argv.filter((token) => token === "--allowed-tools")).toHaveLength(1);
      expect(argv[argv.indexOf("--allowed-tools") + 1]).toBe("reflect_tool_call");
      expect(argv).not.toContain("--force");
    }
  });

  test("--no-web removes the web tools and adds no --force: nothing is left to approve", () => {
    expect(adapter.buildRunCommand({ agent: "cursor", prompt: "p", autonomy: "read-only", web: false }))
      .toEqual([...BASE, "--exclude-tools", "web_search_tool_call,web_fetch_tool_call", "--mode", "plan"]);
    expect(adapter.buildRunCommand({ agent: "cursor", prompt: "p", autonomy: "low", web: false }))
      .toEqual([...BASE, "--exclude-tools", "web_search_tool_call,web_fetch_tool_call"]);
  });

  test("an experiment run keeps Cursor's own approvals", () => {
    expect(cursorAutonomyFacts({ experimentProjectSettings: true })).toEqual({ toolsNone: false, noWeb: false, mcpServer: false, experiment: true });
    expect(cursorAutonomyFacts({ experimentMcp: "/spec.json" }).experiment).toBe(true);
    expect(cursorAutonomyArgs("low", { experiment: true })).toEqual([]);
    expect(cursorAutonomyArgs("read-only", { experiment: true })).toEqual(["--mode", "plan"]);
  });

  test("a launch with a codemux MCP server never carries an allowlist without the MCP entry", () => {
    // The CLI refuses Playwright MCP below high on Cursor (tests/cursor-mcp.test.ts,
    // tests/cli-run-refusals.test.ts); the commands below are what a direct caller would build.
    const id = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
    for (const autonomy of AUTONOMY_LEVELS) {
      // An experiment run's private home holds the experiment server: Cursor's own flags, no allowlist.
      const experiment = cursorRunArgs({ agent: "cursor", prompt: "p", autonomy, experimentMcp: "/spec.json" }, undefined,
        cursorAutonomyArgs(autonomy, cursorAutonomyFacts({ experimentMcp: "/spec.json" })), true);
      const launches = [
        adapter.buildRunCommand({ agent: "cursor", prompt: "p", autonomy, enablePlaywrightMcp: true }),
        buildCursorSessionCommand({ autonomy, sessionId: id, startSession: true, playwrightMcp: true }),
        experiment,
      ];
      for (const argv of launches) {
        expect(argv, autonomy).toContain("--approve-mcps");
        const at = argv.indexOf("--allowed-tools");
        if (at >= 0) expect(argv[at + 1]!.split(","), autonomy).toContain(CURSOR_MCP_TOOL);
      }
      expect(experiment, autonomy).not.toContain("--allowed-tools");
    }
    // Without a server the MCP entry stays out.
    expect(cursorAutonomyArgs("read-only", { mcpServer: true }).at(-1)).toBe(`${RO},${CURSOR_MCP_TOOL}`);
    expect(cursorAutonomyArgs("low", { mcpServer: true }).at(-1)).toBe(`${LOW},${CURSOR_MCP_TOOL}`);
    expect(cursorAutonomyArgs("low").at(-1)).toBe(LOW);
  });

  test("a session turn carries the run's flags at every level", () => {
    for (const level of AUTONOMY_LEVELS) {
      expect(cursorSessionAutonomyFlags(level)).toEqual(adapter.mapAutonomy(level));
      expect(cursorSessionAutonomyFlags(level)).toEqual(cursorAutonomyArgs(level));
    }
    const id = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
    expect(buildCursorSessionCommand({ autonomy: "read-only", sessionId: id, startSession: true }).slice(-5))
      .toEqual(["--mode", "plan", "--force", "--allowed-tools", RO]);
    const none = buildCursorSessionCommand({ autonomy: "read-only", sessionId: id, startSession: true, tools: "none" });
    expect(none.filter((token) => token === "--allowed-tools")).toHaveLength(1);
    expect(none).not.toContain("--force");
  });

  test("the TUI keeps Cursor's own flags: the operator answers the web approval there", () => {
    for (const level of AUTONOMY_LEVELS) {
      expect(adapter.buildTuiCommand(undefined, level)).toEqual(["agent", ...cursorNativeAutonomyArgs(level)]);
    }
    expect(cursorNativeAutonomyArgs("read-only")).toEqual(["--mode", "plan"]);
    expect(cursorNativeAutonomyArgs("low")).toEqual([]);
  });
});
