/** `session --resume <id> --rebind-cwd` on Cursor. cursor-agent opens a
 * resumed chat only from chats/<md5 of the current directory>/<id>, so the
 * move is a copy codemux writes into the new directory's hash
 * (src/session/cursor-rebind.ts). The old chat directory is never written. */
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CURSOR_DRIVER_PROFILE } from "../src/session/cursor-driver.js";
import {
  copyCursorChat, cursorChatsDir, cursorConfigDirs, retargetCursorMeta, CURSOR_COPY_MOVE, CURSOR_STALE_SUFFIX,
} from "../src/session/cursor-rebind.js";
import { COPY_MOVE_AGENTS } from "../src/session/rebind-state.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/cursor-rebind-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const ID = "3e2a3c12-073a-4ea0-a156-1380981ade97";

/** A config directory holding the chat in the hash of `from`. */
function store(name: string, bytes = "store-one") {
  const dir = mkdtempSync(join(root, `${name}-`));
  const configDir = join(dir, ".cursor");
  const from = join(dir, "old"), to = join(dir, "new");
  mkdirSync(from); mkdirSync(to);
  const source = join(cursorChatsDir(configDir, from), ID);
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "store.db"), bytes);
  writeFileSync(join(source, "store.db-wal"), "wal");
  writeFileSync(join(source, "meta.json"), JSON.stringify({ schemaVersion: 1, hasConversation: true, cwd: from }));
  return { dir, configDir, from, to, source, target: join(cursorChatsDir(configDir, to), ID) };
}
const copy = (s: ReturnType<typeof store>, from = s.from, to = s.to) => copyCursorChat({ configDir: s.configDir, sessionId: ID, from, to });

describe("the chat directory", () => {
  test("is named by the md5 of the resolved working directory, as cursor-agent names it", () => {
    expect(cursorChatsDir("/c", "/work/dir")).toBe(join("/c", "chats", createHash("md5").update("/work/dir").digest("hex")));
    expect(cursorChatsDir("/c", "/work/dir/")).toBe(cursorChatsDir("/c", "/work/dir"));
  });
});

describe("copyCursorChat", () => {
  test("writes the store files and a meta record naming the new directory; the old chat is untouched", () => {
    const s = store("copy");
    expect(copy(s)).toBe("copied");
    expect(readFileSync(join(s.target, "store.db"), "utf8")).toBe("store-one");
    expect(readFileSync(join(s.target, "store.db-wal"), "utf8")).toBe("wal");
    expect(existsSync(join(s.target, "store.db-shm"))).toBe(false);
    expect(JSON.parse(readFileSync(join(s.target, "meta.json"), "utf8"))).toEqual({ schemaVersion: 1, hasConversation: true, cwd: s.to });
    expect(JSON.parse(readFileSync(join(s.source, "meta.json"), "utf8")).cwd).toBe(s.from);
    expect(readFileSync(join(s.source, "store.db"), "utf8")).toBe("store-one");
    // No temporary directory is left beside the copy.
    expect(readdirSync(cursorChatsDir(s.configDir, s.to))).toEqual([ID]);
  });

  test("a second call after an interrupted move finds the copy present", () => {
    const s = store("present");
    expect(copy(s)).toBe("copied");
    expect(copy(s)).toBe("present");
    expect(readdirSync(cursorChatsDir(s.configDir, s.to))).toEqual([ID]);
  });

  test("a config directory without the chat answers absent and creates nothing", () => {
    const s = store("absent");
    expect(copyCursorChat({ configDir: s.configDir, sessionId: ID, from: join(s.dir, "elsewhere"), to: s.to })).toBe("absent");
    expect(existsSync(cursorChatsDir(s.configDir, s.to))).toBe(false);
    expect(copyCursorChat({ configDir: join(s.dir, "no-such-config"), sessionId: ID, from: s.from, to: s.to })).toBe("absent");
  });

  test("a move back sets the older copy aside and never resumes it", () => {
    const s = store("back");
    expect(copy(s)).toBe("copied");
    // The session went on in the new directory.
    writeFileSync(join(s.target, "store.db"), "store-two");
    expect(copy(s, s.to, s.from)).toBe("copied");
    expect(readFileSync(join(s.source, "store.db"), "utf8")).toBe("store-two");
    const kept = readdirSync(cursorChatsDir(s.configDir, s.from)).filter((name) => name.startsWith(`${ID}${CURSOR_STALE_SUFFIX}`));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(cursorChatsDir(s.configDir, s.from), kept[0]!, "store.db"), "utf8")).toBe("store-one");
  });

  test("a store that is a link is not followed, and a foreign id is refused", () => {
    const s = store("link");
    rmSync(join(s.source, "store.db"));
    writeFileSync(join(s.dir, "outside.db"), "outside");
    symlinkSync(join(s.dir, "outside.db"), join(s.source, "store.db"));
    expect(() => copy(s)).toThrow();
    expect(existsSync(s.target)).toBe(false);
    expect(() => copyCursorChat({ configDir: s.configDir, sessionId: "../x", from: s.from, to: s.to })).toThrow("not a Cursor chat id");
  });

  test("a link at the chats directory is not written through", () => {
    const dir = mkdtempSync(join(root, "planted-"));
    const configDir = join(dir, ".cursor");
    const from = join(dir, "old"), to = join(dir, "new"), elsewhere = join(dir, "elsewhere");
    for (const made of [from, to, elsewhere, configDir]) mkdirSync(made);
    symlinkSync(elsewhere, join(configDir, "chats"));
    const source = join(elsewhere, createHash("md5").update(from).digest("hex"), ID);
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "store.db"), "x");
    expect(() => copyCursorChat({ configDir, sessionId: ID, from, to })).toThrow();
    expect(readdirSync(elsewhere)).toHaveLength(1);
  });
});

describe("the meta record", () => {
  test("keeps its other fields; a missing or cut record names the directory alone", () => {
    expect(JSON.parse(retargetCursorMeta('{"a":1,"cwd":"/old"}', "/new"))).toEqual({ a: 1, cwd: "/new" });
    expect(JSON.parse(retargetCursorMeta(null, "/new"))).toEqual({ cwd: "/new" });
    expect(JSON.parse(retargetCursorMeta('{"a":', "/new"))).toEqual({ cwd: "/new" });
  });
});

describe("the move", () => {
  test("looks in a hermetic session's private home, the named config directory, and the state root", () => {
    expect(cursorConfigDirs({ harnessHome: "/h/.cursor", sessionId: ID, environment: {} })).toEqual([
      `/h/.cursor/.codemux-hermetic/session-${ID}/.cursor`, "/h/.cursor/.cursor", "/h/.cursor"]);
    expect(cursorConfigDirs({ harnessHome: "/h/.cursor", environment: { CURSOR_CONFIG_DIR: "/named" } })).toContain("/named");
    expect(cursorConfigDirs({ harnessHome: "/h/.cursor", environment: { XDG_CONFIG_HOME: "/xdg" } })).toContain("/xdg/cursor");
    expect(cursorConfigDirs({ harnessHome: "/h/.cursor", callerHome: "/caller" })).toEqual(["/caller/.cursor"]);
  });

  test("the profile carries the copy move, under the session's own id", async () => {
    expect(CURSOR_DRIVER_PROFILE.copyMove).toBe(CURSOR_COPY_MOVE);
    expect(COPY_MOVE_AGENTS.has("cursor")).toBe(true);
    const s = store("profile");
    const id = await CURSOR_COPY_MOVE.copy(() => Promise.resolve(null), { sessionId: ID, cwd: s.to, harnessHome: s.configDir, from: s.from });
    expect(id).toBe(ID);
    expect(existsSync(join(s.target, "store.db"))).toBe(true);
    expect(() => CURSOR_COPY_MOVE.copy(() => Promise.resolve(null), { sessionId: ID, cwd: s.to, harnessHome: s.configDir, from: join(s.dir, "nowhere") }))
      .toThrow(/no Cursor chat store/);
    expect(() => CURSOR_COPY_MOVE.copy(() => Promise.resolve(null), { sessionId: ID, cwd: s.to, harnessHome: s.configDir, from: null })).toThrow(/was not recorded/);
  });
});
