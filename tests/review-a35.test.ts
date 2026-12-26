/**
 * Regressions for the minor findings of review a35 (2026-12-25). Fixtures
 * only: no harness, no provider, no real credential. The two findings in
 * the captured runner are in review-a35-runner.test.ts, and the asking
 * rule's in session-asking-rule.test.ts.
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { appendCallRecord, CALL_LOG_ENV, readCallLog, resetCallLogWarningForTests } from "../src/call-log.js";
import { streamCallLog } from "../src/call-log-reader.js";
import { CLAUDE_TOKEN_HOSTS } from "../src/claude-refresh-guard.js";
import { plainBodyTaker, startRefreshGuardProxy } from "../src/claude-refresh-guard-proxy.js";
import * as fileIo from "../src/file-io.js";
import { GEMINI_LOGIN_FILE, writeGeminiAccessOnlyLogin } from "../src/gemini-access-login.js";
import { removePrivateFile } from "../src/private-write.js";
import { INITIAL_BYTES_PER_TOKEN, PromptRatio, estimatedPromptTokens } from "../src/provider-meter/policy.js";
import { claimForResume, recordSessionStart } from "../src/session/registry.js";
import { readNativeSession } from "../src/session/registry/native-ids.js";
import { BASE_RECORD } from "./helpers/call-log.js";
import { craftEntry, nativeIds, nativeIdsFile, newRecord, probe, seedNativeIds, seedRegistry } from "./helpers/session-registry.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-review-a35-")));
const servers: Server[] = [];
afterAll(() => {
  for (const server of servers) server.close();
  rmSync(root, { recursive: true, force: true });
});
afterEach(() => resetCallLogWarningForTests());
let count = 0;
const fresh = (name: string): string => { const dir = join(root, `${name}-${count += 1}`); mkdirSync(dir, { recursive: true, mode: 0o700 }); return dir; };

describe("security 2: a login removal does not follow a replaced private directory", () => {
  test("gemini: a `.gemini` that became a link refuses the logout removal and leaves the link's target alone", () => {
    const source = fresh("gemini-source"); // the operator is logged out: no login file
    const home = fresh("gemini-home");
    const elsewhere = fresh("elsewhere");
    writeFileSync(join(elsewhere, GEMINI_LOGIN_FILE), "{\"synthetic\":true}");
    // What a sandboxed child with write access to its home can do.
    symlinkSync(elsewhere, join(home, ".gemini"));
    expect(() => writeGeminiAccessOnlyLogin(source, join(home, ".gemini"))).toThrow("must be a directory owned by the current user");
    expect(existsSync(join(elsewhere, GEMINI_LOGIN_FILE))).toBe(true);
  });

  test("removePrivateFile unlinks the entry itself, and a missing directory or entry is no error", () => {
    const dir = fresh("private");
    const target = join(fresh("target"), "kept");
    writeFileSync(target, "kept");
    symlinkSync(target, join(dir, "name"));
    removePrivateFile(dir, "name");
    expect(lstatSync(join(dir, "name"), { throwIfNoEntry: false })).toBeUndefined();
    expect(readFileSync(target, "utf8")).toBe("kept");
    removePrivateFile(dir, "name");
    removePrivateFile(join(dir, "absent"), "name");
    expect(() => removePrivateFile(dir, "a/b")).toThrow("one path component");
  });
});

describe("the call ledger", () => {
  test("a relative HOME does not stop an append to a relocated ledger in an existing directory", () => {
    const path = join(fresh("ledger"), "calls.jsonl");
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      appendCallRecord(BASE_RECORD, { HOME: "relative/home", [CALL_LOG_ENV]: path });
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
    expect(readFileSync(path, "utf8").split("\n").filter((line) => line !== "")).toHaveLength(1);
  });

  test("a record still being appended is not counted as an unparseable line, by either reader", () => {
    const path = join(fresh("partial"), "calls.jsonl");
    appendCallRecord(BASE_RECORD, { HOME: dirname(path), [CALL_LOG_ENV]: path });
    const whole = readFileSync(path, "utf8");
    // Another process has written the first bytes of its record.
    appendFileSync(path, whole.slice(0, 40));
    expect(readCallLog(path)).toMatchObject({ malformed: 0, entries: [{ record: { agent: "claude" } }] });
    const seen: unknown[] = [];
    expect(streamCallLog(path, (entry) => seen.push(entry.record)).malformed).toBe(0);
    expect(seen).toHaveLength(1);
    // The append finished: the record is read.
    appendFileSync(path, whole.slice(40));
    expect(readCallLog(path)).toMatchObject({ malformed: 0 });
    expect(readCallLog(path).entries).toHaveLength(2);
    // A last line without a newline that holds a record is still a record.
    writeFileSync(path, whole.trimEnd());
    expect(readCallLog(path).entries).toHaveLength(1);
    // A broken line that a later append ended is counted.
    writeFileSync(path, `${whole.slice(0, 40)}${whole}`);
    expect(readCallLog(path).malformed).toBe(1);
    expect(streamCallLog(path, () => {}).malformed).toBe(1);
  });
});

describe("the native-session file and the registry", () => {
  const ended = craftEntry({ agent: "goose", ended: "2026-10-05T11:00:00.000Z" });
  const seeded = (name: string): string => {
    const path = join(fresh(name), "reg", "live-sessions.json");
    seedRegistry(path, [ended]);
    seedNativeIds(path, { "sess-1": { cwd: "/moved/here", native_id: "native-1" } });
    return path;
  };

  test("a start the registry refuses leaves the old record's moved-session entry", () => {
    const path = seeded("refused");
    // A record no reader accepts (a relative block path): the validation before the write refuses the update.
    const outcome = recordSessionStart(path, newRecord({ agent: "goose", sandbox_block: ["relative/path"] }));
    expect(outcome).toMatchObject({ ok: false, kind: "untrusted" });
    expect(nativeIds(path)).toEqual({ "sess-1": { cwd: "/moved/here", native_id: "native-1" } });
    expect(readNativeSession(path, "sess-1")).toEqual({ ok: true, entry: { cwd: "/moved/here", native_id: "native-1" } });
  });

  test("a start whose registry write fails puts the removed entry back", () => {
    const path = seeded("write-fails");
    // The registry's staging name is taken by a directory: its write fails, the native-session file's does not.
    mkdirSync(join(dirname(path), `.live-sessions.json.${process.pid}.tmp`));
    const outcome = recordSessionStart(path, newRecord({ agent: "goose" }));
    expect(outcome).toMatchObject({ ok: false, kind: "unavailable" });
    expect(readNativeSession(path, "sess-1")).toEqual({ ok: true, entry: { cwd: "/moved/here", native_id: "native-1" } });
  });

  test("a start that succeeds still drops the entry left under its id", () => {
    const path = seeded("succeeds");
    expect(recordSessionStart(path, newRecord({ agent: "goose" })).ok).toBe(true);
    expect(readNativeSession(path, "sess-1")).toEqual({ ok: true, entry: null });
  });

  test("a registry reset from a corrupt file keeps the entries of the sessions in its backup", () => {
    const path = seeded("corrupt");
    seedNativeIds(path, { "sess-0": { cwd: "/other/moved" }, "sess-1": { cwd: "/moved/here", native_id: "native-1" } });
    writeFileSync(path, "{not json");
    // The new session's id has an entry, so the file is written: the other session's entry stays.
    expect(recordSessionStart(path, newRecord({ agent: "goose" })).ok).toBe(true);
    expect(nativeIds(path)).toEqual({ "sess-0": { cwd: "/other/moved" } });
    // The next start, on a registry that is no longer reset, drops what the registry does not hold.
    seedNativeIds(path, { "sess-0": { cwd: "/other/moved" }, "sess-2": { cwd: "/third" } });
    expect(recordSessionStart(path, newRecord({ id: "sess-2", agent: "goose" })).ok).toBe(true);
    expect(nativeIds(path)).toEqual({});
  });

  test("a read the host failed is unavailable, not a trust refusal", () => {
    const path = join(fresh("transient"), "reg", "live-sessions.json");
    seedRegistry(path, [craftEntry({ agent: "goose", ended: "2026-10-05T11:00:00.000Z" })]);
    seedNativeIds(path, {});
    const real = fileIo.readUtf8FileBounded;
    for (const [code, outcome] of [["EMFILE", "unavailable"], ["EIO", "unavailable"], ["EACCES", "untrusted"]] as const) {
      const read = spyOn(fileIo, "readUtf8FileBounded").mockImplementation(((file: string, options: Parameters<typeof real>[1]) => {
        if (file === nativeIdsFile(path) || file.endsWith("session-native-ids.json")) throw Object.assign(new Error(`${code}: synthetic`), { code });
        return real(file, options);
      }) as typeof real);
      try {
        expect(claimForResume(path, "sess-1", probe({ agent: "goose" })).outcome).toBe(outcome);
      } finally {
        read.mockRestore();
      }
    }
  });
});

describe("the provider meter's bytes-per-token ratio", () => {
  test("one response billed for a prompt its body did not carry no longer sets the next estimate alone", () => {
    const ratio = new PromptRatio();
    expect(ratio.value).toBe(INITIAL_BYTES_PER_TOKEN);
    ratio.add(400_000, 100_000); // an ordinary request: four bytes per token
    // A Gemini request that names cached content: 8 KB billed as 150,000 prompt tokens.
    ratio.add(8_000, 150_000);
    // The next 40 KB request was estimated at 750,000 tokens from that response alone.
    const estimate = estimatedPromptTokens(40_000, ratio.value);
    expect(estimate).toBe(Math.ceil(40_000 / (408_000 / 250_000)));
    expect(estimate).toBeLessThan(200_000);
  });

  test("the ratio is the run's, so one response does not replace it", () => {
    const ratio = new PromptRatio();
    ratio.add(300_000, 100_000);
    ratio.add(500_000, 100_000);
    expect(ratio.value).toBe(4);
    ratio.add(0, 0);
    ratio.add(10, 0);
    expect(ratio.value).toBe(4);
  });
});

describe("the refresh guard forwards one plain-HTTP request per connection", () => {
  /** A loopback server that keeps what each connection sent and answers 200 a moment after the first bytes. */
  async function origin(): Promise<{ port: number; seen: string[] }> {
    const seen: string[] = [];
    const server = createServer((socket) => {
      const index = seen.push("") - 1;
      let answered = false;
      socket.on("error", () => {});
      socket.on("data", (chunk) => {
        seen[index] += chunk.toString("latin1");
        if (answered) return;
        answered = true;
        setTimeout(() => socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"), 200);
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    return { port: (server.address() as { port: number }).port, seen };
  }
  const exchange = (port: number, request: string): Promise<string> => new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    let text = "";
    socket.on("connect", () => socket.write(request));
    socket.on("data", (chunk) => { text += chunk.toString("latin1"); });
    socket.on("close", () => resolve(text));
    socket.on("error", reject);
  });
  const second = "CONNECT platform.claude.com:443 HTTP/1.1\r\nHost: platform.claude.com:443\r\n\r\n";

  test.each([["directly", false], ["through an upstream proxy", true]])("a second request sent after the first is not forwarded, %s", async (_name, viaUpstream) => {
    const target = await origin();
    const proxy = await startRefreshGuardProxy(CLAUDE_TOKEN_HOSTS, viaUpstream ? { host: "127.0.0.1", port: target.port } : null);
    try {
      const bodies = [
        ["Content-Length: 4\r\n\r\nbody", "\r\n\r\nbody"],
        ["\r\n", "\r\n\r\n"],
        ["Transfer-Encoding: chunked\r\n\r\n4\r\nbody\r\n0\r\n\r\n", "\r\n\r\n4\r\nbody\r\n0\r\n\r\n"],
      ] as const;
      for (const [index, [framing, end]] of bodies.entries()) {
        const reply = await exchange(proxy.port, `POST http://127.0.0.1:${target.port}/first HTTP/1.1\r\nHost: ignored\r\n${framing}${second}`);
        expect(reply.endsWith("\r\n\r\nok")).toBe(true);
        expect(target.seen[index]).toContain("/first HTTP/1.1\r\n");
        expect(target.seen[index]!.endsWith(end)).toBe(true);
        expect(target.seen[index]).not.toContain("CONNECT");
      }
    } finally {
      await proxy.close();
    }
  });

  test("a head that does not state its body's length in one way is answered 400 and nothing is dialed", async () => {
    const dialed: string[] = [];
    const proxy = await startRefreshGuardProxy(CLAUDE_TOKEN_HOSTS, null, (host, port) => { dialed.push(`${host}:${port}`); return connect({ host: "127.0.0.1", port: 1 }); });
    try {
      for (const framing of ["Content-Length: 4\r\nTransfer-Encoding: chunked\r\n", "Content-Length: 4\r\nContent-Length: 5\r\n", "Transfer-Encoding: gzip, chunked\r\n", "Content-Length: four\r\n"]) {
        const reply = await exchange(proxy.port, `POST http://127.0.0.1:9/first HTTP/1.1\r\n${framing}\r\nbody`);
        expect(reply.startsWith("HTTP/1.1 400 Bad Request\r\n")).toBe(true);
      }
      expect(dialed).toEqual([]);
    } finally {
      await proxy.close();
    }
  });

  test("a chunked body ends at its last chunk, wherever the client's writes are cut", () => {
    const body = "4;ext=1\r\nbody\r\nA\r\n0123456789\r\n0\r\nTrailer: x\r\n\r\n";
    const bytes = Buffer.from(`${body}${second}`, "latin1");
    for (const step of [1, 3, 7, bytes.length]) {
      const take = plainBodyTaker("POST http://h/ HTTP/1.1\r\nTransfer-Encoding: chunked\r\n")!;
      let passed = 0;
      for (let at = 0; at < bytes.length; at += step) passed += take(bytes.subarray(at, at + step));
      expect(passed).toBe(body.length);
    }
    // Framing the reader cannot follow ends the body at once.
    const broken = plainBodyTaker("POST http://h/ HTTP/1.1\r\nTransfer-Encoding: chunked\r\n")!;
    expect(broken(Buffer.from("zz\r\nbody\r\n"))).toBe(4);
    expect(broken(Buffer.from("more"))).toBe(0);
  });
});
