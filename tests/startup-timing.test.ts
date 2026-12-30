import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { agentStarts, commandStartedAt, limitEndedBeforeStart, limitStart, startBound, slowStartLine, startupStep, timeLeft } from "../src/startup-timing.js";

test("only a slow start prints a line, and it names every step that took time", () => {
  const steps = [{ name: "loading codemux", ms: 3_100 }, { name: "scode check", ms: 4 }, { name: "claude version", ms: 14_000 }];
  expect(slowStartLine(9_999, steps)).toBeNull();
  expect(slowStartLine(18_104, steps))
    .toBe("codemux: slow start: 18.1 s before the agent (loading codemux 3.1 s, claude version 14.0 s, other 1.0 s)");
  // The quota check runs beside the others: no negative remainder.
  expect(slowStartLine(20_000, [{ name: "quota check", ms: 19_000 }, { name: "claude version", ms: 15_000 }])).not.toContain("other");
});

test("a time limit runs from the start of the command, and one without a start is unchanged", () => {
  expect(timeLeft(undefined, 0)).toEqual({ timeoutMs: undefined });
  expect(timeLeft(5_000, undefined)).toEqual({ timeoutMs: 5_000 });
  const left = timeLeft(60_000, performance.now() - 10_000);
  expect(left.statedTimeoutMs).toBe(60_000);
  expect(left.timeoutMs!).toBeLessThanOrEqual(50_000);
  expect(left.timeoutMs!).toBeGreaterThan(40_000);
  // Nothing left still gives the runner a limit it accepts.
  expect(timeLeft(1_000, performance.now() - 5_000).timeoutMs).toBe(1);
});

test("the command of codemux's own process began when that process did", () => {
  expect(commandStartedAt(true)).toBe(0);
  expect(commandStartedAt(false)).toBeGreaterThan(0);
});

test("a step passes its result and its failure on", async () => {
  expect(await startupStep("step", async () => 7)).toBe(7);
  await expect(startupStep("step", async () => { throw new Error("no"); })).rejects.toThrow("no");
});

test("a script that hands its process to codemux does not use up the time limit (review 2026-12-30)", async () => {
  const module = join(import.meta.dir, "../src/startup-timing.ts");
  const code = `const t = require(${JSON.stringify(module)}); t.markOwnProcess(); console.log(JSON.stringify(t.timeLeft(3000, t.commandStartedAt())))`;
  const wrapper = Bun.spawn(["/bin/sh", "-c", 'sleep 4; exec "$0" -e "$1"', process.execPath, code], { stdout: "pipe" });
  const left = JSON.parse(await new Response(wrapper.stdout).text()) as { timeoutMs: number; expired?: boolean };
  expect(left.expired).toBeUndefined();
  expect(left.timeoutMs).toBeGreaterThan(500);
}, 30_000);

test("a command run inside another program prints no slow-start line for that program's age (2026-12-30)", async () => {
  const run = (own: boolean) => Bun.spawn([process.execPath, "-e", `
    const timing = require(${JSON.stringify(join(import.meta.dir, "../src/startup-timing.ts"))});
    const now = performance.now.bind(performance);
    performance.now = () => now() + 20_000;
    if (${own}) timing.markOwnProcess();
    timing.agentStarts();
  `], { stdout: "ignore", stderr: "pipe" });
  expect(await new Response(run(false).stderr).text()).toBe("");
  expect(await new Response(run(true).stderr).text()).toContain("codemux: slow start: ");
}, 20_000);

test("the limit of a command bounds its checks until the agent starts, and no later command (2026-12-30)", () => {
  try {
    limitStart(performance.now() + 50);
    expect(startBound(30_000)).toBeLessThanOrEqual(50);
    limitStart(performance.now() - 1);
    expect([startBound(30_000), limitEndedBeforeStart()]).toEqual([1, true]);
    const line = spyOn(console, "error").mockImplementation(() => {});
    try { agentStarts(); } finally { line.mockRestore(); }
    expect([startBound(30_000), limitEndedBeforeStart()]).toEqual([30_000, false]);
  } finally { limitStart(Infinity); }
});
