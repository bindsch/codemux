import { afterAll, expect, test } from "bun:test";
import { closeSync, fstatSync, mkdtempSync, openSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { runCapturedCommand } from "../src/process-runner.js";
import { openFifoStdin } from "../src/process-stdin-fifo.js";
import { AGENT_IDS } from "../src/types.js";

// System tools only: no harness and no model is started.
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/stdin-fifo-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Prints the kind of descriptor 0, then the byte count of what it read. */
const KIND = `
import { fstatSync } from "node:fs";
const stat = fstatSync(0);
const kind = stat.isFIFO() ? "fifo" : stat.isSocket() ? "socket" : stat.isFile() ? "file" : "other";
const text = await Bun.stdin.text();
console.log(kind, text.length, new Bun.CryptoHasher("sha256").update(text).digest("hex"));
`;
const probe = [process.execPath, "--no-env-file", "--eval", KIND];
const digest = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };

test("the child reads a FIFO, gets every byte, and sees EOF", async () => {
  const fifo = openFifoStdin(root);
  // The name is gone before the child starts: nothing is left on disk.
  expect(readdirSync(root)).toEqual([]);
  const child = Bun.spawn(probe, { stdin: fifo.readFd, stdout: "pipe", env });
  fifo.closeReadEnd();
  fifo.closeReadEnd();
  fifo.sink.write("first ");
  fifo.sink.write("second");
  await fifo.sink.end();
  expect((await new Response(child.stdout).text()).trim()).toBe(`fifo 12 ${digest("first second")}`);
  expect(await child.exited).toBe(0);
  // A write or a second end after the close is refused quietly.
  expect(fifo.sink.write("late")).toBe(false);
  expect(fifo.sink.end()).toBe(false);
});

test("an input larger than the pipe buffer drains without blocking the writer", async () => {
  const text = "x".repeat(3_000_000);
  const fifo = openFifoStdin(root);
  const slow = [process.execPath, "--no-env-file", "--eval", `await Bun.sleep(300);${KIND}`];
  const child = Bun.spawn(slow, { stdin: fifo.readFd, stdout: "pipe", env });
  fifo.closeReadEnd();
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 20);
  const pending = fifo.sink.write(text);
  // The pipe is full while the child sleeps: the write is pending, not blocking.
  expect(pending).toBeInstanceOf(Promise);
  await fifo.sink.end();
  const answer = (await new Response(child.stdout).text()).trim();
  clearInterval(timer);
  expect(answer).toBe(`fifo ${text.length} ${digest(text)}`);
  expect(ticks).toBeGreaterThan(3);
});

// Review of 2026-12-09: with a write end that could also read, a child that
// exited before draining a large prompt never surfaced, and the run
// reported success with the prompt undelivered.
test("a child that exits without reading a large input fails the run, as on the socket path", async () => {
  const input = "x".repeat(1_000_000);
  for (const stdinFifo of [true, false]) {
    const outcome = await runCapturedCommand(["/usr/bin/true"], { cwd: root, env, stdinInput: input, stdinFifo, timeoutMs: 20_000 })
      .then((result) => `returned ${result.exitCode}`, (error: Error) => `${error.constructor.name}: ${error.message}`);
    expect(outcome).toContain("CapturedRunFailure");
    expect(outcome).toContain("EPIPE");
  }
});

test("a write still pending after the reader has gone is rejected with EPIPE, a settled one is left alone", async () => {
  const fifo = openFifoStdin(root);
  // No reader drains the pipe: a write past its buffer stays pending.
  const stuck = fifo.sink.write("x".repeat(3_000_000));
  expect(stuck).toBeInstanceOf(Promise);
  const verdict = (stuck as Promise<unknown>).then(() => "delivered", (error: Error & { code?: string }) => error.code ?? error.message);
  fifo.closeReadEnd();
  fifo.readerExited(10);
  expect(await verdict).toBe("EPIPE");
  // After that the sink takes no more input.
  expect(fifo.sink.write("more")).toBe(false);
  // A pipe whose write settled delivers it.
  const calm = openFifoStdin(root);
  const reader = Bun.spawn(["/bin/cat"], { stdin: calm.readFd, stdout: "pipe", env });
  calm.closeReadEnd();
  await calm.sink.write("hello");
  await calm.sink.end();
  expect(await new Response(reader.stdout).text()).toBe("hello");
});

test("a reader that exits with nothing pending still closes the write end", async () => {
  const fifo = openFifoStdin(root);
  const reader = Bun.spawn(["/bin/cat"], { stdin: fifo.readFd, stdout: "pipe", env });
  fifo.closeReadEnd();
  await fifo.sink.write("hello");
  fifo.readerExited(1);
  await Bun.sleep(30);
  // The write end is closed: cat sees EOF without end() being called, and the sink takes no more.
  expect(await new Response(reader.stdout).text()).toBe("hello");
  expect(fifo.sink.write("more")).toBe(false);
});

// Review 15, finding 6: the reader-exit path closed the write end, and the
// sink's end closed the same number again. A descriptor opened in between
// had taken that number and was closed in its owner's place.
test("the write end is closed once: a later end() does not close a descriptor that took its number", async () => {
  const fifo = openFifoStdin(root);
  const stuck = fifo.sink.write("x".repeat(3_000_000));
  const verdict = (stuck as Promise<unknown>).then(() => "delivered", (error: Error & { code?: string }) => error.code ?? error.message);
  // The read end stays open here, so the write is still pending on Linux
  // too when the reader is reported gone, as it is on macOS in a real run.
  fifo.readerExited(1);
  expect(await verdict).toBe("EPIPE");
  // The write end is closed now. The lowest free numbers go to these opens.
  const holder = mkdtempSync(join(root, "taken-"));
  const taken = Array.from({ length: 16 }, () => openSync(join(holder, "file"), "a"));
  try {
    // The owner ends the sink afterwards, as the runner does for every run.
    fifo.abandon();
    await Bun.sleep(50);
    for (const fd of taken) expect(() => fstatSync(fd)).not.toThrow();
  } finally {
    for (const fd of taken) { try { closeSync(fd); } catch { /* closed by the defect under test */ } }
    rmSync(holder, { recursive: true, force: true });
  }
});

test("an abandoned pipe closes both ends", () => {
  const fifo = openFifoStdin(root);
  fifo.abandon();
  fifo.abandon();
  expect(fifo.sink.write("x")).toBe(false);
  expect(readdirSync(root)).toEqual([]);
});

test("a directory that cannot hold the pipe is an error and leaves nothing open", () => {
  expect(() => openFifoStdin(join(root, "absent"))).toThrow();
});

test("the runner gives a FIFO only when asked, and a socket otherwise", async () => {
  const run = (stdinFifo: boolean | undefined) => runCapturedCommand(probe, { cwd: root, env, stdinInput: "prompt text", stdinFifo, timeoutMs: 30_000 });
  expect((await run(true)).stdout.trim()).toBe(`fifo 11 ${digest("prompt text")}`);
  expect((await run(false)).stdout.trim()).toBe(`socket 11 ${digest("prompt text")}`);
  expect((await run(undefined)).stdout.trim()).toBe(`socket 11 ${digest("prompt text")}`);
  // No stdin input: nothing is opened, whatever the flag says.
  const none = await runCapturedCommand(probe, { cwd: root, env, stdinFifo: true, timeoutMs: 30_000 });
  expect(none.stdout.trim()).toMatch(/^other 0 /);
});

test("a protocol sink writes through the FIFO too", async () => {
  let captured = "";
  const result = await runCapturedCommand(probe, { cwd: root, env, stdinFifo: true, timeoutMs: 30_000,
    stdoutSink: {
      start(write: (text: string) => void, end: () => void) { write("from the sink"); end(); },
      push(chunk: string) { captured += chunk; },
      finish() { return captured; },
      keptBytes() { return captured.length; },
    } });
  expect(result.stdout.trim()).toBe(`fifo 13 ${digest("from the sink")}`);
});

test("only Cline asks for a real pipe", () => {
  const asking = AGENT_IDS.filter((agent) => getAdapter(agent, { PATH: "" }).stdinNeedsPipe({ agent, prompt: "p" }));
  expect(asking).toEqual(["cline"]);
});
