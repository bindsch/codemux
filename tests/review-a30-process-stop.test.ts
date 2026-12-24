/**
 * Review a30, the process runner and the spend-limit stop.
 *
 * 1. A run whose agent exited 0 while a process it left running held the
 *    captured stdout open waited out the whole run timeout and was
 *    reported as a timeout (exit 124).
 * 2. A spend-limit stop read the process table at that moment. When the
 *    read failed, a guarded child that leads no process group was the only
 *    process signaled; a wrapper that does not pass SIGTERM on left the
 *    harness beneath it running.
 * 3. The stop from memory signaled every remembered pid with no identity
 *    check, so a pid reused since the last sample took a signal meant for
 *    a harness's child.
 */
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardedWait, runCapturedCommand } from "../src/process-runner.js";
import { stopGuardedChildren, watchGuardedTrees } from "../src/process-guarded-wait.js";
import { processTableReadable, readProcessStarts, setProcessTableForTests } from "../src/process-table.js";
import { createTerminationTarget } from "../src/process-tree.js";
import { signalTreeFromMemory, TREE_WATCH_FIRST_MS, TREE_WATCH_INTERVAL_MS } from "../src/process-tree-watch.js";

const bun = process.execPath;
const notWindows = process.platform !== "win32";

afterEach(() => { setProcessTableForTests(null); });

test.skipIf(!notWindows)("an agent that exits 0 beside a process holding its stdout keeps exit 0 and returns long before the timeout", async () => {
  const started = performance.now();
  // The background sleep inherits the captured stdout and stderr and outlives the shell.
  const result = await runCapturedCommand(["/bin/sh", "-c", "sleep 60 & echo done; exit 0"], {
    cwd: process.cwd(), env: {}, timeoutMs: 9_000,
  });
  expect(result.exitCode).toBe(0);
  expect(result.success).toBe(true);
  expect(result.timedOut).toBeUndefined();
  expect(result.stdout).toBe("done\n");
  expect(result.stderr).toContain("kept the output open after the agent exited; codemux stopped it");
  expect(result.stderr).not.toContain("agent timed out");
  // The leftover bound (2 s) and the stop, not the 9 s timeout.
  expect(performance.now() - started).toBeLessThan(7_000);
}, 20_000);

test.skipIf(!notWindows || !processTableReadable())(
  "a spend-limit stop reaches the harness beneath a wrapper when the process table is unreadable at that moment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "codemux-a30-stop-"));
  const pidFile = join(dir, "pid"), marker = join(dir, "term");
  // The harness: records SIGTERM and exits, as a harness that received the stop does.
  const harness = [
    `process.on("SIGTERM", async () => { await Bun.write(${JSON.stringify(marker)}, "term"); process.exit(0); });`,
    `await Bun.write(${JSON.stringify(pidFile)}, String(process.pid));`,
    "setInterval(() => {}, 1000);",
  ].join("\n");
  // The wrapper: does not pass SIGTERM on and ends only when the harness does, as the sandbox's shell.
  const wrapper = [
    `process.on("SIGTERM", () => {});`,
    `const child = Bun.spawn([${JSON.stringify(bun)}, "-e", ${JSON.stringify(harness)}], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });`,
    "await child.exited;",
  ].join("\n");
  watchGuardedTrees();
  const wait = guardedWait(() => Bun.spawn([bun, "-e", wrapper], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }));
  try {
    const ready = performance.now() + 10_000;
    while (!existsSync(pidFile) && performance.now() < ready) await Bun.sleep(20);
    expect(existsSync(pidFile)).toBe(true);
    // One periodic sample taken after the harness started.
    await Bun.sleep(TREE_WATCH_FIRST_MS + TREE_WATCH_INTERVAL_MS + 500);
    setProcessTableForTests(() => new Map());
    expect(stopGuardedChildren()).toBe(true);
    // Well inside the grace period: the SIGTERM itself must reach the harness.
    const seen = performance.now() + 1_500;
    while (!existsSync(marker) && performance.now() < seen) await Bun.sleep(20);
    expect(existsSync(marker)).toBe(true);
    expect(await wait).toBe(143);
  } finally {
    setProcessTableForTests(null);
    // Without the fix the harness outlives the run: end the fixture's own process.
    try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* gone */ }
    await wait.catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test.skipIf(!notWindows)("a stop from memory sends no signal to a remembered pid that another process now holds", async () => {
  const sleeper = (): ReturnType<typeof Bun.spawn> => Bun.spawn(["/bin/sleep", "30"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  // `reused` stands for a stranger at a remembered pid: the memory holds its pid with another start time.
  const child = sleeper(), reused = sleeper(), same = sleeper();
  try {
    const start = readProcessStarts([same.pid]).get(same.pid);
    expect(typeof start).toBe("string");
    const target = createTerminationTarget(child);
    target.sampledAt = performance.now();
    target.descendants.set(reused.pid, { ppid: child.pid, pgid: child.pid + 1, start: "a start time from before the pid was reused" });
    target.descendants.set(same.pid, { ppid: child.pid, pgid: child.pid + 1, start: start as string });
    // The background table read is unreadable, so only the memory and the identity read decide.
    signalTreeFromMemory(target, "SIGTERM", async () => new Map());
    expect(await Promise.race([same.exited, Bun.sleep(3_000).then(() => "alive")])).not.toBe("alive");
    await child.exited;
    expect(same.signalCode).toBe("SIGTERM");
    expect(child.signalCode).toBe("SIGTERM");
    expect(await Promise.race([reused.exited, Bun.sleep(500).then(() => "alive")])).toBe("alive");
    expect(reused.signalCode).toBeNull();
  } finally {
    for (const proc of [child, reused, same]) { try { proc.kill("SIGKILL"); } catch { /* gone */ } }
  }
}, 20_000);
