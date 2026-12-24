/**
 * Review a32, the captured runner's termination grace:
 *  - the grace is measured from the SIGTERM, after the process-table read
 *    inside it, so a slow read does not use it up;
 *  - a write or `start()` that throws gives the child itself the grace,
 *    not only its descendants;
 *  - the signal handlers stay installed through the last grace wait, so a
 *    second signal cannot end codemux before the tree-wide SIGKILL.
 * The process table is the test seam's, so no case depends on the host's
 * own table access.
 */
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCapturedCommand } from "../src/process-runner.js";
import { setProcessTableForTests } from "../src/process-table.js";

afterEach(() => setProcessTableForTests(null));

const busyWait = (ms: number): void => {
  const until = performance.now() + ms;
  while (performance.now() < until) { /* a synchronous read that takes this long */ }
};

test("a slow process-table read does not use up the termination grace", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "codemux-a32-grace-"));
  try {
    let reads = 0;
    // The first read is the one inside the SIGTERM send: longer than the whole grace (2 s) and the pipe give-up after it (1 s).
    setProcessTableForTests(() => { reads += 1; if (reads === 1) busyWait(3_200); return new Map(); });
    const result = await runCapturedCommand(
      ["/bin/sh", "-c", "trap 'sleep 0.4; echo graceful; exit 0' TERM; echo ready; while :; do sleep 0.05; done"],
      { cwd, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, timeoutMs: 400 }
    );
    expect(reads).toBeGreaterThan(0);
    expect(result.timedOut).toBe(true);
    // The trap ran to its end: the child had its grace after the SIGTERM.
    expect(result.stdout).toContain("graceful");
    expect(result.stderr).not.toContain("kept the output open");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 10_000);

test("a start() that throws gives the child itself the termination grace", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "codemux-a32-start-"));
  const ready = join(cwd, "ready");
  const marker = join(cwd, "graceful");
  try {
    // The unreadable table: no descendant is known, so only the leader's own wait can give the grace.
    setProcessTableForTests(() => new Map());
    const sink = {
      push() {}, finish: () => "", keptBytes: () => 0,
      start(): void {
        // The child installs its trap first; then the protocol start fails.
        const until = performance.now() + 5_000;
        while (!existsSync(ready) && performance.now() < until) Bun.sleepSync(10);
        throw new Error("the protocol could not start");
      },
    };
    const run = runCapturedCommand(
      ["/bin/sh", "-c", `trap 'sleep 0.4; echo done > "${marker}"; exit 0' TERM; echo 1 > "${ready}"; while :; do sleep 0.05; done`],
      { cwd, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, timeoutMs: 30_000, stdoutSink: sink }
    );
    await expect(run).rejects.toThrow("the protocol could not start");
    expect(existsSync(ready)).toBe(true);
    expect(existsSync(marker)).toBe(true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 10_000);

test("a second signal during the last grace wait does not end codemux before the SIGKILL", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "codemux-a32-signal-"));
  const markerFile = join(cwd, "cleanup-started");
  const signaledFile = join(cwd, "first-signal");
  const recordFile = join(cwd, "group-signals");
  const pidFile = join(cwd, "child.pid");
  const GHOST = 0x7ffffffe;
  const script = `
    import { runCapturedCommand } from ${JSON.stringify(join(import.meta.dir, "../src/process-runner.ts"))};
    import { setProcessTableForTests } from ${JSON.stringify(join(import.meta.dir, "../src/process-table.ts"))};
    import { appendFileSync, writeFileSync } from "node:fs";
    const realKill = process.kill;
    process.kill = (pid, signal) => {
      if (pid === ${GHOST}) return true; // the table's invented descendant: never signaled for real
      if (typeof pid === "number" && pid < 0) appendFileSync(${JSON.stringify(recordFile)}, pid + ":" + signal + "\\n");
      return realKill(pid, signal);
    };
    const spawn = Bun.spawn;
    let child;
    Bun.spawn = (...args) => {
      const proc = spawn(...args);
      if (!child) { child = proc; writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); }
      return proc;
    };
    // A descendant that stays alive, so the last grace wait lasts until its deadline.
    setProcessTableForTests(() => new Map(child ? [[${GHOST}, { ppid: child.pid, pgid: child.pid, start: "s" }]] : []));
    let closeNow = () => {};
    const sink = {
      push() {}, finish() { return ""; }, keptBytes() { return 0; },
      // A sink that starts a protocol has its tree sampled while the child lives (250 ms after the spawn):
      // that sample is what remembers the descendant, since an exited child's pid is never walked from.
      start() {},
      closeProtocol() {
        writeFileSync(${JSON.stringify(markerFile)}, "1");
        return new Promise((resolve) => { closeNow = resolve; });
      },
      // The first signal ends the protocol close at once, so the grace it armed is still running afterward.
      terminateProtocol() { writeFileSync(${JSON.stringify(signaledFile)}, "1"); closeNow(); },
    };
    const watchdog = setTimeout(() => process.exit(98), 9000);
    await runCapturedCommand([process.execPath, "-e", "setTimeout(() => process.exit(0), 700)"], {
      cwd: ${JSON.stringify(cwd)}, env: {}, timeoutMs: 30000, stdoutSink: sink,
    });
    clearTimeout(watchdog);
  `;
  const runner = Bun.spawn([process.execPath, "-e", script], { cwd, stdout: "pipe", stderr: "pipe" });
  const waitFor = async (file: string, what: string): Promise<void> => {
    const until = Date.now() + 5000;
    while (!existsSync(file)) {
      if (Date.now() > until) throw new Error(what);
      await Bun.sleep(20);
    }
  };
  try {
    await waitFor(markerFile, "the cleanup window never opened");
    process.kill(runner.pid, "SIGINT");
    await waitFor(signaledFile, "the first signal was not handled");
    await Bun.sleep(500); // inside the two-second grace the first signal armed
    process.kill(runner.pid, "SIGINT");
    const exited = await Promise.race([runner.exited, Bun.sleep(8000).then(() => null)]);
    // Without a handler the second signal's default action ends the process (no exit code 143, no SIGKILL).
    expect(exited).toBe(143);
    const childPid = Number(readFileSync(pidFile, "utf8"));
    const signals = existsSync(recordFile) ? readFileSync(recordFile, "utf8").trim().split("\n") : [];
    expect(signals).toContain(`-${childPid}:SIGKILL`);
  } finally {
    try { process.kill(runner.pid, "SIGKILL"); } catch { /* gone */ }
    await runner.exited;
    rmSync(cwd, { recursive: true, force: true });
  }
}, 15_000);
