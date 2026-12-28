// Review of the 2.3.1 merge, finding 5: both copies of a session child's
// stderr ignored the return value of the write to codemux's stderr. On a
// pipe whose reader is behind, that write returns false and queues the
// chunk in memory (200 MiB written, 458 MiB resident, measured on Bun
// 2026-12-27), and the copy kept reading the child. The copy now waits
// for the drain before it reads the next chunk.
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forwardSessionStderr, stderrDrainWait, STDERR_TAIL_BYTES, type DrainSource } from "../src/session/stderr-forward.js";
import { passStderrThrough } from "../src/session/stderr-watch.js";

const never = new Promise<void>(() => {});
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

/** A source that counts how many chunks the copy has asked for. */
function counted(chunks: number): { stream: ReadableStream<Uint8Array>; pulled: () => number } {
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled === chunks) { controller.close(); return; }
      pulled++;
      controller.enqueue(new Uint8Array([64 + pulled]));
    },
  }, { highWaterMark: 0 });
  return { stream, pulled: () => pulled };
}

/** A stand-in for codemux's stderr. */
class Target extends EventEmitter implements DrainSource {
  writable = true;
  listeners3 = (): number => this.listenerCount("drain") + this.listenerCount("close") + this.listenerCount("error");
}

/** A promise that counts the listeners it gets. */
function countedPromise(): { promise: Promise<void>; resolve: () => void; listeners: () => number } {
  let resolve!: () => void;
  let listeners = 0;
  const promise = new Promise<void>((settle) => { resolve = settle; });
  const then = promise.then.bind(promise);
  promise.then = ((...args: Parameters<typeof then>) => { listeners++; return then(...args); }) as typeof promise.then;
  return { promise, resolve, listeners: () => listeners };
}

describe("a session stderr copy under backpressure", () => {
  for (const copy of ["watched", "unwatched"] as const) {
    test(`the ${copy} copy reads no further chunk until codemux's stderr drained`, async () => {
      const source = counted(3);
      const target = new Target();
      const written: number[] = [];
      const watched: string[] = [];
      const write = (bytes: Uint8Array): boolean => { written.push(bytes[0]!); return false; };
      const done = copy === "watched"
        ? passStderrThrough(source.stream, (added) => { watched.push(added); }, never, write, stderrDrainWait(never, never, target))
        : forwardSessionStderr(source.stream, never, write, 5, target);
      await tick();
      // One chunk written and shown to the rule; the second is not read yet.
      expect(written).toEqual([65]);
      if (copy === "watched") expect(watched).toEqual(["A"]);
      expect(source.pulled()).toBe(1);
      target.emit("drain");
      await tick();
      expect(written).toEqual([65, 66]);
      expect(source.pulled()).toBe(2);
      target.emit("drain");
      await tick();
      target.emit("drain");
      await done;
      expect(written).toEqual([65, 66, 67]);
    });
  }

  test("a write that was taken at once does not wait", async () => {
    const source = counted(3);
    const written: number[] = [];
    let waits = 0;
    await passStderrThrough(source.stream, () => {}, never, (bytes) => { written.push(bytes[0]!); return true; },
      async () => { waits++; });
    expect(written).toEqual([65, 66, 67]);
    expect(waits).toBe(0);
  });

  test("after the child's exit the rest of its pipe is passed on although nothing drains", async () => {
    const source = counted(3);
    const written: number[] = [];
    const exit = countedPromise();
    const done = forwardSessionStderr(source.stream, exit.promise, (bytes) => { written.push(bytes[0]!); return false; }, 1_000, new Target());
    await tick();
    expect(written).toEqual([65]);
    exit.resolve();
    await done;
    expect(written).toEqual([65, 66, 67]);
  });

  test("what is passed on after the exit is bounded, and the give-up ends the wait", async () => {
    const target = new Target();
    const exit = countedPromise();
    const giveUp = countedPromise();
    const wait = stderrDrainWait(exit.promise, giveUp.promise, target);
    exit.resolve();
    await tick();
    await wait(STDERR_TAIL_BYTES);
    let ended = false;
    const blocked = wait(1).then(() => { ended = true; });
    await tick();
    expect(ended).toBe(false);
    giveUp.resolve();
    await blocked;
    await wait(1); // and no later write waits
    expect(target.listeners3()).toBe(0);
  });

  test("a stderr that drains, closes or fails ends the wait; many waits add no listener that stays", async () => {
    const target = new Target();
    const exit = countedPromise();
    const giveUp = countedPromise();
    const wait = stderrDrainWait(exit.promise, giveUp.promise, target);
    for (const event of ["drain", "close", "error", "drain", "drain"]) {
      let ended = false;
      const waiting = wait(1).then(() => { ended = true; });
      await tick();
      expect(ended).toBe(false);
      target.emit(event, new Error("EPIPE"));
      await waiting;
      expect(target.listeners3()).toBe(0);
    }
    expect([exit.listeners(), giveUp.listeners()]).toEqual([1, 1]);
    // After a failed write (EPIPE) every later write returns false and nothing drains.
    target.writable = false;
    await wait(1);
  });
});

// The same against a real pipe: a process whose stderr this test reads late,
// or not at all, copies the stderr of a child that writes 4 MiB.
const BYTES = 4 * 1024 * 1024;
const COPIER = `
  import { readSessionStderr } from ${JSON.stringify(join(import.meta.dir, "../src/session/stderr-watch.ts"))};
  const child = Bun.spawn(["/bin/sh", "-c", "head -c ${BYTES} /dev/zero >&2"], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const copied = readSessionStderr(child, process.env.WATCH === "1" ? () => {} : undefined, new Promise(() => {}));
  await child.exited;
  await Bun.write(process.env.MARKER, "exited");
  await copied;
`;

describe("a session stderr copy onto a real pipe", () => {
  /** The copier's stderr goes to a shell reader, because Bun reads a
   * child's piped stderr ahead of its consumer. */
  async function piped(watch: string, reader: string): Promise<{ out: string; exited: boolean }> {
    const root = mkdtempSync(join(tmpdir(), "codemux-stderr-pipe-"));
    try {
      const marker = join(root, "exited");
      const shell = Bun.spawn(["/bin/sh", "-c", `"$BUN" -e "$COPIER" 2>&1 >/dev/null | { ${reader}; }`], {
        stdin: "ignore", stdout: "pipe", stderr: "inherit",
        env: { ...process.env, BUN: process.execPath, COPIER, WATCH: watch, MARKER: marker },
      });
      const out = (await new Response(shell.stdout).text()).replace(/\s+/g, " ").trim();
      await shell.exited;
      return { out, exited: existsSync(marker) };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  for (const watch of ["1", "0"]) {
    const name = watch === "1" ? "watched" : "unwatched";

    test(`${name}: the child blocks while codemux's stderr is not read, and every byte arrives once it is`, async () => {
      const { out, exited } = await piped(watch, 'sleep 2; if [ -e "$MARKER" ]; then echo early; else echo blocked; fi; wc -c');
      expect(out).toBe(`blocked ${BYTES}`);
      expect(exited).toBe(true);
    }, 30_000);

    test(`${name}: a stderr whose reader is gone does not block the child`, async () => {
      // The reader closes its end and waits for the child's exit, 20 s at most.
      const { out } = await piped(watch, 'exec 0<&-; i=0; while [ ! -e "$MARKER" ] && [ $i -lt 200 ]; do sleep 0.1; i=$((i+1)); done; [ -e "$MARKER" ] && echo finished');
      expect(out).toBe("finished");
    }, 30_000);
  }
});
