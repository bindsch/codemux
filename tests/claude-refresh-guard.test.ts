import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attachRefreshGuard, CLAUDE_TOKEN_HOSTS, refreshGuardEnabled, refreshGuardEnvironment, refreshRefusalLine,
  SHARED_LOGIN_REFRESH_ENV, upstreamProxyOf,
} from "../src/claude-refresh-guard.js";
import { startRefreshGuardProxy } from "../src/claude-refresh-guard-proxy.js";
import { sharedLoginGuardEnv, withSharedClaudeLogin, type SharedLoginLaunch } from "../src/claude-shared-login.js";
import { withProviderNetTargets } from "../src/provider-net.js";
import { UsageRefusalError } from "../src/validation.js";

const root = mkdtempSync(join(tmpdir(), "codemux-refresh-guard-"));
const servers: Server[] = [];
afterAll(() => {
  for (const server of servers) server.close();
  rmSync(root, { recursive: true, force: true });
});

/** A loopback server that records what each connection sent and answers
 * with `reply` once it has seen `until`. */
async function origin(reply: string, until = "\r\n\r\n"): Promise<{ port: number; seen: string[] }> {
  const seen: string[] = [];
  const server = createServer((socket) => {
    let text = "";
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      text += chunk.toString("latin1");
      if (text.includes(until)) { seen.push(text); socket.end(reply); }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { port: (server.address() as { port: number }).port, seen };
}

/** Send `request` to the proxy and collect everything it answers. */
function exchange(port: number, request: string, then?: (socket: Socket, soFar: string) => boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    let text = "";
    let sent = false;
    socket.on("connect", () => socket.write(request));
    socket.on("data", (chunk) => {
      text += chunk.toString("latin1");
      if (then !== undefined && !sent) sent = then(socket, text);
    });
    socket.on("close", () => resolve(text));
    socket.on("error", reject);
  });
}

test("the proxy refuses the token hosts in every request form and sends nothing on", async () => {
  const dialed: string[] = [];
  const proxy = await startRefreshGuardProxy(CLAUDE_TOKEN_HOSTS, null, (host, port) => {
    dialed.push(`${host}:${port}`);
    return connect({ host: "127.0.0.1", port: 1 });
  });
  for (const request of [
    "CONNECT platform.claude.com:443 HTTP/1.1\r\nHost: platform.claude.com:443\r\n\r\n",
    "CONNECT PLATFORM.CLAUDE.COM:443 HTTP/1.1\r\n\r\n",
    "CONNECT console.anthropic.com:443 HTTP/1.1\r\n\r\n",
    "POST http://platform.claude.com/v1/oauth/token HTTP/1.1\r\nHost: platform.claude.com\r\nContent-Length: 9\r\n\r\nsynthetic",
    "POST https://platform.claude.com/v1/oauth/token HTTP/1.1\r\nHost: platform.claude.com\r\n\r\n",
  ]) {
    const reply = await exchange(proxy.port, request);
    expect(reply.startsWith("HTTP/1.1 403 Forbidden\r\n")).toBe(true);
    // Nothing a client could read as an OAuth answer.
    expect(reply).not.toContain("invalid_grant");
    expect(reply).not.toContain("{");
  }
  expect(proxy.refusedCount()).toBe(5);
  expect(dialed).toEqual([]);
  await proxy.close();
});

test("the proxy tunnels CONNECT to any other host and forwards plain HTTP in origin form", async () => {
  const target = await origin("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
  const proxy = await startRefreshGuardProxy(CLAUDE_TOKEN_HOSTS);
  // CONNECT: the bytes after the proxy's 200 reach the target unchanged.
  const tunneled = await exchange(proxy.port, `CONNECT 127.0.0.1:${target.port} HTTP/1.1\r\n\r\n`, (socket, soFar) => {
    if (!soFar.includes("200 Connection Established\r\n\r\n")) return false;
    socket.write("GET /through-tunnel HTTP/1.1\r\nHost: example\r\n\r\n");
    return true;
  });
  expect(tunneled).toContain("HTTP/1.1 200 Connection Established");
  expect(tunneled.endsWith("\r\n\r\nok")).toBe(true);
  expect(target.seen[0]).toBe("GET /through-tunnel HTTP/1.1\r\nHost: example\r\n\r\n");
  // Plain HTTP, with a chunked body: any framing passes.
  const plain = await exchange(proxy.port,
    `POST http://127.0.0.1:${target.port}/path?q=1 HTTP/1.1\r\nHost: ignored\r\nProxy-Connection: keep-alive\r\n` +
    "Transfer-Encoding: chunked\r\n\r\n4\r\nbody\r\n0\r\n\r\n");
  expect(plain.endsWith("\r\n\r\nok")).toBe(true);
  expect(target.seen[1]).toStartWith(`POST /path?q=1 HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\n`);
  expect(target.seen[1]).toContain("Connection: close\r\n");
  expect(target.seen[1]).not.toContain("Proxy-Connection");
  expect(proxy.refusedCount()).toBe(0);
  await proxy.close();
});

test("with an upstream proxy the request goes to it unchanged, and token hosts stay refused", async () => {
  const upstream = await origin("HTTP/1.1 200 Connection Established\r\n\r\n");
  const proxy = await startRefreshGuardProxy(CLAUDE_TOKEN_HOSTS, { host: "127.0.0.1", port: upstream.port, userinfo: "user:secret" });
  const reply = await exchange(proxy.port, "CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\nProxy-Authorization: Basic b3RoZXI=\r\n\r\n");
  expect(reply).toBe("HTTP/1.1 200 Connection Established\r\n\r\n");
  // The child's own header goes on as sent.
  expect(upstream.seen[0]).toBe(
    "CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\nProxy-Authorization: Basic b3RoZXI=\r\n\r\n");
  // Review 25: a local process that sends no credentials gets none from the guard.
  await exchange(proxy.port, "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n");
  expect(upstream.seen[1]).toBe("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n");
  expect(upstream.seen.join("")).not.toContain(Buffer.from("user:secret").toString("base64"));
  expect(await exchange(proxy.port, "CONNECT platform.claude.com:443 HTTP/1.1\r\n\r\n")).toStartWith("HTTP/1.1 403");
  expect(upstream.seen.length).toBe(2);
  await proxy.close();
});

test("review 25: the upstream proxy's credentials ride the child's proxy URL, not the guard", () => {
  const env = refreshGuardEnvironment(4321, {}, "user:p%40ss");
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) {
    expect(env[name]).toBe("http://user:p%40ss@127.0.0.1:4321");
  }
});

test("the guard's variables point at the proxy and keep no exemption that covers a token host", () => {
  const env = refreshGuardEnvironment(4321, { NO_PROXY: "internal.example, .claude.com,*,platform.claude.com:443,.com,10.0.0.1" });
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) {
    expect(env[name]).toBe("http://127.0.0.1:4321");
  }
  expect(env.NO_PROXY).toBe("localhost,127.0.0.1,::1,internal.example,10.0.0.1");
  expect(env.no_proxy).toBe(env.NO_PROXY);
  expect(refreshGuardEnvironment(1, {}).NO_PROXY).toBe("localhost,127.0.0.1,::1");
});

test("the switch and the upstream proxy are read strictly", () => {
  expect(refreshGuardEnabled({})).toBe(true);
  expect(refreshGuardEnabled({ [SHARED_LOGIN_REFRESH_ENV]: "block" })).toBe(true);
  expect(refreshGuardEnabled({ [SHARED_LOGIN_REFRESH_ENV]: " Allow " })).toBe(false);
  expect(() => refreshGuardEnabled({ [SHARED_LOGIN_REFRESH_ENV]: "yes" })).toThrow(UsageRefusalError);
  expect(upstreamProxyOf({})).toBeNull();
  expect(upstreamProxyOf({ https_proxy: "http://proxy.example:3128" })).toEqual({ host: "proxy.example", port: 3128 });
  expect(upstreamProxyOf({ HTTPS_PROXY: "http://user:p%40ss@proxy.example" }))
    .toEqual({ host: "proxy.example", port: 80, userinfo: "user:p%40ss" });
  expect(upstreamProxyOf({ HTTPS_PROXY: "socks5://proxy.example:1080" })).toBe("unsupported");
  expect(upstreamProxyOf({ HTTPS_PROXY: "https://proxy.example" })).toBe("unsupported");
  expect(upstreamProxyOf({ HTTPS_PROXY: "not a url" })).toBe("unsupported");
});

test("attachRefreshGuard starts one proxy, is off under allow, and steps aside for a proxy it cannot forward through", async () => {
  const first = await attachRefreshGuard({}, { environment: {} });
  const second = await attachRefreshGuard({ NO_PROXY: "internal.example" }, { environment: {} });
  expect(first?.env.HTTPS_PROXY).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(second?.env.HTTPS_PROXY).toBe(first?.env.HTTPS_PROXY);
  expect(second?.env.NO_PROXY).toBe("localhost,127.0.0.1,::1,internal.example");
  // A request for the token endpoint through the guard's own proxy is refused.
  const port = Number(new URL(first!.env.HTTPS_PROXY!).port);
  expect(await exchange(port, "CONNECT platform.claude.com:443 HTTP/1.1\r\n\r\n")).toStartWith("HTTP/1.1 403");
  expect(await attachRefreshGuard({}, { environment: { [SHARED_LOGIN_REFRESH_ENV]: "allow" } })).toBeNull();
  const lines: string[] = [];
  expect(await attachRefreshGuard({ HTTPS_PROXY: "socks5://127.0.0.1:1" }, { environment: {}, warn: (line) => lines.push(line) })).toBeNull();
  expect(lines).toEqual(["codemux: the Claude refresh guard is not applied to this launch: it forwards only through an http:// proxy, " +
    "and the proxy in this environment is another kind"]);
  expect(refreshRefusalLine(2)).toContain("tried to refresh the shared login 2 time(s)");
  expect(refreshRefusalLine(2)).toContain("CLAUDE_CODE_OAUTH_TOKEN");
});

const shared: SharedLoginLaunch = { agentId: "claude", sandboxed: true, env: {}, platform: "darwin",
  sandboxOptions: { agentId: "claude", loginStore: true } };

test("a headless shared-login launch gets the guard's variables and, behind the guard, no slot limit", async () => {
  const dir = join(root, "slots-guarded");
  const guardEnv = { HTTPS_PROXY: "http://127.0.0.1:9" };
  const budget = await withSharedClaudeLogin(shared, 5_000, async (given) => {
    // No slot directory: the default limit behind the guard is 0.
    expect(() => readdirSync(dir)).toThrow();
    return given;
  }, { directory: dir, guard: async () => ({ env: guardEnv }) });
  expect(budget.guardEnv).toEqual(guardEnv);
  expect(budget.timeoutMs).toBe(5_000);
  // Without the guard the default limit of 2 applies: a slot is taken.
  const unguarded = await withSharedClaudeLogin(shared, 5_000, async (given) => {
    expect(readdirSync(dir)).toEqual(["slot-0"]);
    return given;
  }, { directory: dir, guard: async () => null });
  expect(unguarded.guardEnv).toBeUndefined();
  // A launch that does not share the login never asks for a guard.
  let asked = false;
  const plain = await withSharedClaudeLogin({ ...shared, env: { CLAUDE_CODE_OAUTH_TOKEN: "synthetic" } }, 1_000,
    async (given) => given, { guard: async () => { asked = true; return null; } });
  expect(asked).toBe(false);
  expect(plain).toEqual({ timeoutMs: 1_000 });
});

test("a session child's guard variables: only for a launch that shares the login, and never over provider-net's", async () => {
  const guard = async (): Promise<{ env: Record<string, string> }> => ({ env: { HTTPS_PROXY: "http://127.0.0.1:9" } });
  expect(await sharedLoginGuardEnv(shared, guard)).toEqual({ HTTPS_PROXY: "http://127.0.0.1:9" });
  expect(await sharedLoginGuardEnv({ ...shared, sandboxed: false, sandboxOptions: undefined }, guard)).toEqual({ HTTPS_PROXY: "http://127.0.0.1:9" });
  expect(await sharedLoginGuardEnv({ ...shared, agentId: "codex" }, guard)).toEqual({});
  expect(await sharedLoginGuardEnv({ ...shared, platform: "linux" }, guard)).toEqual({});
  expect(await sharedLoginGuardEnv({ ...shared, env: { ANTHROPIC_API_KEY: "synthetic" } }, guard)).toEqual({});
  expect(await sharedLoginGuardEnv({ ...shared, sandboxOptions: { agentId: "claude", loginStore: true, providerNet: true } }, guard)).toEqual({});
});

test("--sandbox-provider-net leaves the token hosts out for a headless Claude launch with the login-store grant", () => {
  const hosts = (options: Parameters<typeof withProviderNetTargets>[0], headless: Parameters<typeof withProviderNetTargets>[2]): string[] =>
    (withProviderNetTargets(options, undefined, headless)?.providerNetTargets ?? []).map((target) => target.host);
  const granted = { agentId: "claude" as const, providerNet: true, loginStore: true };
  expect(hosts(granted, { platform: "darwin", environment: {} })).toEqual(["api.anthropic.com"]);
  // A TUI, another platform, no grant, or the guard off: the list is whole.
  const whole = ["api.anthropic.com", "platform.claude.com"];
  expect(hosts(granted, false)).toEqual(whole);
  expect(hosts(granted, { platform: "linux", environment: {} })).toEqual(whole);
  expect(hosts({ ...granted, loginStore: false }, { platform: "darwin", environment: {} })).toEqual(whole);
  expect(hosts({ ...granted, noLoginStore: true }, { platform: "darwin", environment: {} })).toEqual(whole);
  expect(hosts(granted, { platform: "darwin", environment: { [SHARED_LOGIN_REFRESH_ENV]: "allow" } })).toEqual(whole);
});
