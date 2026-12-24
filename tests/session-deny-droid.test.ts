import { expect, test } from "bun:test";
import { SESSION_AGENTS } from "../src/session/cli-agents.js";
import { DROID_DRIVER_PROFILE } from "../src/session/droid-driver.js";

// Fixtures only. Live on 2026-12-10 (Droid 0.221.0, Linux, --auto high): a
// session asked to create a file created it without the policy and did not
// under --permission-policy deny.
const ID = "1b91a970-7a85-421e-b9d0-09b06665b637";
const input = { text: "p", sessionId: ID, firstTurn: false, hermeticHome: null, autonomy: "high" as const, cwd: "/work" };

test("droid takes the deny policy without --hermetic", () => {
  expect(SESSION_AGENTS.droid!.denyRules).toBe("native");
});

test("a droid deny turn removes the tools exactly as --tools none does, on first and resumed turns", () => {
  const none = DROID_DRIVER_PROFILE.buildTurnCommand({ ...input, tools: "none" });
  const deny = DROID_DRIVER_PROFILE.buildTurnCommand({ ...input, denyPolicy: true });
  const plain = DROID_DRIVER_PROFILE.buildTurnCommand(input);
  expect(deny).toEqual(none);
  expect(deny.slice(deny.indexOf("--only-tools"), deny.indexOf("--only-tools") + 2)).toEqual(["--only-tools", "ToolSearch"]);
  expect(plain).not.toContain("--only-tools");
  const first = DROID_DRIVER_PROFILE.buildTurnCommand({ ...input, sessionId: null, firstTurn: true, denyPolicy: true });
  expect(first).toContain("--only-tools");
  // The policy wins over a caller's wider tool selection.
  expect(DROID_DRIVER_PROFILE.buildTurnCommand({ ...input, tools: "default", denyPolicy: true })).toContain("--only-tools");
});
