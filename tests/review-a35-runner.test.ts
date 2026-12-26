/**
 * Review a35, the captured runner:
 *  - the timer that stops a tree left behind by an exited agent is cleared
 *    when the captures finish, so it cannot fire while only the input is
 *    being settled;
 *  - a run whose input delivery or protocol start throws cancels the
 *    output pipes nothing ever read.
 * Real child processes of /bin/sh; no harness.
 */
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cancelUnreadPipes } from "../src/process-capture.js";
import { runCapturedCommand } from "../src/process-runner.js";
import * as processStdin from "../src/process-stdin.js";

const ENV = { PATH: process.env.PATH ?? "/usr/bin:/bin" };

test("the leftover timer does not fire once the output has closed and only the input is being settled", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "codemux-a35-leftover-"));
  // An input write that never settles: with real pipes Bun fails it when the
  // agent exits, so the wait this test needs is made here.
  const real = processStdin.trackStdinDelivery;
  const tracker = spyOn(processStdin, "trackStdinDelivery").mockImplementation(((deps: Parameters<typeof real>[0]) =>
    ({ ...real(deps), settled: () => new Promise<void>(() => {}) })) as typeof real);
  try {
    // The agent exits at once. A process it left keeps the output open for
    // 1.5 s, under the 2 s the leftover timer allows, and ends. The runner
    // then waits 1 s for the input, so the timer's time falls inside that wait.
    const result = await runCapturedCommand(["/bin/sh", "-c", "sleep 1.5 & exit 0"], { cwd, env: ENV, timeoutMs: 30_000 });
    expect(tracker).toHaveBeenCalledTimes(1);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("kept the input open");
    expect(result.stderr).not.toContain("kept the output open");
  } finally {
    tracker.mockRestore();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 15_000);

const openDescriptors = (): number => readdirSync(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd").length;

test("a start() that throws leaves no output pipe open", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "codemux-a35-pipes-"));
  try {
    const failing = (): Promise<unknown> => runCapturedCommand(["/bin/sh", "-c", "echo out; echo err >&2; sleep 0.2"], {
      cwd, env: ENV, timeoutMs: 30_000,
      stdoutSink: { push() {}, finish: () => "", keptBytes: () => 0, start(): void { throw new Error("the protocol could not start"); } },
    });
    // One run first: what a first spawn opens for good is not counted.
    await expect(failing()).rejects.toThrow("the protocol could not start");
    const before = openDescriptors();
    for (let run = 0; run < 4; run += 1) await expect(failing()).rejects.toThrow("the protocol could not start");
    // The cancel is asynchronous: wait for it, without a garbage collection.
    const until = performance.now() + 3_000;
    while (openDescriptors() > before && performance.now() < until) await Bun.sleep(25);
    expect(openDescriptors()).toBeLessThanOrEqual(before);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);

test("cancelUnreadPipes cancels an unread stream and leaves a locked one and a non-stream alone", async () => {
  let canceled = 0;
  const stream = (): ReadableStream<Uint8Array> => new ReadableStream<Uint8Array>({ cancel() { canceled += 1; } });
  const locked = stream();
  const reader = locked.getReader();
  cancelUnreadPipes(stream(), stream(), locked, undefined, 3);
  await Bun.sleep(0);
  expect(canceled).toBe(2);
  reader.releaseLock();
});
