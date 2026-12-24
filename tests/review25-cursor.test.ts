/** Review 25, Cursor: an interrupted-move check that read only store.db
 * (src/session/cursor-rebind.ts), and a spend reading whose stamp was
 * taken after the read (src/adapters/cursor-spend.ts). Local files only. */
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CursorSpendMonitor } from "../src/adapters/cursor-spend.js";
import type { CursorChatRecord } from "../src/cursor-chat-record.js";
import { copyCursorChat, cursorChatsDir } from "../src/session/cursor-rebind.js";
import { cursorStateBlob, cursorStateRoot, cursorSystemBlob, writeCursorChat } from "./helpers/cursor-chat.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review25-cursor-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const cleanup: string[] = [];
afterEach(() => { for (const directory of cleanup.splice(0)) rmSync(directory, { recursive: true, force: true }); });
const ID = "3e2a3c12-073a-4ea0-a156-1380981ade97";

function chat(name: string) {
  const dir = mkdtempSync(join(root, `${name}-`));
  const configDir = join(dir, ".cursor");
  const from = join(dir, "old"), to = join(dir, "new");
  mkdirSync(from); mkdirSync(to);
  const source = join(cursorChatsDir(configDir, from), ID);
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "store.db"), "database");
  writeFileSync(join(source, "store.db-wal"), "wal-one");
  writeFileSync(join(source, "meta.json"), JSON.stringify({ cwd: from }));
  return { configDir, from, to, source, target: join(cursorChatsDir(configDir, to), ID) };
}
const copy = (s: ReturnType<typeof chat>) => copyCursorChat({ configDir: s.configDir, sessionId: ID, from: s.from, to: s.to });

test("review 25: a target with the same store.db and an older write-ahead log is copied again, not found present", () => {
  const s = chat("wal");
  expect(copy(s)).toBe("copied");
  expect(copy(s)).toBe("present");
  // New turns land in the log alone until a checkpoint.
  writeFileSync(join(s.source, "store.db-wal"), "wal-two-with-a-new-turn");
  expect(copy(s)).toBe("copied");
  expect(readFileSync(join(s.target, "store.db-wal"), "utf8")).toBe("wal-two-with-a-new-turn");
  expect(copy(s)).toBe("present");
});

test("review 25: a store file that only one side holds is a difference", () => {
  const s = chat("shm");
  expect(copy(s)).toBe("copied");
  writeFileSync(join(s.source, "store.db-shm"), "index");
  expect(copy(s)).toBe("copied");
  expect(readFileSync(join(s.target, "store.db-shm"), "utf8")).toBe("index");
  rmSync(join(s.source, "store.db-wal"));
  expect(copy(s)).toBe("copied");
  expect(() => readFileSync(join(s.target, "store.db-wal"))).toThrow();
  expect(copy(s)).toBe("present");
});

test("review 25: a request Cursor records right after a spend reading is read by the next one", () => {
  const CHAT = "64011d76-2d5b-4683-aa45-c7ff1cc7fb27";
  const state = cursorStateRoot(CHAT, [cursorSystemBlob("gpt-6-sol"), cursorStateBlob(4000)]);
  cleanup.push(state);
  const sink = new CursorSpendMonitor(0.05, "gpt-6-sol", "prompt", state, 3_600_000);
  let stops = 0;
  sink.start(() => {}, () => {}, () => {}, "/work", () => { stops += 1; });
  try {
    sink.push(`${JSON.stringify({ type: "system", subtype: "init", session_id: CHAT })}\n`);
    // The first reading sees one request. Cursor writes the second one
    // after the record was read and before the reading returns.
    const read = sink.read.bind(sink);
    let wrote = false;
    sink.read = (): CursorChatRecord | null => {
      const record = read();
      if (!wrote && record !== null) { wrote = true; writeCursorChat(state, CHAT, [cursorStateBlob(30000)], true); }
      return record;
    };
    sink.poll();
    expect(wrote).toBe(true);
    expect(sink.stopped).toBeNull();
    // Before the fix the stamp taken after the read marked the second request as read.
    sink.poll();
    expect(sink.stopped).toBe("budget-limit");
    expect(stops).toBe(1);
  } finally {
    sink.finish();
  }
});
