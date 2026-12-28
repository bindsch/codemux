// The session child's stderr at the spawn (src/session/stderr-watch.ts): a
// stderr stop rule needs a pipe, and so does a codemux whose own stderr is
// a regular file. Both hold together, and one reader serves the pipe.
import { describe, expect, test } from "bun:test";
import { readSessionStderr, sessionStderrSpawnMode } from "../src/session/stderr-watch.js";

const streamOf = (...chunks: string[]): ReadableStream<Uint8Array> => new ReadableStream({
  start(controller) {
    for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
    controller.close();
  },
});

describe("how a session child gets its stderr", () => {
  const watch = (): void => {};
  test("no stop rule: inherited, or a pipe when codemux's stderr is a file", () => {
    expect(sessionStderrSpawnMode(undefined, () => "inherit")).toBe("inherit");
    expect(sessionStderrSpawnMode(undefined, () => "pipe")).toBe("pipe");
  });

  test("a stop rule: a pipe in both cases", () => {
    expect(sessionStderrSpawnMode(watch, () => "inherit")).toBe("pipe");
    expect(sessionStderrSpawnMode(watch, () => "pipe")).toBe("pipe");
  });
});

describe("the one reader of a piped session stderr", () => {
  const never = new Promise<void>(() => {});
  test("under a stop rule the stream is watched and the returned promise ends with it", async () => {
    const seen: string[] = [];
    const done = readSessionStderr({ stderr: streamOf("first\n", "second\n"), exited: never }, (added) => { seen.push(added); }, never);
    expect(done).toBeInstanceOf(Promise);
    await done;
    expect(seen.join("")).toBe("first\nsecond\n");
  });

  test("without a rule a piped stderr is copied and nothing waits for the copy", async () => {
    const stream = streamOf("copied\n");
    expect(readSessionStderr({ stderr: stream, exited: Promise.resolve(0) }, undefined, never)).toBeUndefined();
    // The copy holds the stream's one reader.
    expect(stream.locked).toBe(true);
  });

  test("an inherited stderr has no stream and gets no reader", () => {
    expect(readSessionStderr({ stderr: undefined, exited: Promise.resolve(0) }, undefined, never)).toBeUndefined();
  });
});
