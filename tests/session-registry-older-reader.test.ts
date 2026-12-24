/** An older codemux that shares the registry file must keep reading it.
 * Its reader rejects a record with a key it does not know, and a start
 * then backs the file up and writes an empty registry: on 2026-12-11 a
 * record with a `native_id` key cost a shared host 78 session records.
 * The record shape is therefore frozen at the one codemux 2.2.0 reads
 * (tests/helpers/registry-reader-2-2-0.ts is that release's reader), and
 * what a `--rebind-cwd` copy move records lives in a file beside the
 * registry (src/session/registry/native-ids.ts). */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { PROVIDER_NET_SESSION } from "../src/provider-net-env.js";
import { updateRegistry } from "../src/session/registry/mutations.js";
import { readNativeSession, writeNativeSession } from "../src/session/registry/native-ids.js";
import { claimForResume, readRegistry, recordSessionEnd, recordSessionStart, touchSession } from "../src/session/registry.js";
import { reader220Accepts } from "./helpers/registry-reader-2-2-0.js";
import { craftEntry, makeRoot, nativeIds, nativeIdsFile, newRecord, probe, registryIn, seedNativeIds, seedRegistry } from "./helpers/session-registry.js";

afterEach(() => { PROVIDER_NET_SESSION.on = false; });

const raw = (path: string): { sessions: Array<Record<string, unknown>> } => JSON.parse(readFileSync(path, "utf8"));
const goose = { agent: "goose", harnessHome: "/h" } as const;
/** The write the turn driver makes once the harness has copied the session. */
const recordCopy = (path: string, id: string, nativeId: string, cwd: string) =>
  updateRegistry(path, (file) => writeNativeSession(path, id, { native_id: nativeId, cwd }, new Set(file.sessions.map((entry) => entry.id))) ?? false, "fail");

describe("the registry a move leaves is one codemux 2.2.0 reads", () => {
  test("claim, copy, start record, touch, end, and a later resume add no record key", () => {
    const path = registryIn(makeRoot());
    PROVIDER_NET_SESSION.on = true;
    // Every optional record key a start can write.
    const flags = { id: "s-1", agent: "goose", harness_home: "/h", sandboxed: true, sandbox_no_net: true, sandbox_strict: true,
      sandbox_login_store: false, sandbox_no_login_store: true, caller_owned_home: true } as const;
    expect(recordSessionStart(path, newRecord({ ...flags, cwd: "/old" })).ok).toBe(true);
    PROVIDER_NET_SESSION.on = false;
    expect(recordSessionEnd(path, "s-1").ok).toBe(true);
    const moved = probe({ ...goose, cwd: "/new", rebindCwd: true, callerOwnedHome: true, sandboxed: true, sandboxNoNet: true, sandboxStrict: true, sandboxNoLoginStore: true });
    const claimed = claimForResume(path, "s-1", moved);
    expect(claimed).toMatchObject({ outcome: "ok", native: { id: null, movePending: true } });
    expect(reader220Accepts(raw(path))).toBe(true);
    expect(recordCopy(path, "s-1", "20261211_10", "/new").ok).toBe(true);
    expect(recordSessionStart(path, newRecord({ ...flags, cwd: "/new" })).ok).toBe(true);
    expect(touchSession(path, "s-1").ok).toBe(true);
    expect(recordSessionEnd(path, "s-1").ok).toBe(true);
    expect(reader220Accepts(raw(path))).toBe(true);
    expect(raw(path).sessions[0]!["sandbox_provider_net"]).toBe(true);
    expect(nativeIds(path)).toEqual({ "s-1": { native_id: "20261211_10", cwd: "/new" } });
    // The next resume in the new directory, without the flag, gets the copy's id and moves nothing.
    const later = claimForResume(path, "s-1", { ...moved, rebindCwd: false });
    expect(later).toMatchObject({ outcome: "ok", native: { id: "20261211_10", movePending: false } });
    expect(reader220Accepts(raw(path))).toBe(true);
  });

  test("a move the harness never made stays pending for the next resume, and a second move starts from the copy", () => {
    const path = registryIn(makeRoot());
    seedRegistry(path, [craftEntry({ id: "s-1", agent: "goose", cwd: "/old", harness_home: "/h" })]);
    expect(claimForResume(path, "s-1", probe({ ...goose, cwd: "/new", rebindCwd: true }))).toMatchObject({ native: { id: null, movePending: true } });
    expect(recordSessionEnd(path, "s-1").ok).toBe(true);
    expect(claimForResume(path, "s-1", probe({ ...goose, cwd: "/new" }))).toMatchObject({ native: { id: null, movePending: true } });
    expect(recordCopy(path, "s-1", "n-2", "/new").ok).toBe(true);
    expect(recordSessionEnd(path, "s-1").ok).toBe(true);
    expect(claimForResume(path, "s-1", probe({ ...goose, cwd: "/third", rebindCwd: true }))).toMatchObject({ native: { id: "n-2", movePending: true } });
    expect(nativeIds(path)).toEqual({ "s-1": { native_id: "n-2", cwd: "/new" } });
  });

  test("a claim whose registry write was lost leaves no pending move", () => {
    // The native-session file got the old directory; the record never got the new one.
    const path = registryIn(makeRoot());
    seedRegistry(path, [craftEntry({ id: "s-1", agent: "goose", cwd: "/old", harness_home: "/h" })]);
    seedNativeIds(path, { "s-1": { cwd: "/old" } });
    expect(claimForResume(path, "s-1", probe({ ...goose, cwd: "/old" }))).toMatchObject({ outcome: "ok", native: { id: null, movePending: false } });
  });

  test("record keys an unreleased build wrote are read and dropped by the next write", () => {
    const path = registryIn(makeRoot());
    seedRegistry(path, [{ ...craftEntry({ id: "s-1" }), native_id: "20261211_10", native_move_pending: true } as never, craftEntry({ id: "s-2" })]);
    expect(reader220Accepts(raw(path))).toBe(false);
    expect(readRegistry(path).outcome).toBe("ok");
    expect(touchSession(path, "s-2").ok).toBe(true);
    expect(raw(path).sessions.map((entry) => entry["id"])).toEqual(["s-1", "s-2"]);
    expect(reader220Accepts(raw(path))).toBe(true);
    // Any other unknown key is still a corrupt registry.
    seedRegistry(path, [{ ...craftEntry({ id: "s-1" }), surprise: 1 } as never]);
    expect(readRegistry(path).outcome).toBe("corrupt");
  });
});

describe("the native-session file", () => {
  test("a harness that never copies a session neither reads nor creates it", () => {
    const path = registryIn(makeRoot());
    seedRegistry(path, [craftEntry({ id: "s-1", cwd: "/old" })]);
    writeFileSync(nativeIdsFile(path), "not json", { mode: 0o600 });
    const claimed = claimForResume(path, "s-1", probe({ cwd: "/new", rebindCwd: true }));
    if (claimed.outcome !== "ok") throw new Error(`the claim was ${claimed.outcome}`);
    expect(claimed.native).toBeUndefined();
    expect(recordSessionStart(path, newRecord({ id: "s-2" })).ok).toBe(true);
    expect(readFileSync(nativeIdsFile(path), "utf8")).toBe("not json");
  });

  test("a file that does not read refuses a copy-move resume and leaves the registry alone", () => {
    const path = registryIn(makeRoot());
    seedRegistry(path, [craftEntry({ id: "s-1", agent: "goose", cwd: "/old", harness_home: "/h" })]);
    for (const text of ["not json", "[]", JSON.stringify({ sessions: { "s-1": { native_id: "x" } } }), JSON.stringify({ sessions: { "s-1": { cwd: "/a", native_id: "../x" } } })]) {
      writeFileSync(nativeIdsFile(path), text, { mode: 0o600 });
      const before = readFileSync(path, "utf8");
      const claimed = claimForResume(path, "s-1", probe({ ...goose, cwd: "/old" }));
      expect(claimed.outcome).toBe("untrusted");
      expect(claimed.outcome === "untrusted" && claimed.reason).toContain("session-native-ids.json");
      expect(readFileSync(path, "utf8")).toBe(before);
    }
  });

  test("keys this release does not know are kept, and entries of sessions the registry dropped are removed", () => {
    const path = registryIn(makeRoot());
    seedRegistry(path, [craftEntry({ id: "s-1", agent: "goose", harness_home: "/h" }), craftEntry({ id: "__proto__", agent: "goose", harness_home: "/h" })]);
    writeFileSync(nativeIdsFile(path), JSON.stringify({ version: 2, later: true, sessions: {
      "s-1": { cwd: "/a", native_id: "n-1", later_field: [1] }, gone: { cwd: "/b" } } }), { mode: 0o600 });
    expect(readNativeSession(path, "s-1")).toEqual({ ok: true, entry: { cwd: "/a", native_id: "n-1", later_field: [1] } as never });
    expect(readNativeSession(path, "toString")).toEqual({ ok: true, entry: null });
    expect(recordCopy(path, "__proto__", "n-9", "/c").ok).toBe(true);
    expect(recordCopy(path, "s-1", "n-2", "/c").ok).toBe(true);
    const file = JSON.parse(readFileSync(nativeIdsFile(path), "utf8")) as Record<string, unknown>;
    expect(file["later"]).toBe(true);
    expect(Object.keys(file["sessions"] as object).sort()).toEqual(["__proto__", "s-1"]);
    expect(readNativeSession(path, "s-1")).toEqual({ ok: true, entry: { cwd: "/c", native_id: "n-2", later_field: [1] } as never });
    expect(readNativeSession(path, "__proto__")).toEqual({ ok: true, entry: { cwd: "/c", native_id: "n-9" } });
  });
});
