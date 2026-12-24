import { expect, test } from "bun:test";
import { GooseAdapter } from "../src/adapters/goose.js";
import { SESSION_AGENTS } from "../src/session/cli-agents.js";
import { QWEN_DRIVER_PROFILE } from "../src/session/qwen-driver.js";
import type { RunRequest } from "../src/types.js";

// Fixtures only. Live on 2026-12-09, goose and qwen sessions asked to create
// a file created it without the policy and did not under
// --permission-policy deny.
const ID = "1b91a970-7a85-421e-b9d0-09b06665b637";

test("goose and qwen take the deny policy without --hermetic", () => {
  expect(SESSION_AGENTS.goose!.denyRules).toBe("native");
  expect(SESSION_AGENTS.qwen!.denyRules).toBe("native");
});

test("a goose deny turn runs in chat mode at every autonomy; other turns keep the autonomy's mode", () => {
  const adapter = new GooseAdapter({ HOME: "/nonexistent", PATH: "" });
  for (const autonomy of ["read-only", "low", "medium", "high"] as const) {
    const request: RunRequest = { agent: "goose", prompt: "p", autonomy, sandboxed: true };
    expect(adapter.getRunEnv(request, { gooseChatOnly: true }).GOOSE_MODE).toBe("chat");
  }
  const high: RunRequest = { agent: "goose", prompt: "p", autonomy: "high", sandboxed: true };
  expect(adapter.getRunEnv(high).GOOSE_MODE).toBe("auto");
  expect(adapter.getRunEnv(high, {}).GOOSE_MODE).toBe("auto");
});

test("a qwen deny turn excludes the built-in tools exactly as --tools none does", () => {
  const input = { text: "p", sessionId: ID, firstTurn: true, hermeticHome: null, autonomy: "high" as const };
  const none = QWEN_DRIVER_PROFILE.buildTurnCommand({ ...input, tools: "none" });
  const deny = QWEN_DRIVER_PROFILE.buildTurnCommand({ ...input, denyPolicy: true });
  const plain = QWEN_DRIVER_PROFILE.buildTurnCommand(input);
  // The same exclusion, plus the MCP server filter (tests/session-qwen-deny-final.test.ts).
  const filter = deny.indexOf("--allowed-mcp-server-names");
  expect([...deny.slice(0, filter), ...deny.slice(filter + 2)]).toEqual(none);
  expect(deny).toContain("--exclude-tools");
  expect(plain).not.toContain("--exclude-tools");
  // A resumed turn carries it again.
  expect(QWEN_DRIVER_PROFILE.buildTurnCommand({ ...input, firstTurn: false, denyPolicy: true })).toContain("--exclude-tools");
});
