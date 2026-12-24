import { expect, test } from "bun:test";
import { getDefaultConfig } from "../src/config.js";
import { resolveSessionRequest } from "../src/session/cli-request.js";
import { refusingCall } from "./helpers/session-cli-hermetic.js";

test("aider sessions refuse project settings and the browser server when the request cannot carry them", () => {
  for (const [options, message] of [
    [{ experimentProjectSettings: true }, "--experiment-project-settings requires --hermetic"],
    [{ enablePlaywrightMcp: true, auto: "medium" }, "--enable-playwright-mcp requires --auto low for sessions"],
    [{ enablePlaywrightMcp: true, hermetic: true }, "--enable-playwright-mcp cannot be combined with --hermetic"],
    [{ enablePlaywrightMcp: true, sandbox: false }, "--enable-playwright-mcp requires --sandbox"],
  ] as const) {
    const result = refusingCall(() => resolveSessionRequest(
      { agent: "aider", sandbox: true, auto: "low", ...options }, getDefaultConfig()
    ));
    expect(result.code, result.message).toBe(64);
    expect(result.message).toContain(message);
  }
});

test("aider session option values retain usage validation", () => {
  for (const [options, message] of [
    [{ permissionPolicy: "allow" }, "--permission-policy accepts 'default' or 'deny'"],
    [{ turnTimeout: "0" }, "--turn-timeout"],
    [{ printSandbox: true, sandbox: false }, "--print-sandbox requires --sandbox"],
  ] as const) {
    const result = refusingCall(() => resolveSessionRequest(
      { agent: "aider", sandbox: true, auto: "low", ...options }, getDefaultConfig()
    ));
    expect(result.code, result.message).toBe(64);
    expect(result.message).toContain(message);
  }
});
