/** Review 22, edges 4: `codemux run` validated the request before
 * `launchRunRequest` opened the provider meter. Project settings that run
 * commands are accepted only while the meter holds the provider key
 * (src/project-command-keys.ts), so the command refused a
 * provider-override launch that the programmatic path accepts.
 *
 * The command now validates with the launch's own meter decision in
 * force (src/launch/validate.ts). These tests drive the real CLI against
 * a fake harness and a pass-through scode. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { validateBeforeLaunch } from "../src/launch/validate.js";
import { openLaunchMeter } from "../src/provider-meter/launch.js";
import { meterHoldsKey } from "../src/provider-meter/route.js";
import type { RunRequest } from "../src/types.js";
import { createFakeBinaryEnv, runCli } from "./helpers/cli.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review22-project-cli-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const KEY = "operator-key-0123456789";
const REFUSAL = /--experiment-project-settings refuses .*run commands the repository chooses/;

/** A project whose settings file sets a hook: a command the repository chooses. */
function project(): string {
  const cwd = mkdtempSync(join(root, "project-"));
  mkdirSync(join(cwd, ".claude"));
  writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "true" }] }] } }));
  return cwd;
}

const OVERRIDE = { CODEMUX_CLAUDE_PROVIDER_BASE_URL: "http://127.0.0.1:9/v1", CODEMUX_CLAUDE_PROVIDER_API_KEY: KEY, CODEMUX_CLAUDE_PROVIDER_MODEL: "synthetic-model" };
const PASSTHROUGH_SCODE = ['while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done', '[ "$#" -gt 0 ] && shift', 'exec "$@"'].join("\n");
/** Prints what the harness was given as its endpoint and key, then one result line. */
const FAKE_CLAUDE = [
  'if [ "$1" = "--version" ]; then printf \'2.9.0 (Claude Code)\\n\'; exit 0; fi',
  "cat >/dev/null",
  "printf 'ENDPOINT=%s\\n' \"${ANTHROPIC_BASE_URL-unset}\" >&2",
  "printf 'KEY=%s\\n' \"${ANTHROPIC_API_KEY-unset}\" >&2",
  "printf 'TOKEN=%s\\n' \"${ANTHROPIC_AUTH_TOKEN-unset}\" >&2",
  // The first 16 characters only: codemux removes the whole stand-in from its stderr (src/run-secrets.ts).
  "printf 'KEY_START=%.16s\\n' \"${ANTHROPIC_API_KEY-unset}\" >&2",
  "printf 'TOKEN_START=%.16s\\n' \"${ANTHROPIC_AUTH_TOKEN-unset}\" >&2",
  "printf '%s\\n' '{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"result\":\"ran\",\"usage\":{}}'",
].join("\n");

describe("codemux run --experiment-project-settings on a provider override", () => {
  test("a project with command settings launches, and the harness holds a stand-in, not the key", async () => {
    const cwd = project();
    const fake = createFakeBinaryEnv({ claude: FAKE_CLAUDE, scode: PASSTHROUGH_SCODE });
    try {
      const result = await runCli(["run", "-a", "claude", "--sandbox", "--auto", "low", "--hermetic", "--experiment-project-settings",
        "--no-quota-gate", "--cwd", cwd, "-p", "synthetic"], { ...fake.env, ...OVERRIDE });
      expect([result.exitCode, result.stderr]).toEqual([0, expect.not.stringMatching(REFUSAL)]);
      // The endpoint is the meter's loopback listener, never the override's own URL.
      expect(result.stderr).toMatch(/ENDPOINT=http:\/\/127\.0\.0\.1:[1-9][0-9]*\//);
      expect(result.stderr).not.toContain("ENDPOINT=http://127.0.0.1:9/");
      // The harness got the meter's stand-in wherever it got a credential, and the key nowhere.
      // The stand-in is itself a registered secret: its start shows what the harness held, and the whole value is removed.
      expect(result.stderr).toMatch(/(?:KEY|TOKEN)_START=codemux-held-key\n/);
      expect(result.stderr).toMatch(/(?:KEY|TOKEN)=\[codemux: provider key removed\]\n/);
      expect(result.stderr).not.toMatch(/codemux-held-key-[0-9a-f]{32}/);
      expect(`${result.stdout}${result.stderr}`).not.toContain(KEY);
    } finally { fake.cleanup(); }
  }, 60_000);

  test("the same project without a provider override is still refused, with exit 64, before the harness starts", async () => {
    const cwd = project();
    const fake = createFakeBinaryEnv({ claude: FAKE_CLAUDE, scode: PASSTHROUGH_SCODE });
    try {
      const result = await runCli(["run", "-a", "claude", "--sandbox", "--auto", "low", "--hermetic", "--experiment-project-settings",
        "--no-quota-gate", "--cwd", cwd, "-p", "synthetic"], { ...fake.env, ANTHROPIC_API_KEY: KEY });
      expect(result.exitCode).toBe(64);
      expect(result.stderr).toMatch(REFUSAL);
      expect(result.stderr).not.toContain("ENDPOINT=");
    } finally { fake.cleanup(); }
  }, 60_000);
});

describe("validateBeforeLaunch decides as the launch does", () => {
  const request = (cwd: string, extra: Partial<RunRequest> = {}): RunRequest =>
    ({ agent: "claude", prompt: "synthetic", autonomy: "low", hermetic: true, sandboxed: true, cwd, experimentProjectSettings: true, ...extra });
  const env = (): Record<string, string> => ({ PATH: "", HOME: "/nonexistent-home", ...OVERRIDE });
  const SHAPE = { sandbox: true, requestedAutonomy: "low" } as const;

  test("it accepts what openLaunchMeter then holds, and leaves no route open", async () => {
    const cwd = project();
    const adapter = getAdapter("claude", env());
    await validateBeforeLaunch(adapter, request(cwd), SHAPE);
    expect(meterHoldsKey(adapter.meterRouteKey(), "claude")).toBe(false);
    // The launch's own meter still opens afterwards: the route was closed.
    const meter = openLaunchMeter(adapter, request(cwd), SHAPE);
    expect(meterHoldsKey(adapter.meterRouteKey(), "claude")).toBe(true);
    await meter?.close();
  });

  test("it refuses what the launch refuses: a sandbox that cannot reach the meter", async () => {
    const cwd = project();
    const adapter = getAdapter("claude", env());
    const offline = request(cwd, { sandboxNoNet: true });
    await expect(validateBeforeLaunch(adapter, offline, SHAPE)).rejects.toThrow(REFUSAL);
    expect(() => openLaunchMeter(adapter, offline, SHAPE)).toThrow(REFUSAL);
    expect(meterHoldsKey(adapter.meterRouteKey(), "claude")).toBe(false);
  });

  test("a refusal of the adapter's own validation closes the route too", async () => {
    const adapter = getAdapter("claude", env());
    await expect(validateBeforeLaunch(adapter, request(project(), { prompt: "" }), SHAPE)).rejects.toThrow();
    expect(meterHoldsKey(adapter.meterRouteKey(), "claude")).toBe(false);
  });
});
