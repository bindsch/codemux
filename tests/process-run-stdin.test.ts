// The stdin carrier of a captured run (src/process-run-stdin.ts): the file
// for a single write, the FIFO for every other launch that asks for a real
// pipe, Bun's pipe otherwise. Cline asks for both the file and the FIFO.
import { describe, expect, test } from "bun:test";
import { existsSync, fstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runStdinCarrier, spawnWithRunStdin, type RunChild } from "../src/process-run-stdin.js";
import type { FifoStdin } from "../src/process-stdin-fifo.js";
import { runCapturedCommand } from "../src/process-runner.js";

const sink = { start: () => {} };
const child = (stdin: unknown = undefined, exited: Promise<number> = Promise.resolve(0)): RunChild =>
  ({ stdin, exited }) as unknown as RunChild;

function fakeFifo() {
  const calls: string[] = [];
  const fifo: FifoStdin = {
    readFd: 99,
    sink: { write: () => 1, end: () => 0 },
    closeReadEnd: () => { calls.push("closeReadEnd"); },
    abandon: () => { calls.push("abandon"); },
    readerExited: () => { calls.push("readerExited"); },
  };
  return { fifo, calls };
}

describe("which carrier a run gets", () => {
  test("the file serves a single write, with or without the FIFO declared", () => {
    expect(runStdinCarrier({ stdinFile: true, stdinInput: "prompt" })).toBe("file");
    expect(runStdinCarrier({ stdinFile: true, stdinFifo: true, stdinInput: "prompt" })).toBe("file");
  });

  test("the FIFO serves what the file cannot: a repeating block, and a sink with no input", () => {
    expect(runStdinCarrier({ stdinFile: true, stdinFifo: true, stdinInput: "n\n", stdinRepeats: true })).toBe("fifo");
    expect(runStdinCarrier({ stdinFile: true, stdinFifo: true, stdinInput: null, stdoutSink: sink })).toBe("fifo");
    expect(runStdinCarrier({ stdinFifo: true, stdinInput: "prompt" })).toBe("fifo");
  });

  // Review of the parity merge, round 2, finding 1.
  test("an input that a protocol sink delivers never rides the file: the FIFO carries it", () => {
    expect(runStdinCarrier({ stdinFile: true, stdinFifo: true, stdinInput: "prompt", stdoutSink: sink })).toBe("fifo");
  });

  // Finding 8: the answer was "pipe", which the spawn then refused.
  test("an input the file cannot carry is refused when no FIFO is declared", () => {
    expect(() => runStdinCarrier({ stdinFile: true, stdinInput: "n\n", stdinRepeats: true })).toThrow("cannot ride the file carrier");
    expect(() => runStdinCarrier({ stdinFile: true, stdinInput: "prompt", stdoutSink: sink })).toThrow("cannot hold back an input");
  });

  test("without either declaration the run keeps Bun's pipe, and a run with nothing to write has no stdin", () => {
    expect(runStdinCarrier({ stdinInput: "prompt" })).toBe("pipe");
    expect(runStdinCarrier({ stdinInput: null, stdoutSink: sink })).toBe("pipe");
    expect(runStdinCarrier({ stdinFile: true, stdinFifo: true, stdinInput: null })).toBe("ignore");
    expect(runStdinCarrier({})).toBe("ignore");
  });
});

describe("the spawn with its carrier", () => {
  test("the file carrier hands the child a regular file that holds the input, and the runner no writer", () => {
    let seen: { isFile: boolean; text: string } | undefined;
    const run = spawnWithRunStdin({ stdinFile: true, stdinFifo: true, stdinInput: "the prompt" }, (stdin) => {
      seen = { isFile: fstatSync(stdin as number).isFile(), text: readFileSync(stdin as number, "utf8") };
      return child(stdin);
    }, () => { throw new Error("no FIFO is opened for the file carrier"); });
    expect(seen).toEqual({ isFile: true, text: "the prompt" });
    expect(run.sink).toBeUndefined();
  });

  test("the FIFO carrier hands the child the read end, closes its own copy, and ends pending writes at the child's exit", async () => {
    const { fifo, calls } = fakeFifo();
    let handed: unknown;
    const run = spawnWithRunStdin({ stdinFifo: true, stdinInput: "prompt" }, (stdin) => { handed = stdin; return child(stdin); }, () => fifo);
    expect(handed).toBe(99);
    expect(run.sink).toBe(fifo.sink);
    await Bun.sleep(0);
    expect(calls).toEqual(["closeReadEnd", "readerExited"]);
    run.abandon();
    expect(calls.at(-1)).toBe("abandon");
  });

  test("a spawn that throws abandons the FIFO and the refusal propagates", () => {
    const { fifo, calls } = fakeFifo();
    expect(() => spawnWithRunStdin({ stdinFifo: true, stdinInput: "prompt" }, () => { throw new Error("spawn refused"); }, () => fifo))
      .toThrow("spawn refused");
    expect(calls).toEqual(["abandon"]);
  });

  test("Bun's pipe is the writer when neither carrier is declared", () => {
    const pipe = { write: () => 1, end: () => 0 };
    let handed: unknown;
    const run = spawnWithRunStdin({ stdinInput: "prompt" }, (stdin) => { handed = stdin; return child(pipe); });
    expect(handed).toBe("pipe");
    expect(run.sink).toBe(pipe as never);
    expect(spawnWithRunStdin({}, (stdin) => { handed = stdin; return child(); }).sink).toBeUndefined();
    expect(handed).toBe("ignore");
  });
});

describe("a real child under each carrier", () => {
  const kind = `if [ -p /dev/stdin ]; then echo fifo; elif [ -f /dev/stdin ]; then echo file; else echo other; fi; cat`;
  const options = { cwd: process.cwd(), env: { PATH: process.env.PATH ?? "" }, timeoutMs: 10_000 };

  test("both declared, one write: the child reads the prompt from a regular file", async () => {
    const result = await runCapturedCommand(["/bin/sh", "-c", kind], { ...options, stdinInput: "the prompt", stdinFile: true, stdinFifo: true });
    expect(result).toMatchObject({ exitCode: 0, stdout: "file\nthe prompt" });
  });

  test.skipIf(process.platform === "win32")("the FIFO alone: the child reads the prompt from a pipe", async () => {
    const result = await runCapturedCommand(["/bin/sh", "-c", kind], { ...options, stdinInput: "the prompt", stdinFifo: true });
    expect(result).toMatchObject({ exitCode: 0, stdout: "fifo\nthe prompt" });
  });

  // Finding 1: Cline's experiment run aborts in start() when its relay has
  // already failed. The file had given the child the prompt at the spawn.
  test.skipIf(process.platform === "win32")("a sink that aborts in start() keeps the prompt from the child", async () => {
    const seen = join(mkdtempSync(join(tmpdir(), "codemux-withheld-")), "seen");
    const run = runCapturedCommand(["/bin/sh", "-c", 'trap "" TERM; cat > "$0"', seen], { ...options, stdinInput: "the prompt", stdinFile: true, stdinFifo: true,
      stdoutSink: { start: (_write, _end, abort) => { setTimeout(abort, 300); }, push: () => {}, finish: () => "", keptBytes: () => 0 } });
    await expect(run).rejects.toThrow("protocol capture aborted");
    expect(existsSync(seen) ? readFileSync(seen, "utf8") : "").toBe("");
    rmSync(dirname(seen), { recursive: true, force: true });
  }, 60_000);

  test.skipIf(process.platform === "win32")("both declared and a sink that writes with no input: the sink's lines reach the child through the FIFO", async () => {
    let out = "";
    const result = await runCapturedCommand(["/bin/sh", "-c", kind], { ...options, stdinInput: null, stdinFile: true, stdinFifo: true,
      stdoutSink: {
        start: (write, end) => { write("from the sink\n"); end(); },
        push: (chunk) => { out += chunk; }, finish: () => out, keptBytes: () => out.length,
      } });
    expect(result).toMatchObject({ exitCode: 0, stdout: "fifo\nfrom the sink\n" });
  });
});
