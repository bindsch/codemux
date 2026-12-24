import { expect, test } from "bun:test";
import { SESSION_AGENTS } from "../src/session/cli-agents.js";
import { CURSOR_DRIVER_PROFILE } from "../src/session/cursor-driver.js";

// Fixtures only. Live on 2026-12-11 (Cursor 2026.12.10, macOS, --auto high):
// a session asked to create a file created it without the policy and did
// not under --permission-policy deny.
const ID = "1b91a970-7a85-421e-b9d0-09b06665b637";
const input = { text: "p", sessionId: ID, firstTurn: false, hermeticHome: null, autonomy: "high" as const, cwd: "/work" };
const allowlist = (argv: string[]): string[] => argv.slice(argv.indexOf("--allowed-tools"), argv.indexOf("--allowed-tools") + 2);

test("cursor takes the deny policy without --hermetic", () => {
  expect(SESSION_AGENTS.cursor!.denyRules).toBe("native");
});

test("a cursor deny turn removes the tools exactly as --tools none does, on first and resumed turns", () => {
  const none = CURSOR_DRIVER_PROFILE.buildTurnCommand({ ...input, tools: "none" });
  const deny = CURSOR_DRIVER_PROFILE.buildTurnCommand({ ...input, denyPolicy: true });
  const plain = CURSOR_DRIVER_PROFILE.buildTurnCommand(input);
  expect(deny).toEqual(none);
  expect(allowlist(deny)).toEqual(["--allowed-tools", "reflect_tool_call"]);
  expect(plain).not.toContain("--allowed-tools");
  const first = CURSOR_DRIVER_PROFILE.buildTurnCommand({ ...input, firstTurn: true, denyPolicy: true });
  expect(allowlist(first)).toEqual(["--allowed-tools", "reflect_tool_call"]);
  // The policy wins over a caller's wider tool selection.
  expect(CURSOR_DRIVER_PROFILE.buildTurnCommand({ ...input, tools: "default", denyPolicy: true })).toContain("--allowed-tools");
});

test("a cursor deny turn does not approve MCP servers", () => {
  const withServer = CURSOR_DRIVER_PROFILE.buildTurnCommand({ ...input, playwrightMcp: true } as never);
  const denied = CURSOR_DRIVER_PROFILE.buildTurnCommand({ ...input, playwrightMcp: true, denyPolicy: true } as never);
  expect(withServer).toContain("--approve-mcps");
  expect(denied).not.toContain("--approve-mcps");
});
