/** Qwen web tools below high (web lane, 2026-12-24). A headless Qwen run in
 * plan, default or auto mode declined `web_fetch` ("non-interactive mode
 * cannot prompt for confirmation"). The run now names the two web tools in
 * `--allowed-tools`, and nothing else. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QwenAdapter } from "../src/adapters/qwen.js";
import { QWEN_WEB_TOOLS, qwenWebAllowArgs } from "../src/qwen-tools.js";
import { buildQwenSessionCommand } from "../src/session/qwen-session.js";
import type { AutonomyLevel, RunRequest } from "../src/types.js";

const GRANT = ["--allowed-tools", "web_search,web_fetch"];
const after = (argv: string[], flag: string): string | undefined => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined;

test("the grant names the two web tools only, below high, and never with the web turned off", () => {
  expect(QWEN_WEB_TOOLS).toEqual(["web_search", "web_fetch"]);
  for (const autonomy of ["read-only", "low", "medium"]) expect(qwenWebAllowArgs({ autonomy })).toEqual(GRANT);
  expect(qwenWebAllowArgs({ autonomy: "high" })).toEqual([]);
  expect(qwenWebAllowArgs({})).toEqual([]);
  expect(qwenWebAllowArgs({ autonomy: "read-only", web: false })).toEqual([]);
  expect(qwenWebAllowArgs({ autonomy: "read-only", tools: "none" })).toEqual([]);
  expect(qwenWebAllowArgs({ autonomy: "low", asksCaller: true })).toEqual([]);
});

test("a run carries the grant at read-only, low and medium, with the level's own approval mode", () => {
  const home = mkdtempSync(join(tmpdir(), "qwen-web-"));
  const adapter = new QwenAdapter((name) => (name === "qwen" ? "/fake/qwen" : null), { HOME: home, QWEN_HOME: home } as NodeJS.ProcessEnv);
  const modes: Record<AutonomyLevel, string> = { "read-only": "plan", low: "default", medium: "auto", high: "yolo" };
  for (const autonomy of ["read-only", "low", "medium", "high"] as const) {
    const request: RunRequest = { agent: "qwen", prompt: "p", autonomy };
    const argv = adapter.buildRunCommand(request, adapter.prepareRun?.(request) as never);
    expect(after(argv, "--allowed-tools"), autonomy).toBe(autonomy === "high" ? undefined : "web_search,web_fetch");
    expect(after(argv, "--approval-mode"), autonomy).toBe(modes[autonomy]);
  }
  const noWeb: RunRequest = { agent: "qwen", prompt: "p", autonomy: "read-only", web: false };
  const argv = adapter.buildRunCommand(noWeb, adapter.prepareRun?.(noWeb) as never);
  expect(argv).not.toContain("--allowed-tools");
  expect(after(argv, "--exclude-tools")).toBe("web_search,web_fetch");
  rmSync(home, { recursive: true, force: true });
});

test("a session turn carries it at read-only and medium; a turn at low asks its caller; a deny turn never", () => {
  const turn = (autonomy: AutonomyLevel, extra: object = {}) => buildQwenSessionCommand({ sessionId: "00000000-0000-4000-8000-000000000000", firstTurn: true, autonomy, ...extra });
  expect(after(turn("read-only"), "--allowed-tools")).toBe("web_search,web_fetch");
  expect(after(turn("medium"), "--allowed-tools")).toBe("web_search,web_fetch");
  expect(turn("low")).not.toContain("--allowed-tools");
  expect(turn("high")).not.toContain("--allowed-tools");
  expect(turn("read-only", { denyPolicy: true })).not.toContain("--allowed-tools");
  expect(turn("read-only", { tools: "none" })).not.toContain("--allowed-tools");
});
