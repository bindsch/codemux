import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { QwenAdapter } from "../src/adapters/qwen.js";
import type { SandboxOptions } from "../src/sandbox.js";
import { prepareStrictTuiLaunch, strictTuiHomeApplies, STRICT_TUI_HOME_AGENTS } from "../src/strict-tui-launch.js";

// Fixture trees only: no harness and no model is started.
mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/strict-tui-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("the strict TUI home applies to strict and untrusted launches of Gemini, Qwen, and Kimi only", () => {
  expect([...STRICT_TUI_HOME_AGENTS].sort()).toEqual(["gemini", "kimi", "qwen"]);
  for (const agent of STRICT_TUI_HOME_AGENTS) {
    expect(strictTuiHomeApplies(agent, { strict: true })).toBe(true);
    expect(strictTuiHomeApplies(agent, { trust: "untrusted" })).toBe(true);
    expect(strictTuiHomeApplies(agent, {})).toBe(false);
    expect(strictTuiHomeApplies(agent, undefined)).toBe(false);
  }
  for (const agent of ["claude", "codex", "opencode", "cursor"]) expect(strictTuiHomeApplies(agent, { strict: true })).toBe(false);
});

test("a strict Qwen TUI runs from the private home its strict run uses, granted by path and removed at exit", () => {
  const home = join(root, "operator", ".qwen");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "settings.json"), '{"ui":{"theme":"dark"}}');
  const qwen = new QwenAdapter(() => "/opt/bin/qwen", { HOME: dirname(home), QWEN_HOME: home, PATH: "/usr/bin:/bin", OPENAI_API_KEY: "fixture-key" });
  const sandbox: SandboxOptions = { strict: true };
  const launch = prepareStrictTuiLaunch(qwen, sandbox, { cwd: root, autonomy: "read-only" });
  const strictHome = launch.env.QWEN_HOME!;
  expect(dirname(strictHome)).toBe(join(home, ".codemux-hermetic"));
  expect(sandbox.harnessStateDirs).toEqual([strictHome]);
  expect(launch.env.QWEN_RUNTIME_DIR).toBe(strictHome);
  expect(readFileSync(join(strictHome, "settings.json"), "utf8")).toBe('{"ui":{"theme":"dark"}}');
  // The command is the interactive one: no headless prompt rides it.
  expect(launch.command).toEqual(qwen.buildTuiCommand(undefined, "read-only", undefined, true));
  launch.cleanup();
  expect(existsSync(strictHome)).toBe(false);
});

test("a print-only strict Qwen TUI names a home and writes nothing", () => {
  const home = join(root, "preview", ".qwen");
  mkdirSync(home, { recursive: true });
  const qwen = new QwenAdapter(() => "/opt/bin/qwen", { HOME: dirname(home), QWEN_HOME: home, PATH: "/usr/bin:/bin", OPENAI_API_KEY: "fixture-key" });
  const sandbox: SandboxOptions = { strict: true };
  const launch = prepareStrictTuiLaunch(qwen, sandbox, { cwd: root, autonomy: "read-only", printOnly: true });
  expect(launch.env.QWEN_HOME).toContain(".codemux-hermetic");
  expect(existsSync(join(home, ".codemux-hermetic"))).toBe(false);
  launch.cleanup();
});

test("the TUI command wires the strict home for the three harnesses and passes the sandbox options to the Playwright helpers", () => {
  const source = readFileSync(join(import.meta.dir, "..", "src", "tui-command.ts"), "utf8");
  expect(source).toContain("strictTuiHomeApplies(agentId, sandboxOptions)");
  expect(source).toContain("droidCommand ?? strictLaunch?.command ??");
  expect(source.match(/printOnly: Boolean\(options\.printSandbox\) \}, sandboxOptions\)/g)?.length).toBeGreaterThanOrEqual(3);
});
