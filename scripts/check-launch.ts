/**
 * The release gate's proof of "What the release gate proves" in
 * docs/REQUIREMENTS.md: real `codemux run` launches against fake harnesses, a
 * fake scode, and a fake usagemux. It spends nothing and needs no login.
 *
 * The number of programs before the agent is pinned by
 * tests/launch-processes.test.ts, and the commands, options, and outputs by
 * tests/compatibility.test.ts. The time limits are here and not in the unit
 * suite, because they need a machine that is not busy with other work: each
 * is the best of three launches, from the start of `bin/codemux` to the fake
 * harness having read its prompt. Each launch has an empty version store and a
 * version command that takes 60 s, wherever the version does not decide
 * whether the launch is safe.
 */
import { existsSync, rmSync, statSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { join } from "node:path";
import { spawnGuarded } from "../src/guarded-spawn.js";
import { AGENT_IDS, type AgentId } from "../src/types.js";
import { CODEMUX, launchFixture, runArguments, USAGEMUX, type LaunchFixture, type LaunchFixtureOptions } from "../tests/helpers/launch-fixture.js";

const LIMIT_MS = 2_000;
const TOGETHER = 200;
/** These refuse an unknown version, or have a known break without the
 * sandbox: their version command must answer first. */
const ASKED_FIRST = (agent: AgentId): boolean => agent === "copilot" || agent === "cline";
const failures: string[] = [];
const report = (passed: boolean, line: string): void => {
  console.log(`${passed ? "PASS" : "FAIL"}  ${line}`);
  if (!passed) failures.push(line);
};

interface Launch { startedMs: number | null; stderr: string }

/** One launch, and when its agent started: the fake agent creates the file
 * it is told to, whose own time is the answer. */
async function launch(fixture: LaunchFixture, args: string[], marker: string): Promise<Launch> {
  rmSync(marker, { force: true });
  const from = Date.now();
  const child = spawnGuarded([CODEMUX, ...args], { cwd: fixture.cwd, env: { ...fixture.env }, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const [stderr] = await Promise.all([new Response(child.stderr as ReadableStream).text(), child.exited]);
  return { startedMs: existsSync(marker) ? statSync(marker).birthtimeMs - from : null, stderr };
}

async function best(agent: AgentId, args: string[], options: LaunchFixtureOptions): Promise<Launch> {
  let result: Launch = { startedMs: null, stderr: "" };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const fixture = launchFixture(agent, options);
    try {
      const next = await launch(fixture, args, join(fixture.cwd, "started"));
      if (result.startedMs === null || (next.startedMs !== null && next.startedMs < result.startedMs)) result = next;
    } finally { fixture.cleanup(); }
  }
  return result;
}

const describe = ({ startedMs, stderr }: Launch): string =>
  startedMs === null ? `the agent did not start: ${stderr.trim().split("\n").at(-1)}` : `${Math.round(startedMs)} ms`;
const inTime = ({ startedMs }: Launch): boolean => startedMs !== null && startedMs <= LIMIT_MS;

console.log(`codemux launch check: ${cpus().length} CPUs, load ${loadavg()[0]!.toFixed(1)}, limit ${LIMIT_MS} ms before the agent`);
for (const agent of AGENT_IDS) {
  for (const sandboxed of [true, false]) {
    const result = await best(agent, runArguments(agent, sandboxed), { usagemux: "hangs", versionSeconds: ASKED_FIRST(agent) ? undefined : 60 });
    report(inTime(result), `${agent} ${sandboxed ? "sandboxed" : "direct"}: ${describe(result)}`);
  }
}
for (const usagemux of Object.keys(USAGEMUX) as (keyof typeof USAGEMUX)[]) {
  const result = await best("claude", [...runArguments("claude", true), "--hermetic"], { usagemux });
  report(inTime(result) && !/quota/i.test(result.stderr), `claude hermetic, usagemux ${usagemux}: ${describe(result)}`);
}

// Many at once: each starts its agent, and none waits for another. A run that
// waited would add the others' time, so the last start is held to what the
// processors need for all of them, from the time one launch takes alone.
const alone = await best("claude", runArguments("claude", true), { usagemux: "hangs", versionSeconds: 60 });
const fixtures = Array.from({ length: TOGETHER }, () => launchFixture("claude", { usagemux: "hangs", versionSeconds: 60 }));
try {
  const launches = await Promise.all(fixtures.map((fixture) => launch(fixture, runArguments("claude", true), join(fixture.cwd, "started"))));
  const starts = launches.flatMap(({ startedMs }) => startedMs ?? []).sort((a, b) => a - b);
  const limitMs = LIMIT_MS + 3 * (alone.startedMs ?? LIMIT_MS) * Math.ceil(TOGETHER / cpus().length);
  // The fake agent prints no answer, which is each run's one error.
  const other = launches.map(({ stderr }) => stderr).filter((stderr) =>
    !stderr.includes("exited 0 with an empty answer") || /timed out|slow start|in use|waiting|refus/i.test(stderr));
  report(starts.length === TOGETHER && other.length === 0, `${TOGETHER} launches at once: ${starts.length} agents started`);
  // Every distinct error, with how often it came: one line hid the rest.
  const reasons = new Map<string, number>();
  for (const stderr of other) reasons.set(stderr.trim(), (reasons.get(stderr.trim()) ?? 0) + 1);
  for (const [reason, count] of reasons) console.log(`      ${count} x ${reason || "(nothing on stderr)"}`);
  const spread = `first ${Math.round(starts[0] ?? 0)} ms, middle ${Math.round(starts[starts.length >> 1] ?? 0)} ms, last ${Math.round(starts.at(-1) ?? 0)} ms`;
  report((starts.at(-1) ?? Infinity) <= limitMs, `none waits for another: ${spread}, limit ${Math.round(limitMs)} ms`);
} finally { for (const fixture of fixtures) fixture.cleanup(); }

if (failures.length > 0) {
  console.error(`\n${failures.length} launch check${failures.length === 1 ? "" : "s"} failed. A busy machine can fail a time limit; run again when it is idle.`);
  process.exit(1);
}
console.log("Launch check passed.");
