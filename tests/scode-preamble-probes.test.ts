// Review round 1 of release 2.3.0: the live gate's bound on a row covered
// the harness version probes but not the scode probes a sandboxed launch
// makes before its --timeout starts. The allowance now adds
// SCODE_LAUNCH_PROBES scode bounds per launch (src/launch/scode-floor.ts).
// This test counts the probes of a real sandboxed `codemux run` against
// those numbers, so a new probe on the launch path fails here until the
// count, and with it the gate's allowance, is raised.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCODE_LAUNCH_HELP_PROBES, SCODE_LAUNCH_VERSION_PROBES } from "../src/launch/scode-floor.js";
import { createFakeBinaryEnv, runCli } from "./helpers/cli.js";

const PROVIDER = {
  CODEMUX_CLINE_PROVIDER_BASE_URL: "https://gateway.example/v1",
  CODEMUX_CLINE_PROVIDER_API_KEY: "fixture-key",
  CODEMUX_CLINE_PROVIDER_MODEL: "fixture-model",
};

const CLINE = [
  `if [ "$1" = "--version" ]; then printf '3.0.77\\n'; exit 0; fi`,
  "cat >/dev/null",
  `printf '{"type":"run_start","sessionId":"probes"}\\n'`,
  `printf '{"type":"run_result","finishReason":"completed","text":"ran"}\\n'`,
].join("\n");

let root: string;
beforeAll(() => { root = mkdtempSync(join(tmpdir(), "codemux-scode-probes-")); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A scode that appends each probe it is asked for to `log`, answers it,
 * and otherwise execs what it wraps. */
function countingScode(log: string, accountSink: string): string {
  return [
    "#!/bin/sh",
    `if [ "$1" = "--version" ]; then printf 'version\\n' >> ${JSON.stringify(log)}; printf 'scode 0.6.11\\n'; exit 0; fi`,
    `if [ "$1" = "--help" ]; then printf 'help\\n' >> ${JSON.stringify(log)}; printf 'Options: --keep-env NAME  SCODE_ACCOUNT_FILE\\n'; exit 0; fi`,
    `printf 'spawn\\n' >> ${JSON.stringify(log)}`,
    `: > ${JSON.stringify(accountSink)}`,
    'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done',
    '[ "$#" -gt 0 ] || exit 99',
    "shift",
    'exec "$@"',
  ].join("\n");
}

async function probesOf(args: readonly string[]): Promise<{ version: number; help: number; afterSpawn: number }> {
  const dir = mkdtempSync(join(root, "run-"));
  const log = join(dir, "probes");
  const cwd = join(dir, "work");
  mkdirSync(cwd);
  const fake = createFakeBinaryEnv({ cline: CLINE, scode: "exit 99" });
  try {
    const scode = join(fake.env.PATH!.split(":")[0]!, "scode");
    writeFileSync(scode, `${countingScode(log, join(dir, "account.jsonl"))}\n`);
    chmodSync(scode, 0o755);
    const result = await runCli(
      ["run", "-a", "cline", "--sandbox", "--auto", "read-only", "--cwd", cwd,
        ...args.map((argument) => argument.replace("<dir>", dir)), "-p", "say ok"],
      { ...fake.env, ...PROVIDER }
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout.trimEnd()).toBe("ran");
    const lines = existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n") : [];
    const spawn = lines.indexOf("spawn");
    expect(spawn).toBeGreaterThan(-1);
    const before = lines.slice(0, spawn);
    return {
      version: before.filter((line) => line === "version").length,
      help: before.filter((line) => line === "help").length,
      afterSpawn: lines.length - spawn - 1,
    };
  } finally { fake.cleanup(); }
}

describe("the scode probes of one sandboxed run, before the harness is spawned", () => {
  test("a run with a provider override stays within the counted probes", async () => {
    const probes = await probesOf([]);
    expect(probes.version).toBeGreaterThanOrEqual(1);
    expect(probes.version).toBeLessThanOrEqual(SCODE_LAUNCH_VERSION_PROBES);
    // On macOS every agent has a scode floor, so all three sites probe.
    if (process.platform === "darwin") expect(probes.version).toBe(SCODE_LAUNCH_VERSION_PROBES);
    expect(probes.help).toBeLessThanOrEqual(SCODE_LAUNCH_HELP_PROBES);
  }, 120_000);

  test("a run with scratch accounting adds its capability probe and still stays within them", async () => {
    const probes = await probesOf(["--sandbox-account", "<dir>/account.jsonl"]);
    expect(probes.version).toBeLessThanOrEqual(SCODE_LAUNCH_VERSION_PROBES);
    expect(probes.help).toBeGreaterThanOrEqual(1);
    expect(probes.help).toBeLessThanOrEqual(SCODE_LAUNCH_HELP_PROBES);
  }, 120_000);
});
