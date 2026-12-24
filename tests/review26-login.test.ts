/**
 * Review 26, the login and filesystem findings: the Claude refresh guard
 * of a direct session child, the guard's proxy behind an upstream proxy,
 * directories two launches create at once, login slots, and the
 * `--pass-env` names that count as credentials beside project commands.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_TOKEN_HOSTS } from "../src/claude-refresh-guard.js";
import { startRefreshGuardProxy } from "../src/claude-refresh-guard-proxy.js";
import { acquireSlot, parseSlotRecord, UNVERIFIED_SLOT_STALE_MS, type SlotHandle, type SlotTimeout } from "../src/login-slots.js";
import { makeDirectoryIfAbsent, ownDirectoryUnder } from "../src/own-directory.js";
import { ownDirectoryUnder as openhandsDirectoryUnder } from "../src/openhands-private-dirs.js";
import { launchCarriesProviderKey, passedCredentialNames } from "../src/project-command-keys.js";
import { spawnSessionChild } from "../src/session/spawn.js";

const root = mkdtempSync(join(tmpdir(), "codemux-review26-"));
const servers: Server[] = [];
afterAll(() => {
  for (const server of servers) server.close();
  rmSync(root, { recursive: true, force: true });
});
let counter = 0;
const fresh = (): string => { const dir = join(root, `d${counter++}`); mkdirSync(dir); return dir; };

describe("correctness 1: a direct session child is Claude by its declared id", () => {
  const guarded = async (agentId: "claude" | "zai"): Promise<{ attached: number; lines: string[] }> => {
    const dir = fresh();
    let attached = 0;
    const lines: string[] = [];
    // The program is /bin/sh: its file name says nothing about the harness,
    // like the `versions/<version>` file of Claude Code's native installer.
    const child = await spawnSessionChild(["/bin/sh", "-c", "echo guard=$GUARD_MARK"], { PATH: "/usr/bin:/bin", HOME: dir }, {
      agentId, cwd: dir, sandboxed: false, autonomy: "high", graceMs: 500,
      sharedLogin: { platform: "darwin", guard: async () => { attached++; return { env: { GUARD_MARK: "on" } }; } },
    }, { onLine: (line) => lines.push(line), onFatal: () => {} });
    await child.settled;
    return { attached, lines };
  };

  test("the guard's variables reach a Claude child whose program is not named claude", async () => {
    expect(await guarded("claude")).toEqual({ attached: 1, lines: ["guard=on"] });
  });

  test("another harness gets none, whatever its program is", async () => {
    expect(await guarded("zai")).toEqual({ attached: 0, lines: ["guard="] });
  });
});

/** A stand-in upstream proxy: answers each connection's first head with
 * `reply`, keeps the connection open, and records everything it is sent. */
async function upstreamProxy(reply: string): Promise<{ port: number; seen: string[]; sockets: Socket[] }> {
  const seen: string[] = [];
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    const index = seen.push("") - 1;
    let answered = false;
    sockets.push(socket);
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      seen[index] += chunk.toString("latin1");
      if (!answered && seen[index]!.includes("\r\n\r\n")) { answered = true; socket.write(reply); }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { port: (server.address() as { port: number }).port, seen, sockets };
}

describe("correctness 7: behind an upstream proxy no second request passes unread", () => {
  const TOKEN_CONNECT = "CONNECT platform.claude.com:443 HTTP/1.1\r\nHost: platform.claude.com:443\r\n\r\n";

  test("after a CONNECT the upstream refused, a token-host CONNECT on the same connection goes nowhere", async () => {
    const upstream = await upstreamProxy("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Connection: keep-alive\r\nContent-Length: 4\r\n\r\nauth");
    const proxy = await startRefreshGuardProxy(CLAUDE_TOKEN_HOSTS, { host: "127.0.0.1", port: upstream.port });
    const first = "CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n";
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = connect({ host: "127.0.0.1", port: proxy.port });
      let text = "";
      let sent = false;
      socket.on("connect", () => socket.write(first));
      socket.on("data", (chunk) => {
        text += chunk.toString("latin1");
        if (!sent && text.endsWith("auth")) {
          sent = true;
          socket.write(TOKEN_CONNECT);
          // The stand-in upstream keeps its side open; end it shortly after.
          setTimeout(() => upstream.sockets[0]!.end(), 300);
        }
      });
      socket.on("close", () => resolve(text));
      socket.on("error", reject);
    });
    expect(reply).toStartWith("HTTP/1.1 407 Proxy Authentication Required\r\n");
    expect(reply).toContain("\r\nConnection: close\r\n");
    expect(reply).not.toContain("keep-alive");
    expect(reply.endsWith("\r\n\r\nauth")).toBe(true);
    expect(upstream.seen).toEqual([first]);
    await proxy.close();
  });

  test("bytes that follow a CONNECT head wait for the upstream's 2xx", async () => {
    const upstream = await upstreamProxy("HTTP/1.1 200 Connection Established\r\n\r\n");
    const proxy = await startRefreshGuardProxy(CLAUDE_TOKEN_HOSTS, { host: "127.0.0.1", port: upstream.port });
    const head = "CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n";
    await new Promise<void>((resolve, reject) => {
      const socket = connect({ host: "127.0.0.1", port: proxy.port });
      socket.on("connect", () => socket.write(`${head}inside-the-tunnel`));
      socket.on("data", () => setTimeout(() => { socket.destroy(); resolve(); }, 200));
      socket.on("error", reject);
    });
    expect(upstream.seen).toEqual([`${head}inside-the-tunnel`]);
    await proxy.close();
  });

  test("a plain-HTTP request reaches the upstream as the only one of its connection", async () => {
    const upstream = await upstreamProxy("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
    const proxy = await startRefreshGuardProxy(CLAUDE_TOKEN_HOSTS, { host: "127.0.0.1", port: upstream.port });
    await new Promise<void>((resolve, reject) => {
      const socket = connect({ host: "127.0.0.1", port: proxy.port });
      socket.on("connect", () => socket.write(
        "GET http://example.com/a HTTP/1.1\r\nHost: example.com\r\nProxy-Connection: keep-alive\r\nConnection: keep-alive\r\nProxy-Authorization: Basic b3RoZXI=\r\n\r\n"));
      socket.on("data", () => { socket.destroy(); resolve(); });
      socket.on("error", reject);
    });
    expect(upstream.seen[0]).toBe(
      "GET http://example.com/a HTTP/1.1\r\nHost: example.com\r\nProxy-Authorization: Basic b3RoZXI=\r\nConnection: close\r\nProxy-Connection: close\r\n\r\n");
    await proxy.close();
  });
});

describe("correctness 8: a directory two launches create at once", () => {
  test("a name that exists is not an error of the creation, and the check afterward decides what it is", () => {
    const dir = fresh();
    makeDirectoryIfAbsent(join(dir, "made"));
    // The loser of a race: the directory appeared before its own mkdir.
    expect(() => makeDirectoryIfAbsent(join(dir, "made"))).not.toThrow();
    expect(ownDirectoryUnder(dir, ["made", "below"], "the test directory")).toBe(join(dir, "made", "below"));
    expect(openhandsDirectoryUnder(dir, ["made", "other"])).toBe(join(dir, "made", "other"));
    // A link at the name is not created through, and the check refuses it.
    symlinkSync(fresh(), join(dir, "link"));
    expect(() => ownDirectoryUnder(dir, ["link", "below"], "the test directory")).toThrow("is not a real directory");
    expect(() => openhandsDirectoryUnder(dir, ["link", "below"])).toThrow("something other than a real directory");
    // Any other failure of the creation is still an error.
    expect(() => makeDirectoryIfAbsent(join(dir, "absent", "child"))).toThrow();
  });
});

describe("correctness 9: login slots", () => {
  const held = (slot: SlotHandle | SlotTimeout): SlotHandle => {
    if ("timedOut" in slot) throw new Error("expected a slot");
    return slot;
  };

  test("a record released while a reclaimer held it is free once it is put back", async () => {
    const dir = fresh();
    const first = held(await acquireSlot({ directory: dir, limit: 1, waitMs: 1_000, alive: () => true }));
    const record = readFileSync(first.path, "utf8");
    // A reclaimer's window: the record is moved aside, and the owner
    // releases before it is linked back.
    const tomb = join(dir, ".tomb-1-test");
    renameSync(first.path, tomb);
    first.release();
    linkSync(tomb, first.path);
    unlinkSync(tomb);
    expect(readFileSync(first.path, "utf8")).toBe(record);
    // The owner's pid is alive and its start token matches: only the release marker frees the slot.
    const start = parseSlotRecord(record)!.start;
    const second = held(await acquireSlot({ directory: dir, limit: 1, waitMs: 500, pollMs: 20, alive: () => true,
      table: () => new Map([[process.pid, { ppid: 1, pgid: 1, zombie: false, start }]]) as never }));
    expect(parseSlotRecord(readFileSync(second.path, "utf8"))!.nonce).not.toBe(parseSlotRecord(record)!.nonce);
    second.release();
  });

  test("with no process table, a record its owner stopped refreshing is free, and a fresh one is not", async () => {
    const dir = fresh();
    mkdirSync(dir, { recursive: true });
    const stale = join(dir, "slot-0");
    // A dead owner whose pid a live process now has; nobody can read start tokens.
    writeFileSync(stale, `${JSON.stringify({ pid: 4_100_001, start: "", nonce: "00000000-0000-4000-8000-000000000001", beats: true })}\n`);
    const options = { directory: dir, limit: 1, pollMs: 20, alive: () => true, table: () => new Map() as never,
      owner: { pid: 4_100_002, start: "" } };
    const waiting = await acquireSlot({ ...options, waitMs: 100 });
    expect("timedOut" in waiting).toBe(true);
    const old = new Date(Date.now() - UNVERIFIED_SLOT_STALE_MS - 1_000);
    utimesSync(stale, old, old);
    const taken = held(await acquireSlot({ ...options, waitMs: 500 }));
    expect(parseSlotRecord(readFileSync(taken.path, "utf8"))!.pid).toBe(4_100_002);
    taken.release();
    // A record of a release that keeps no modification time current is never judged by age.
    writeFileSync(stale, `${JSON.stringify({ pid: 4_100_001, start: "", nonce: "00000000-0000-4000-8000-000000000002" })}\n`);
    utimesSync(stale, old, old);
    expect("timedOut" in await acquireSlot({ ...options, waitMs: 100 })).toBe(true);
  });
});

describe("security: a passed variable beside project commands", () => {
  const environment = { PATH: "", HOME: "/nonexistent-home", AWS_BEARER_TOKEN_BEDROCK: "placeholder-0123456789",
    GOOGLE_APPLICATION_CREDENTIALS: "/nonexistent/sa.json", DEPLOY_SECRET: "placeholder", GH_PAT: "placeholder", DB_PASSWORD: "placeholder",
    https_proxy: "http://user:placeholder@proxy.invalid", EDITOR: "vi", LC_ALL: "C", GOOSE_PATH_ROOT: "/x", XDG_CONFIG_HOME: "/x",
    CLAUDE_CONFIG_DIR: "/x", AIDER_MODEL: "m", GOOSE_PROVIDER: "openai" };

  test("credential names that end in neither KEY nor TOKEN count", () => {
    const credentials = ["AWS_BEARER_TOKEN_BEDROCK", "GOOGLE_APPLICATION_CREDENTIALS", "DEPLOY_SECRET", "GH_PAT", "DB_PASSWORD", "https_proxy"];
    expect(passedCredentialNames([...credentials, "UNSET_SECRET"], environment)).toEqual(credentials);
    for (const name of credentials) expect(launchCarriesProviderKey("claude", environment, () => null, [name]), name).toBe(true);
  });

  test("names that hold a setting, a directory, a model or a provider do not", () => {
    const harmless = ["EDITOR", "LC_ALL", "GOOSE_PATH_ROOT", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR", "AIDER_MODEL", "GOOSE_PROVIDER"];
    expect(passedCredentialNames(harmless, environment)).toEqual([]);
    expect(launchCarriesProviderKey("claude", environment, () => null, harmless)).toBe(false);
  });
});
