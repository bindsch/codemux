/** Denied tool calls of a headless run (src/tool-denials.ts): read from the
 * harness's own stream, listed in `codemux.denied_tool_calls`, and named in
 * one stderr line. Pure logic: no process is started here (the launch test
 * is tests/tool-denials-launch.test.ts).
 *
 * The Cursor lines are the shapes of a live run through codemux on
 * 2026-12-24 (cursor-agent 2026.12.23, `--mode plan`): both web tools ended
 * in `{"rejected":{"reason":"User Rejected"}}`. The other harnesses' lines
 * are the real lines of tests/fixtures/events-out, which hold no denial, and
 * a tool result of each harness's own shape given a permission phrase. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { lineClassifier } from "../src/events-out-classify.js";
import { EVENTS_COVERAGE } from "../src/events-out-coverage.js";
import { denialReason, deniedToolCalls, deniedToolCallsLine, isWebToolName, withToolDenials } from "../src/tool-denials.js";
import { AGENT_IDS, type AgentId, type RunRequest, type RunResult } from "../src/types.js";

const fixture = (agent: AgentId): string => readFileSync(agent === "claude"
  ? join(import.meta.dir, "fixtures/claude-2.1.337-held-results.ndjson")
  : join(import.meta.dir, "fixtures/events-out", `${agent}.native`), "utf8");

const cursorCall = (tool: string, args: unknown, result: unknown, id: string): string[] => [
  JSON.stringify({ type: "tool_call", subtype: "started", call_id: id, tool_call: { [tool]: { args } } }),
  JSON.stringify({ type: "tool_call", subtype: "completed", call_id: id, tool_call: { [tool]: { args, result } } }),
];
const CURSOR_REJECTED = [
  ...cursorCall("getMcpToolsToolCall", { server: "cursor", pattern: "Web" }, { success: { content: "{}" } }, "c0"),
  ...cursorCall("webFetchToolCall", { url: "https://example.com" }, { rejected: { reason: "User Rejected" } }, "c1"),
  ...cursorCall("webSearchToolCall", { searchTerm: "top story" }, { rejected: { reason: "User Rejected" } }, "c2"),
  JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "FETCH: DENIED", session_id: "s" }),
].join("\n");

const result = (stdout: string, stderr = ""): RunResult => ({ success: true, exitCode: 0, stdout, stderr } as RunResult);
const request = (agent: AgentId, resultJson: boolean): RunRequest => ({ agent, prompt: "p", resultJson });

describe("denied tool calls, read from the stream", () => {
  test("cursor: a rejected web fetch and a rejected web search are two denials, and the catalog lookup is none", () => {
    expect(deniedToolCalls("cursor", CURSOR_REJECTED)).toEqual([
      { name: "webFetchToolCall", call_id: "c1", reason: "rejected: User Rejected", web: true },
      { name: "webSearchToolCall", call_id: "c2", reason: "rejected: User Rejected", web: true },
    ]);
  });

  test("cursor: the refused write of the real fixture is a denial that is not a web denial", () => {
    const denied = deniedToolCalls("cursor", fixture("cursor"));
    expect(denied.map((call) => [call.name, call.web])).toEqual([["editToolCall", false]]);
    expect(denied[0]!.reason).toContain("writePermissionDenied");
  });

  test("cursor: a tool that ran and failed is not a denial", () => {
    const failed = cursorCall("shellToolCall", { command: "cat /etc/shadow" }, { failure: { stderr: "cat: /etc/shadow: Permission denied", exitCode: 1 } }, "c3").join("\n");
    expect(deniedToolCalls("cursor", failed)).toEqual([]);
  });

  test("claude and zai: the result line's permission_denials are listed once each", () => {
    const line = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "x", session_id: "s",
      permission_denials: [{ tool_name: "WebFetch", tool_use_id: "toolu_1", tool_input: { url: "https://example.com" } },
        { tool_name: "Bash", tool_use_id: "toolu_2", tool_input: { command: "touch x" } }] });
    for (const agent of ["claude", "zai"] as const) {
      expect(deniedToolCalls(agent, `${line}\n${line}`).map((call) => [call.name, call.call_id, call.web]))
        .toEqual([["WebFetch", "toolu_1", true], ["Bash", "toolu_2", false]]);
    }
  });

  for (const agent of AGENT_IDS) {
    test(`${agent}: the real lines of a run without a denial list none`, () => {
      if (agent === "cursor") return; // its fixture holds the refused write, asserted above
      expect(deniedToolCalls(agent, fixture(agent))).toEqual([]);
    });

    test(`${agent}: a failed tool result that carries a permission phrase is a denial, and a tool's own error is not`, () => {
      if (EVENTS_COVERAGE[agent].contents !== "full") {
        // No tool events in this harness's stream: nothing can be listed.
        expect(deniedToolCalls(agent, fixture(agent))).toEqual([]);
        return;
      }
      const phrase = agent === "cursor" ? { rejected: { reason: "User Rejected" } }
        : agent === "claude" || agent === "zai" ? "Claude requested permissions to use WebFetch, but you haven't granted it yet."
        : "The tool call was rejected by the user";
      expect(denialReason(agent, phrase, true)).not.toBeNull();
      expect(denialReason(agent, agent === "cursor" ? { failure: { stderr: "Permission denied" } } : "cat: /etc/shadow: Permission denied", true)).toBeNull();
      if (agent !== "cursor") expect(denialReason(agent, phrase, false)).toBeNull();
      // The classifier reads this harness's real tool lines, so a denial on one of them has a name to
      // carry. agy's fixture run called no tool.
      const classify = lineClassifier(agent);
      const facts = fixture(agent).split("\n").filter((line) => line.trim().startsWith("{")).flatMap((line) => classify(line, JSON.parse(line) as Record<string, unknown>));
      if (agent !== "agy") expect(facts.some((fact) => fact.type === "tool_call" || fact.type === "tool_result"), `${agent} fixture has a tool event`).toBe(true);
    });
  }

  test("web tool names of the harnesses are recognized, and other tools are not", () => {
    for (const name of ["WebFetch", "WebSearch", "webFetchToolCall", "web_search_tool_call", "web_fetch", "FetchURL", "FetchUrl", "google_web_search", "webfetch", "websearch", "fetch_web_content", "SearchWeb"]) {
      expect(isWebToolName(name), name).toBe(true);
    }
    for (const name of ["Bash", "editToolCall", "read_file", "fetch_cloud_agent_data", "grep", null]) expect(isWebToolName(name), String(name)).toBe(false);
  });
});

describe("the envelope field and the stderr line", () => {
  const envelope = JSON.stringify({ result: "FETCH: DENIED", codemux: { agent: "cursor", truncated: false } });

  test("a --result-json run with a denial names it in codemux.denied_tool_calls and on stderr in one line", () => {
    const settled = withToolDenials(result(`${envelope}\n`, "earlier line\n"), request("cursor", true), CURSOR_REJECTED);
    const block = (JSON.parse(settled.stdout) as { codemux: { denied_tool_calls: { name: string; web: boolean }[]; agent: string } }).codemux;
    expect(block.denied_tool_calls.map((call) => call.name)).toEqual(["webFetchToolCall", "webSearchToolCall"]);
    expect(block.agent).toBe("cursor");
    const added = settled.stderr.split("\n").filter((line) => line.includes("denied"));
    expect(added).toEqual(["codemux: cursor denied 2 tool calls (webFetchToolCall, webSearchToolCall); web access was denied, so the answer does not come from a fetched page or a search result"]);
    expect(settled.stderr.startsWith("earlier line\n")).toBe(true);
  });

  test("a run without a denial is returned unchanged: no field, no line", () => {
    const before = result(`${envelope}\n`, "kept\n");
    expect(withToolDenials(before, request("cursor", true), cursorCall("readToolCall", {}, { success: {} }, "c9").join("\n"))).toBe(before);
  });

  test("a plain run gets the stderr line and keeps its stdout", () => {
    const settled = withToolDenials(result("the answer\n"), request("cursor", false), CURSOR_REJECTED);
    expect(settled.stdout).toBe("the answer\n");
    expect(settled.stderr).toContain("codemux: cursor denied 2 tool calls");
  });

  test("a denial of a tool that is not a web tool says nothing about web access", () => {
    expect(deniedToolCallsLine("cursor", [{ name: "editToolCall", call_id: "c", reason: "r", web: false }]))
      .toBe("codemux: cursor denied 1 tool call (editToolCall)");
  });

  test("an envelope that is not JSON keeps its bytes and still gets the line", () => {
    const settled = withToolDenials(result("not json\n"), request("cursor", true), CURSOR_REJECTED);
    expect(settled.stdout).toBe("not json\n");
    expect(settled.stderr).toContain("denied 2 tool calls");
  });
});
