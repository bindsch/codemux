// Review of the 2.3.1 merge, findings 2 and 3: `doctor --timeout` and
// `session --shutdown-grace` had a Commander default ("10", "30"), so the
// value never read as absent and the default that is scaled at background
// priority was never used. Each case runs the real command registration in
// a process of its own, because a throttle that has seen background
// priority stays scaled for the life of its process.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { registerInfoCommands } from "../src/info-commands.js";
import { loadConfig } from "../src/config.js";
import { registerSessionOptions } from "../src/session/cli-options.js";
import { createFakeBinaryEnv } from "./helpers/cli.js";

const source = (path: string): string => JSON.stringify(join(import.meta.dir, "../src", path));
const FACTOR = 7;
const THROTTLED = `
  import { throttleHost } from ${source("throttle.ts")};
  throttleHost.readPriority = () => 4;
  throttleHost.report = () => {};
  import { Command } from "commander";
`;

/** Runs a script at background priority (simulated) and returns the JSON it prints last. */
async function throttled(script: string, args: string[]): Promise<unknown> {
  const home = mkdtempSync(join(tmpdir(), "codemux-throttled-defaults-"));
  const fake = createFakeBinaryEnv({ copilot: "echo 'GitHub Copilot CLI 1.0.85'", claude: "echo '2.1.317 (Claude Code)'" });
  try {
    const child = Bun.spawn([process.execPath, "-e", THROTTLED + script, "--", ...args], {
      cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
      env: { PATH: fake.env.PATH!, HOME: home, CODEMUX_THROTTLE_FACTOR: String(FACTOR), CODEMUX_TEST_NO_QUOTA_GATE: "1" },
    });
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const last = stdout.trim().split("\n").at(-1) ?? "";
    if (!last.startsWith("{")) throw new Error(`no result: ${stdout}${stderr}`);
    return JSON.parse(last);
  } finally {
    fake.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
}

const SESSION = `
  import { registerSessionOptions } from ${source("session/cli-options.ts")};
  import { resolveSessionRequest } from ${source("session/cli-request.ts")};
  import { loadConfig } from ${source("config.ts")};
  const command = new Command();
  registerSessionOptions(command, "claude");
  command.parse(process.argv.slice(1).filter((arg) => arg !== "--"), { from: "user" });
  const request = resolveSessionRequest(command.opts(), loadConfig());
  console.log(JSON.stringify({ graceMs: request.shutdownGraceMs }));
  process.exit(0);
`;

test("the session shutdown grace is scaled when --shutdown-grace is not given, and used as given otherwise", async () => {
  const base = ["--no-sandbox", "--auto", "high"];
  expect(await throttled(SESSION, base)).toEqual({ graceMs: 30_000 * FACTOR });
  // The default's own value, typed, is the caller's and is not scaled.
  expect(await throttled(SESSION, [...base, "--shutdown-grace", "30"])).toEqual({ graceMs: 30_000 });
}, 60_000);

// The version probe's bound is the delay of a timer the runner arms.
const DOCTOR = `
  import { registerInfoCommands } from ${source("info-commands.ts")};
  import { loadConfig } from ${source("config.ts")};
  const delays = new Set();
  const original = globalThis.setTimeout;
  globalThis.setTimeout = Object.assign((run, ms, ...rest) => { delays.add(ms); return original(run, ms, ...rest); }, original);
  const program = new Command();
  registerInfoCommands(program, loadConfig(), undefined, () => {});
  await program.parseAsync(["doctor", "--only", "copilot", ...process.argv.slice(1).filter((arg) => arg !== "--")], { from: "user" });
  console.log(JSON.stringify({ scaled: delays.has(${10_000 * FACTOR}), given: delays.has(9_000) }));
  process.exit(0);
`;

test("doctor's probe bound is scaled when --timeout is not given, and used as given otherwise", async () => {
  expect(await throttled(DOCTOR, [])).toEqual({ scaled: true, given: false });
  expect(await throttled(DOCTOR, ["--timeout", "9"])).toEqual({ scaled: false, given: true });
}, 60_000);

test("the two options carry no Commander default, and --help names the default", () => {
  const session = new Command("session");
  registerSessionOptions(session, "claude");
  const program = new Command();
  registerInfoCommands(program, loadConfig());
  const doctor = program.commands.find((command) => command.name() === "doctor")!;
  for (const [command, flag, text] of [
    [session, "--shutdown-grace", "(default: 30, scaled at background priority)"],
    [doctor, "--timeout", "(default: 10, scaled at background priority)"],
  ] as const) {
    const option = command.options.find((candidate) => candidate.long === flag)!;
    expect(option.defaultValue).toBeUndefined();
    expect(option.description).toContain(text);
  }
});
