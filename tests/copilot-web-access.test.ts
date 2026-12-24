/** Copilot's web fetch below high (src/session/copilot-rpc-control.ts).
 *
 * A web fetch asks for a URL permission. A run has no permission channel, so
 * at read-only and low the call ended in "Permission denied and could not
 * request permission from user" (live against a stand-in provider on
 * 2026-12-24). A launch without a channel now grants URLs at every level. */
import { describe, expect, test } from "bun:test";
import { CopilotAdapter } from "../src/adapters/copilot.js";
import { CopilotRpcControl } from "../src/session/copilot-rpc-control.js";
import { deniedToolCalls } from "../src/tool-denials.js";
import { AUTONOMY_LEVELS, type AutonomyLevel } from "../src/types.js";

const ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

/** The parameters of the permission configuration one launch sends. */
function configured(autonomy: AutonomyLevel, options: { deny?: boolean; channel?: boolean } = {}): Record<string, any> {
  const frames: string[] = [];
  const control = new CopilotRpcControl({
    sessionId: ID, denyPermissions: options.deny === true, onEvent() {}, onFailure() {},
    write(bytes) { frames.push(new TextDecoder().decode(bytes)); },
    ...(options.channel ? { onPermission: () => "deny" as const } : {}),
  });
  control.configureAutonomy(autonomy).catch(() => {});
  const frame = frames.find((text) => text.includes("session.permissions.configure"))!;
  return JSON.parse(frame.slice(frame.indexOf("{"))).params;
}

describe("copilot URL permission", () => {
  test("a run grants URLs at every level and keeps the tool and path grants of the level", () => {
    for (const level of AUTONOMY_LEVELS) {
      const params = configured(level);
      expect(params.urls, level).toEqual({ unrestricted: true, initialAllowed: [] });
      expect(params.approveAllToolPermissionRequests, level).toBe(level === "medium" || level === "high");
      expect(params.approveAllReadPermissionRequests, level).toBe(level === "low" || level === "high");
      expect(params.paths.unrestricted, level).toBe(level === "high");
    }
  });

  test("a session with a permission channel still asks its caller below high", () => {
    for (const level of AUTONOMY_LEVELS) expect(configured(level, { channel: true }).urls.unrestricted, level).toBe(level === "high");
  });

  test("a deny policy grants no URL at any level", () => {
    for (const level of AUTONOMY_LEVELS) expect(configured(level, { deny: true }).urls.unrestricted, level).toBe(false);
  });

  // A plain `copilot -p` run (no --result-json) was denied the same way (host probe, 2026-12-24).
  test("a plain run passes --allow-all-urls below high, and not with the web or the tools turned off", () => {
    const adapter = new CopilotAdapter({ HOME: "/nonexistent-home", PATH: "" });
    const argv = (request: object) => adapter.buildRunCommand({ agent: "copilot", prompt: "p", ...request } as never);
    for (const level of ["read-only", "low", "medium"] as const) expect(argv({ autonomy: level }), level).toContain("--allow-all-urls");
    expect(argv({ autonomy: "read-only" })).toContain("--plan");
    expect(argv({ autonomy: "low" })).not.toContain("--allow-all-tools");
    // --allow-all holds the URL grant already.
    expect(argv({ autonomy: "high" })).not.toContain("--allow-all-urls");
    expect(argv({ autonomy: "read-only", web: false })).not.toContain("--allow-all-urls");
    expect(argv({ autonomy: "read-only", tools: "none" })).not.toContain("--allow-all-urls");
    expect(adapter.buildTuiCommand(undefined, "read-only")).not.toContain("--allow-all-urls");
  });
});

describe("copilot denial shapes", () => {
  const call = (id: string, name: string): string => JSON.stringify({ type: "tool.execution_start", data: { toolCallId: id, toolName: name, arguments: {} } });
  const failed = (id: string, message: string): string =>
    JSON.stringify({ type: "tool.execution_complete", data: { toolCallId: id, success: false, error: { message, code: "denied" } } });

  test("a call nobody could approve and a change blocked by plan mode are denials", () => {
    const stream = [
      call("a", "web_fetch"), failed("a", "Permission denied and could not request permission from user"),
      call("b", "create"), failed("b", "`create` was blocked. Plan mode does not permit changes outside the session folder."),
      call("c", "view"), failed("c", "Path does not exist"),
    ].join("\n");
    const denied = deniedToolCalls("copilot", stream);
    expect(denied.map((entry) => [entry.name, entry.web])).toEqual([["web_fetch", true], ["create", false]]);
  });
});
