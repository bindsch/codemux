import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { BaseAdapter } from "../src/adapters/base.js";
import { registerCheckCommand } from "../src/check-command.js";
import * as runtime from "../src/cli-runtime.js";
import { getDefaultConfig } from "../src/config.js";
import * as session from "../src/hermetic-session-canary.js";
import * as gate from "../src/quota-gate.js";

// Live on 2026-12-28 with a Claude account at 6%: `check --hermetic --session
// --no-quota-gate` failed, because the sessions it starts run the quota gate
// themselves. Their HOME can be a scratch one, so they do not even see the
// operator's `quota` configuration (review of 2026-12-28).
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/quota-canary-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const disabled = { ...getDefaultConfig(), quota: false as const };
test.each([
  [["--no-quota-gate"], getDefaultConfig()], [["--quota-ceiling", "3"], getDefaultConfig()], [[], getDefaultConfig()], [["--quota-ceiling", "30"], disabled],
])("the check passes the quota gate once, and none of its sessions does again: %j", async (flags, config) => {
  const home = mkdtempSync(join(root, "session-")), state = join(home, "state.jsonl");
  const saved = { ...process.env }, previousExit = process.exitCode;
  Object.assign(process.env, { FAKE_CODEMUX_SCENARIO: "clean", FAKE_CODEMUX_HOME_ROOT: home, FAKE_CODEMUX_STATE: state });
  const mocks = [
    spyOn(BaseAdapter.prototype, "isAvailable").mockReturnValue(true),
    spyOn(runtime, "isScodeAvailable").mockReturnValue(true),
    spyOn(runtime, "assertHarnessSupported").mockResolvedValue("synthetic"),
    spyOn(gate, "assertQuotaHeadroomForLaunch").mockResolvedValue(undefined as never),
    spyOn(session.sessionCanary, "command").mockReturnValue([process.execPath, join(import.meta.dir, "fixtures/live/fake-codemux-session.ts")]),
    spyOn(session.sessionCanary, "credentialSource").mockReturnValue(join(home, "absent-credentials")),
    spyOn(console, "error").mockImplementation(() => {}),
    spyOn(process.stdout, "write").mockImplementation(() => true),
  ];
  try {
    const program = new Command();
    registerCheckCommand(program, config, () => {});
    await program.parseAsync(["check", "-a", "claude", "--hermetic", "--session", ...flags], { from: "user" });
    expect(process.exitCode).toBe(0);
    const runs = readFileSync(state, "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { argv: string[] }).argv);
    // Hermetic, control, resumed, and the two caller-home sessions.
    expect(runs).toHaveLength(5);
    for (const argv of runs) {
      expect(argv.filter((arg) => /^--(?:no-quota-gate|quota-ceiling)$/.test(arg))).toEqual(["--no-quota-gate"]);
    }
  } finally {
    for (const mock of mocks.reverse()) mock.mockRestore();
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
    process.exitCode = previousExit ?? 0;
  }
}, 60_000);
