// Review round 1 of release 2.3.0, the session's stderr under a stop rule
// (src/session/stderr-watch.ts):
// - correctness 2: the reader was canceled when the session settled, so
//   what the harness wrote to stderr right before it exited could be lost;
// - edges 3: after a watcher or write failure the read loop ended, the
//   pipe was no longer drained, and a child that kept writing blocked.
// Every byte now reaches codemux's stderr, the read runs to the stream's
// end under the end path's give-up, and `settled` waits for it.
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionProcess } from "../src/session/process.js";
import { passStderrThrough, sessionStderrStop } from "../src/session/stderr-watch.js";
import { registerNoLeakedSignals } from "./helpers/signal-listeners.js";

registerNoLeakedSignals();

const root = mkdtempSync(join(tmpdir(), "codemux-session-stderr-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const never = new Promise<void>(() => {});

/** A stream the test feeds; `close` ends it. */
function fed(): { stream: ReadableStream<Uint8Array>; push: (text: string) => void; close: () => void; canceled: () => boolean } {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let canceled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(c) { controller = c; },
    cancel() { canceled = true; },
  });
  return { stream, push: (text) => controller.enqueue(encode(text)), close: () => controller.close(), canceled: () => canceled };
}

/** Run `body` with codemux's own stderr collected instead of printed. */
async function withOwnStderr<T>(body: (written: () => string) => Promise<T>): Promise<T> {
  let written = "";
  const spy = spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
    written += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    return true;
  }) as typeof process.stderr.write);
  try { return await body(() => written); } finally { spy.mockRestore(); }
}

describe("passStderrThrough", () => {
  test("everything up to the stream's end is written and watched, in order", async () => {
    const source = fed();
    const written: string[] = [];
    const watched: string[] = [];
    const done = passStderrThrough(source.stream, (added) => { watched.push(added); }, never,
      (bytes) => { written.push(new TextDecoder().decode(bytes)); });
    source.push("first\n");
    source.push("second\n");
    source.push("last words before the exit\n");
    source.close();
    await done;
    expect(written.join("")).toBe("first\nsecond\nlast words before the exit\n");
    expect(watched.join("")).toBe(written.join(""));
  });

  test("a watcher that throws is not called again; the stream is still drained and written", async () => {
    await withOwnStderr(async (own) => {
      const source = fed();
      const written: string[] = [];
      let calls = 0;
      const done = passStderrThrough(source.stream, () => { calls += 1; throw new Error("rule failed"); }, never,
        (bytes) => { written.push(new TextDecoder().decode(bytes)); });
      for (const text of ["a\n", "b\n", "c\n"]) source.push(text);
      source.close();
      await done;
      expect(calls).toBe(1);
      expect(written).toEqual(["a\n", "b\n", "c\n"]);
      // The failure is reported once.
      expect(own().split("rule failed").length).toBe(2);
      expect(own()).toContain("stderr stop rule");
    });
  });

  test("a write that throws does not end the read: later chunks are still read, tried and watched", async () => {
    await withOwnStderr(async (own) => {
      const source = fed();
      const attempts: string[] = [];
      const watched: string[] = [];
      const done = passStderrThrough(source.stream, (added) => { watched.push(added); }, never, (bytes) => {
        const text = new TextDecoder().decode(bytes);
        attempts.push(text);
        if (text !== "c\n") throw new Error("EAGAIN");
      });
      for (const text of ["a\n", "b\n", "c\n"]) source.push(text);
      source.close();
      await done;
      expect(attempts).toEqual(["a\n", "b\n", "c\n"]);
      expect(watched).toEqual(["a\n", "b\n", "c\n"]);
      expect(own().split("EAGAIN").length).toBe(2);
    });
  });

  test("a stream that never ends is given up when the end path's bound settles, not before", async () => {
    const source = fed();
    const written: string[] = [];
    let giveUp!: () => void;
    const bound = new Promise<void>((resolve) => { giveUp = resolve; });
    let ended = false;
    const done = passStderrThrough(source.stream, () => {}, bound, (bytes) => { written.push(new TextDecoder().decode(bytes)); })
      .then(() => { ended = true; });
    source.push("held open\n");
    await Bun.sleep(50);
    expect(ended).toBe(false);
    expect(written).toEqual(["held open\n"]);
    giveUp();
    await done;
    expect(source.canceled()).toBe(true);
  });

  test("the session hook shows the rule lines, also one split across pieces, and stops once", () => {
    const reasons: string[] = [];
    const hook = sessionStderrStop((stderr) => (/^stop-now$/m.test(stderr) ? "the reason" : null), (reason) => { reasons.push(reason); });
    hook.onStderr!("warning\nstop-");
    expect(reasons).toEqual([]);
    hook.onStderr!("now\n");
    hook.onStderr!("stop-now\n");
    expect(reasons).toEqual(["the reason"]);
    expect(sessionStderrStop(undefined, () => {})).toEqual({});
  });
});

describe("a session child's piped stderr", () => {
  function session(script: string, onStderr: (added: string) => void) {
    const lines: string[] = [];
    const proc = new SessionProcess({
      command: ["/bin/sh", "-c", script],
      cwd: root,
      env: { PATH: "/usr/bin:/bin" },
      onLine: (line) => { lines.push(line); },
      onFatal: () => {},
      onStderr,
      graceMs: 500,
    });
    return { proc, lines };
  }

  test("what the harness writes last, right before it exits, has been passed through when the session settles", async () => {
    await withOwnStderr(async (own) => {
      for (let round = 0; round < 5; round++) {
        const before = own().length;
        let watched = "";
        const { proc } = session(
          'i=0; while [ $i -lt 400 ]; do echo "diagnostic $i" >&2; i=$((i+1)); done; echo "fatal: the last line" >&2',
          (added) => { watched += added; }
        );
        await proc.settled;
        // Read at the moment `settled` resolves: a caller may exit right after.
        const passed = own().slice(before);
        expect(passed.split("\n").length).toBe(402);
        expect(passed.endsWith("fatal: the last line\n")).toBe(true);
        expect(watched).toBe(passed);
      }
    });
  }, 60_000);

  test("a failing watcher does not block a child that keeps writing to stderr", async () => {
    await withOwnStderr(async (own) => {
      // 1 MiB to stderr, far past the pipe's buffer, then one stdout line.
      const { proc, lines } = session(
        "head -c 1048576 /dev/zero | tr '\\0' 'x' >&2; echo finished",
        () => { throw new Error("rule failed"); }
      );
      await proc.settled;
      expect(lines).toEqual(["finished"]);
      // codemux reports the failing rule once, in one line of its own.
      expect(own().replace(/codemux: [^\n]*\n/, "").split("x").length - 1).toBe(1_048_576);
      expect(own()).toContain("rule failed");
    });
  }, 60_000);
});
