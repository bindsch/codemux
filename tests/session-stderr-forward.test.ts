import { expect, spyOn, test } from "bun:test";
import { forwardSessionStderr, sessionStderrMode } from "../src/session/stderr-forward.js";
import { buildCursorSessionCommand, cursorSessionAutonomyFlags } from "../src/session/cursor-session.js";

const bytes = (text: string) => new TextEncoder().encode(text);
const collect = () => {
  const chunks: string[] = [];
  return { chunks, write: (chunk: Uint8Array) => { chunks.push(new TextDecoder().decode(chunk)); } };
};

test("a session child inherits stderr unless codemux's own stderr is a regular file", () => {
  expect(sessionStderrMode(() => ({ isFile: () => true }))).toBe("pipe");
  expect(sessionStderrMode(() => ({ isFile: () => false }))).toBe("inherit");
  // A descriptor that cannot be inspected keeps the old behavior.
  expect(sessionStderrMode(() => { throw new Error("EBADF"); })).toBe("inherit");
});

test("a piped stderr is copied through until it ends", async () => {
  const sink = collect();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(bytes("expired ")); controller.enqueue(bytes("login\n")); controller.close(); },
  });
  await forwardSessionStderr(stream, new Promise(() => {}), sink.write);
  expect(sink.chunks.join("")).toBe("expired login\n");
});

test("a descendant that keeps the pipe open does not outlive the child by more than the drain", async () => {
  const sink = collect();
  let canceled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(bytes("partial")); },
    cancel() { canceled = true; },
  });
  const started = Date.now();
  await forwardSessionStderr(stream, Promise.resolve(), sink.write, 20);
  expect(canceled).toBe(true);
  expect(sink.chunks).toEqual(["partial"]);
  expect(Date.now() - started).toBeLessThan(2000);
});

test("an inherited stderr, which is no stream, needs no copy", async () => {
  const sink = collect();
  for (const inherited of [undefined, null, 2]) await forwardSessionStderr(inherited, Promise.resolve(), sink.write);
  expect(sink.chunks).toEqual([]);
});

test("a read error or a rejected exit ends the copy without throwing", async () => {
  const sink = collect();
  const failing = new ReadableStream<Uint8Array>({ pull() { throw new Error("EIO"); } });
  await forwardSessionStderr(failing, Promise.reject(new Error("spawn failed")), sink.write, 5);
  expect(sink.chunks).toEqual([]);
});

test("without a write function the copy goes to codemux's own stderr", async () => {
  const write = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes("harness warning\n")); controller.close(); } });
    await forwardSessionStderr(stream, new Promise(() => {}));
    expect(write.mock.calls.map(([chunk]) => new TextDecoder().decode(chunk as Uint8Array))).toEqual(["harness warning\n"]);
  } finally {
    write.mockRestore();
  }
});

test("a pipe whose cancel fails after the child exits still ends the copy without a rejection", async () => {
  const sink = collect();
  let cancels = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(bytes("partial")); },
    cancel() { cancels += 1; throw new Error("EBADF"); },
  });
  await forwardSessionStderr(stream, Promise.resolve(), sink.write, 5);
  expect(cancels).toBe(1);
  expect(sink.chunks).toEqual(["partial"]);
});

// Seen live on 2026-12-09: with these two changes a strict Cursor session turn answers OK.
test("a sandboxed Cursor session turn turns Cursor's own sandbox off, as the run path does", () => {
  const id = "a7bf70c7-eee1-48bb-92ab-7a1b6e269899";
  expect(buildCursorSessionCommand({ autonomy: "read-only", sessionId: id, startSession: true, sandboxed: true }))
    .toEqual(["cursor-agent", "--print", "--output-format", "stream-json", "--trust", "--sandbox", "disabled", "--new-session-id", id, ...cursorSessionAutonomyFlags("read-only")]);
  expect(buildCursorSessionCommand({ autonomy: "read-only", sessionId: id, startSession: false }))
    .toEqual(["cursor-agent", "--print", "--output-format", "stream-json", "--trust", "--resume", id, ...cursorSessionAutonomyFlags("read-only")]);
});
