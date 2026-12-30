// No launch waits for a usage reading (docs/REQUIREMENTS.md, rules 3 and 5).
// On 2026-12-29 a run spent 260 s on a usage query that could only warn.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkLaunchQuota } from "../src/launch-quota.js";
import { pidProbeAlive } from "../src/process-table.js";
import { agentStarts } from "../src/startup-timing.js";
import type { QuotaPolicy } from "../src/types.js";
import { createFakeBinaryEnv, runCli } from "./helpers/cli.js";
import { captureWarnings, POLICY, result, window } from "./helpers/quota-gate.js";

const policy: QuotaPolicy = POLICY;
const adapter = { id: "claude" as const, capabilities: () => ({}) };

const answer = (remainingPercent: number, fetchedAt: Date | null = new Date()): string => `printf '%s' '${JSON.stringify({
  schemaVersion: "1", generatedAt: new Date().toISOString(),
  results: [result({ fetchedAt: fetchedAt?.toISOString() ?? null, windows: [window({ kind: "primary", usedPercent: 0, remainingPercent })] })],
})}'`;
const minutesAgo = (minutes: number): Date => new Date(Date.now() - minutes * 60_000);

let warnings: ReturnType<typeof captureWarnings>;
let cleanups: (() => void)[] = [];
beforeEach(() => {
  warnings = captureWarnings();
  agentStarts(); // the first call in a process can print the slow-start line
  warnings.lines.length = 0;
});
afterEach(() => { warnings.restore(); for (const cleanup of cleanups.splice(0)) cleanup(); });

function withUsagemux(body: string): { env: Record<string, string>; dir: string } {
  const fake = createFakeBinaryEnv({ usagemux: body });
  cleanups.push(fake.cleanup);
  return { env: { PATH: fake.env.PATH! }, dir: fake.env.PATH!.split(":")[0]! };
}

/** The check of an ordinary launch, and then its agent's start. */
async function launch(env: Record<string, string>, use: QuotaPolicy = policy, agent: { id: "claude" | "opencode"; capabilities(): object } = adapter): Promise<void> {
  checkLaunchQuota(agent, use, env);
  agentStarts();
}
const settle = async (done: () => boolean, ms = 5_000): Promise<void> => {
  for (let waited = 0; waited < ms && !done(); waited += 25) await Bun.sleep(25);
};

describe("an ordinary launch", () => {
  test("asks usagemux for its stored reading, and only after the agent started", async () => {
    const { env, dir } = withUsagemux(`echo "$* ttl=\${USAGEMUX_CACHE_TTL:-unset}" > "$(dirname "$0")/asked"\n${answer(5)}`);
    checkLaunchQuota(adapter, policy, env);
    await Bun.sleep(200);
    expect(existsSync(join(dir, "asked"))).toBe(false);
    agentStarts();
    await settle(() => warnings.lines.length > 0);
    expect(readFileSync(join(dir, "asked"), "utf8")).toBe("snapshot --cached --client claude --format json ttl=unset\n");
    // cmx drops lines with this start before it looks for a quota message.
    expect(warnings.lines).toHaveLength(1);
    expect(warnings.lines[0]).toMatch(/^Warning: quota gate: claude: primary window has 5% left .* below the 10% ceiling; proceeding$/);
  });

  test("names the age of an older reading, and is never refused, whatever the settings say", async () => {
    const { env } = withUsagemux(answer(40, minutesAgo(4)));
    await launch(env, { ...policy, minRemainingPercent: 100 });
    await settle(() => warnings.lines.length > 0);
    expect(warnings.lines[0]).toMatch(/below the 100% ceiling, read 4 min ago; proceeding$/);
  });

  test.each([
    ["a usagemux without --cached", "echo 'unknown option' >&2; exit 64"],
    ["no stored reading", "echo 'No stored reading' >&2; exit 69"],
    ["a reading that was never fetched", answer(5, null)],
    ["a reading of 11 minutes ago", answer(5, minutesAgo(11))],
    ["a reading from the future", answer(5, minutesAgo(-5))],
    ["no JSON", "echo nothing"],
    ["enough quota", answer(80)],
  ])("prints nothing for %s", async (_name, body) => {
    const { env, dir } = withUsagemux(`${body.startsWith("printf") ? body : `{ ${body}; }`}\ntouch "$(dirname "$0")/done"`.replace(/exit (\d+); }/, 'touch "$(dirname "$0")/done"; exit $1; }'));
    await launch(env);
    await settle(() => existsSync(join(dir, "done")));
    await Bun.sleep(200);
    expect(existsSync(join(dir, "done"))).toBe(true);
    expect(warnings.lines).toEqual([]);
  });

  test("an agent that already draws on the terminal gets no late warning", async () => {
    // agentStarts() ran in beforeEach, as in a tui whose agent has the screen.
    const { env, dir } = withUsagemux(`${answer(5)}\ntouch "$(dirname "$0")/done"`);
    checkLaunchQuota(adapter, policy, env, true);
    await settle(() => existsSync(join(dir, "done")));
    await Bun.sleep(200);
    expect(existsSync(join(dir, "done"))).toBe(true);
    expect(warnings.lines).toEqual([]);
  });

  test("a harness that spends from another client is judged by that client's reading", async () => {
    const { env } = withUsagemux(answer(5));
    await launch(env, { ...policy, spendsFrom: { opencode: "claude" } }, { id: "opencode", capabilities: () => ({}) });
    await settle(() => warnings.lines.length > 0);
    expect(warnings.lines[0]).toContain("quota gate: opencode (usagemux client claude): primary window has 5% left");
  });
});

test("a usage read that hangs ends with codemux and leaves no process", async () => {
  const fake = createFakeBinaryEnv({
    claude: `if [ "$1" = "--version" ]; then echo '2.1.337 (Claude Code)'; exit 0; fi\ncat >/dev/null\n/bin/sleep 2\necho '{"type":"result","subtype":"success","result":"OK."}'`,
    usagemux: `/bin/sleep 60 &\necho "$$ $!" > "$(dirname "$0")/pids"\nwait`,
  });
  cleanups.push(fake.cleanup);
  const outcome = await runCli(["run", "--no-sandbox", "--auto", "high", "-a", "claude", "-p", "test"], fake.env);
  expect(outcome.exitCode, outcome.stderr).toBe(0);
  expect(outcome.stderr).not.toContain("quota");
  const pids = readFileSync(join(fake.env.PATH!.split(":")[0]!, "pids"), "utf8").trim().split(" ").map(Number);
  expect(pids).toHaveLength(2);
  await settle(() => pids.every((pid) => !pidProbeAlive(pid)));
  expect(pids.filter(pidProbeAlive)).toEqual([]);
}, 20_000);
