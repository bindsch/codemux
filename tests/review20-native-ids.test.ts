/** Review 20, lane S2, finding 4: `writeNativeSession()` renamed an
 * unreadable native-session file away on an unrelated session's write and
 * left no trace, so a later resume of a moved session read "never moved".
 * Fixture files only. */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { forgetNativeSession, readNativeSession, writeNativeSession } from "../src/session/registry/native-ids.js";
import { nativeIds, nativeIdsFile, seedNativeIds } from "./helpers/session-registry.js";

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review20-native-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const dir = (path: string): string => { mkdirSync(path, { recursive: true }); return path; };

describe("finding 4: an unreadable native-session file keeps refusing the resumes it may have held", () => {
  let count = 0;
  const registry = (): string => join(dir(join(root, `native-${count += 1}`)), "live-sessions.json");
  const sessions = ["moved", "other", "fresh"].map((id) => ({ id }));
  const renamed = (path: string): string[] => readdirSync(dirname(path)).filter((name) => name.startsWith("session-native-ids.json.corrupt-"));

  test.each([["not JSON", "{not json"], ["another shape", '{"sessions":[]}']])("a file that is %s still refuses a moved session after an unrelated new session", (_name, text) => {
    const path = registry();
    writeFileSync(nativeIdsFile(path), text);
    expect(readNativeSession(path, "moved").ok).toBe(false);
    // A new session of a harness with entries starts: the write succeeds.
    expect(forgetNativeSession(path, { id: "fresh", agent: "goose" }, sessions)).toBeNull();
    // The unreadable file is kept under its new name, byte for byte.
    expect(renamed(path)).toHaveLength(1);
    expect(readFileSync(join(dirname(path), renamed(path)[0]!), "utf8")).toBe(text);
    // The sessions the registry held are still refused, with the recovery step.
    for (const id of ["moved", "other"]) {
      const read = readNativeSession(path, id);
      expect(read.ok).toBe(false);
      const message = read.ok ? "" : read.error;
      expect(message).toContain(renamed(path)[0]!);
      expect(message).toContain(`remove ${id} from "unrecovered.sessions"`);
      expect(message).toContain("docs/sessions.md");
    }
    // The new session itself never had an entry in the old file.
    expect(readNativeSession(path, "fresh")).toEqual({ ok: true, entry: null });
    // A session the registry never held is not listed.
    expect(readNativeSession(path, "absent")).toEqual({ ok: true, entry: null });
    const file = JSON.parse(readFileSync(nativeIdsFile(path), "utf8")) as { unrecovered: { files: string[]; sessions: string[] } };
    expect(file.unrecovered).toEqual({ files: renamed(path), sessions: ["moved", "other"] });
  });

  test("recovery: a restored entry, a removed id, a new session under the id, or a dropped session ends the refusal", () => {
    const path = registry();
    writeFileSync(nativeIdsFile(path), "{not json");
    expect(forgetNativeSession(path, { id: "fresh", agent: "pi" }, [...sessions, { id: "third" }, { id: "gone" }])).toBeNull();
    const live = new Set(["moved", "other", "fresh", "third"]);
    // Restored by a write of the session's entry (the operator's edit has the same effect).
    expect(writeNativeSession(path, "moved", { cwd: "/a", native_id: "n-1" }, live)).toBeNull();
    expect(readNativeSession(path, "moved")).toEqual({ ok: true, entry: { cwd: "/a", native_id: "n-1" } });
    expect(readNativeSession(path, "other").ok).toBe(false);
    // The operator removes an id from the list: that session resumes under its first id.
    const edited = JSON.parse(readFileSync(nativeIdsFile(path), "utf8")) as { unrecovered: { sessions: string[] } };
    edited.unrecovered.sessions = edited.unrecovered.sessions.filter((id) => id !== "other");
    writeFileSync(nativeIdsFile(path), JSON.stringify(edited));
    expect(readNativeSession(path, "other")).toEqual({ ok: true, entry: null });
    // A new session under a listed id replaces the old one.
    expect(readNativeSession(path, "third").ok).toBe(false);
    expect(forgetNativeSession(path, { id: "third", agent: "droid" }, [...live].map((id) => ({ id })))).toBeNull();
    expect(readNativeSession(path, "third")).toEqual({ ok: true, entry: null });
    // "gone" left the registry: the last listed id is dropped with it, and so is the record.
    expect(JSON.parse(readFileSync(nativeIdsFile(path), "utf8"))).not.toHaveProperty("unrecovered");
    expect(nativeIds(path)).toEqual({ moved: { cwd: "/a", native_id: "n-1" } });
  });

  test("a record of lost entries that cannot be read makes the file unreadable, not empty", () => {
    const path = registry();
    seedNativeIds(path, { moved: { cwd: "/a" } });
    const file = JSON.parse(readFileSync(nativeIdsFile(path), "utf8")) as Record<string, unknown>;
    writeFileSync(nativeIdsFile(path), JSON.stringify({ ...file, unrecovered: { files: "x", sessions: 1 } }));
    expect(readNativeSession(path, "other").ok).toBe(false);
    expect(forgetNativeSession(path, { id: "fresh", agent: "qwen" }, sessions)).toBeNull();
    expect(readNativeSession(path, "moved").ok).toBe(false);
    expect(readNativeSession(path, "fresh")).toEqual({ ok: true, entry: null });
  });

  test("a second unreadable file adds to the record, and a registry with no other session leaves no file", () => {
    const path = registry();
    writeFileSync(nativeIdsFile(path), "{not json");
    expect(forgetNativeSession(path, { id: "fresh", agent: "goose" }, sessions)).toBeNull();
    writeFileSync(nativeIdsFile(path), "again not json");
    expect(forgetNativeSession(path, { id: "fresh", agent: "goose" }, [{ id: "fresh" }, { id: "late" }])).toBeNull();
    expect(readNativeSession(path, "late").ok).toBe(false);
    const alone = registry();
    writeFileSync(nativeIdsFile(alone), "{not json");
    expect(forgetNativeSession(alone, { id: "fresh", agent: "goose" }, [{ id: "fresh" }])).toBeNull();
    expect(existsSync(nativeIdsFile(alone))).toBe(false);
    expect(renamed(alone)).toHaveLength(1);
  });
});
