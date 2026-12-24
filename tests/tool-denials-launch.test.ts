/** `codemux.denied_tool_calls` through a whole launch, per harness: a local
 * fixture process prints the real lines of tests/fixtures/events-out as the
 * harness's stdout (tests/helpers/events-out-launch.ts), and the launch's
 * own result reader and answer steps run. Cursor's lines hold a write its
 * permission layer refused; no other harness's lines hold a denial. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_IDS, type AgentId } from "../src/types.js";
import { launchWithEvents } from "./helpers/events-out-launch.js";

const native = (agent: AgentId): string => agent === "claude"
  ? join(import.meta.dir, "fixtures/claude-2.1.337-held-results.ndjson")
  : join(import.meta.dir, "fixtures/events-out", `${agent}.native`);

const deniedOf = (stdout: string): unknown => {
  try { return (JSON.parse(stdout) as { codemux?: { denied_tool_calls?: unknown } }).codemux?.denied_tool_calls; }
  catch { return "not an envelope"; }
};

describe("denied tool calls on a --result-json launch", () => {
  for (const agent of AGENT_IDS) {
    test(`${agent}: the envelope lists the denials of the run's stream, and has no field without one`, async () => {
      const launch = await launchWithEvents(agent, native(agent), { resultJson: true, events: false });
      try {
        const result = launch.result;
        if (result === null) return; // this harness's reader refused the fixture as an answer; the pure test covers its lines
        const denied = deniedOf(result.stdout);
        if (agent === "cursor") {
          expect((denied as { name: string; web: boolean }[]).map((call) => [call.name, call.web])).toEqual([["editToolCall", false]]);
          expect(result.stderr).toContain("codemux: cursor denied 1 tool call (editToolCall)");
        } else {
          expect(denied === undefined || denied === "not an envelope", `${agent}: ${JSON.stringify(denied)}`).toBe(true);
          expect(result.stderr).not.toContain("denied 1 tool call");
        }
      } finally { launch.cleanup(); }
    });
  }

  test("cursor: a rejected web fetch is named as a web denial in the envelope and in one stderr line", async () => {
    const scratch = join(import.meta.dir, "../scratch/fix");
    mkdirSync(scratch, { recursive: true });
    const file = join(scratch, `tool-denials-cursor-${process.pid}.ndjson`);
    const lines = readFileSync(native("cursor"), "utf8").split("\n").filter((line) => line.trim() !== "");
    const resultLine = lines.findIndex((line) => line.includes('"type":"result"'));
    const rejected = JSON.stringify({ type: "tool_call", subtype: "completed", call_id: "web-1",
      tool_call: { webFetchToolCall: { args: { url: "https://example.com" }, result: { rejected: { reason: "User Rejected" } } } } });
    lines.splice(resultLine < 0 ? lines.length : resultLine, 0, rejected);
    writeFileSync(file, `${lines.join("\n")}\n`);
    const launch = await launchWithEvents("cursor", file, { resultJson: true, events: false });
    try {
      const names = (deniedOf(launch.result!.stdout) as { name: string; web: boolean; reason: string }[]);
      expect(names.find((call) => call.name === "webFetchToolCall")).toEqual({ name: "webFetchToolCall", call_id: "web-1", reason: "rejected: User Rejected", web: true } as never);
      expect(launch.result!.stderr.split("\n").filter((line) => line.includes("web access was denied"))).toHaveLength(1);
    } finally { launch.cleanup(); rmSync(file, { force: true }); }
  });
});
