import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { BaseAdapter } from "../src/adapters/base.js";
import { registerCheckCommand } from "../src/check-command.js";
import * as runtime from "../src/cli-runtime.js";
import { getDefaultConfig } from "../src/config.js";
import * as session from "../src/hermetic-session-canary.js";
import * as quota from "../src/launch-quota.js";

// Review of 2026-12-30: the check chose "no model" for `-m harness-default` and
// passed nothing on, so each session it started chose codemux's own default.
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/model-canary-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("every session of the check gets -m harness-default", async () => {
  const home = mkdtempSync(join(root, "session-")), state = join(home, "state.jsonl");
  const saved = { ...process.env }, previousExit = process.exitCode;
  Object.assign(process.env, { FAKE_CODEMUX_SCENARIO: "clean", FAKE_CODEMUX_HOME_ROOT: home, FAKE_CODEMUX_STATE: state });
  const mocks = [
    spyOn(quota, "checkLaunchQuota").mockReturnValue(undefined),
    spyOn(BaseAdapter.prototype, "isAvailable").mockReturnValue(true),
    spyOn(runtime, "isScodeAvailable").mockReturnValue(true),
    spyOn(runtime, "assertHarnessSupported").mockResolvedValue("synthetic"),
    spyOn(session.sessionCanary, "command").mockReturnValue([process.execPath, join(import.meta.dir, "fixtures/live/fake-codemux-session.ts")]),
    spyOn(session.sessionCanary, "credentialSource").mockReturnValue(join(home, "absent-credentials")),
    spyOn(console, "error").mockImplementation(() => {}),
    spyOn(process.stdout, "write").mockImplementation(() => true),
  ];
  try {
    const program = new Command();
    registerCheckCommand(program, getDefaultConfig(), () => {});
    await program.parseAsync(["check", "-a", "claude", "--hermetic", "--session", "-m", "harness-default"], { from: "user" });
    expect(process.exitCode).toBe(0);
    const runs = readFileSync(state, "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { argv: string[] }).argv);
    // Hermetic, control, resumed, and the two caller-home sessions.
    expect(runs).toHaveLength(5);
    for (const argv of runs) expect(argv[argv.indexOf("-m") + 1]).toBe("harness-default");
  } finally {
    for (const mock of mocks.reverse()) mock.mockRestore();
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
    process.exitCode = previousExit ?? 0;
  }
}, 60_000);
