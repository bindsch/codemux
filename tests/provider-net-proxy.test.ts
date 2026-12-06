/**
 * The filtering proxy behind `--sandbox-provider-net`
 * (src/provider-net-proxy.ts): only allowlisted targets are reached, by
 * CONNECT or by a plain-HTTP proxy request; everything else is 403 and
 * counted.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { connect as tlsConnect } from "node:tls";
import { join } from "node:path";
import {
  parseProxyRequest,
  startProviderNetProxy,
  targetOfUrl,
  type ProviderNetProxy,
} from "../src/provider-net-proxy.js";
import { clientHello, serverNameExtension } from "./helpers/client-hello.js";

/** A ClientHello without a server name, which is what TLS sends to an IP
 * literal: the tunnels of these tests go to 127.0.0.1. As a latin1 string,
 * so it can ride the same helpers as the HTTP text. */
import { cleanups, echoServer, exchange, HELLO, proxyFor } from "./helpers/provider-net-proxy.js";

describe("request parsing", () => {
  test.each([
    ["CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: x\r\n", { target: { host: "api.anthropic.com", port: 443 }, connect: true }],
    ["CONNECT API.Anthropic.COM.:443 HTTP/1.1\r\n", { target: { host: "api.anthropic.com", port: 443 }, connect: true }],
    ["CONNECT [::1]:8443 HTTP/1.0\r\n", { target: { host: "::1", port: 8443 }, connect: true }],
    ["GET http://127.0.0.1:8011/v1/models HTTP/1.1\r\n", { target: { host: "127.0.0.1", port: 8011 }, connect: false }],
    ["GET http://h?x=1 HTTP/1.1\r\n", { target: { host: "h", port: 80 }, connect: false }],
    ["POST http://vllm.internal/v1/chat HTTP/1.1\r\n", { target: { host: "vllm.internal", port: 80 }, connect: false }],
  ])("%j", (head, expected) => {
    expect(parseProxyRequest(head)).toEqual(expected);
  });

  test.each([
    "GET / HTTP/1.1\r\n",
    "GET https://example.com/ HTTP/1.1\r\n",
    "GET http://user@example.com/ HTTP/1.1\r\n",
    "GET http://example.com@evil.example/ HTTP/1.1\r\n",
    "GET http:///path HTTP/1.1\r\n",
    "CONNECT example.com HTTP/1.1\r\n",
    "CONNECT example.com:0 HTTP/1.1\r\n",
    "CONNECT example.com:70000 HTTP/1.1\r\n",
    "CONNECT exa mple.com:443 HTTP/1.1\r\n",
    "CONNECT example.com:443 HTTP/2\r\n",
    "CONNECT user@example.com:443 HTTP/1.1\r\n",
    "connect example.com:443 HTTP/1.1\r\n",
    "\r\n",
  ])("refuses %j", (head) => {
    expect(parseProxyRequest(head)).toBeNull();
  });

  test("targetOfUrl gives the default ports and refuses other schemes", () => {
    expect(targetOfUrl("https://api.z.ai/api/anthropic")).toEqual({ host: "api.z.ai", port: 443 });
    expect(targetOfUrl("http://127.0.0.1:8011/v1")).toEqual({ host: "127.0.0.1", port: 8011, plain: true });
    expect(targetOfUrl("http://[::1]/v1")).toEqual({ host: "::1", port: 80, plain: true });
    expect(targetOfUrl("ftp://example.com/")).toBeNull();
    expect(targetOfUrl("not a url")).toBeNull();
  });
});

describe("the proxy", () => {
  test("CONNECT to an allowed target tunnels bytes both ways", async () => {
    const upstream = await echoServer("up");
    const proxy = await proxyFor([{ host: "127.0.0.1", port: upstream.port }]);
    const result = await exchange({ port: proxy.port },
      `CONNECT 127.0.0.1:${upstream.port} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`, `up:${HELLO}`, HELLO);
    expect(result.data).toStartWith("HTTP/1.1 200 Connection Established\r\n\r\n");
    expect(result.data).toEndWith(`up:${HELLO}`);
    expect(proxy.allowedCount()).toBe(1);
    expect(proxy.refusedCount()).toBe(0);
  });

  test("bytes sent with the CONNECT head reach the target", async () => {
    const upstream = await echoServer("up");
    const proxy = await proxyFor([{ host: "127.0.0.1", port: upstream.port }]);
    const result = await exchange({ port: proxy.port },
      `CONNECT 127.0.0.1:${upstream.port} HTTP/1.1\r\n\r\n${HELLO}`, `up:${HELLO}`);
    expect(result.data).toEndWith(`up:${HELLO}`);
  });

  test("a target that is not allowed gets 403, is counted, and is never dialed", async () => {
    const upstream = await echoServer("up");
    const other = await echoServer("other");
    const proxy = await proxyFor([{ host: "127.0.0.1", port: upstream.port }]);
    for (const request of [
      `CONNECT 127.0.0.1:${other.port} HTTP/1.1\r\n\r\n`,
      "CONNECT example.com:443 HTTP/1.1\r\n\r\n",
      "CONNECT example.com:443 HTTP/1.1\r\n\r\n",
      // The allowed host on another port is another target.
      `CONNECT 127.0.0.1:${upstream.port + 1 === other.port ? upstream.port + 2 : upstream.port + 1} HTTP/1.1\r\n\r\n`,
      `GET http://127.0.0.1:${other.port}/ HTTP/1.1\r\n\r\n`,
    ]) {
      const result = await exchange({ port: proxy.port }, request, "\n\nnever");
      expect(result.data).toStartWith("HTTP/1.1 403 Forbidden\r\n");
      expect(result.data).toContain("is not a provider host of this run");
    }
    expect(other.sockets).toHaveLength(0);
    expect(proxy.refusedCount()).toBe(5);
    expect(proxy.refused()).toContain("example.com:443");
    expect(proxy.refused().filter((name) => name === "example.com:443")).toHaveLength(1);
    expect(proxy.allowedCount()).toBe(0);
  });

  test("malformed and oversized requests are answered, not tunneled", async () => {
    const proxy = await proxyFor([{ host: "example.com", port: 443 }]);
    const bad = await exchange({ port: proxy.port }, "GET / HTTP/1.1\r\nHost: example.com\r\n\r\n", "\n\nnever");
    expect(bad.data).toStartWith("HTTP/1.1 400 Bad Request\r\n");
    const big = await exchange({ port: proxy.port }, `CONNECT example.com:443 HTTP/1.1\r\nX: ${"a".repeat(20_000)}`, "\n\nnever");
    expect(big.data).toStartWith("HTTP/1.1 431 ");
    expect(proxy.refusedCount()).toBe(0);
  });

  test("the head limit holds when the terminator arrives in the same chunk", async () => {
    const proxy = await proxyFor([{ host: "example.com", port: 443 }]);
    const big = await exchange({ port: proxy.port },
      `CONNECT example.com:443 HTTP/1.1\r\nX: ${"a".repeat(20_000)}\r\n\r\n`, "\n\nnever");
    expect(big.data).toStartWith("HTTP/1.1 431 ");
    expect(proxy.allowedCount()).toBe(0);
  });

  test("a client that never finishes its request does not keep the process alive", async () => {
    // A child process: its exit time is the measurement.
    const script = `
      import { startProviderNetProxy } from ${JSON.stringify(new URL("../src/provider-net-proxy.ts", import.meta.url).pathname)};
      import { connect } from "node:net";
      const proxy = await startProviderNetProxy([{ host: "example.com", port: 443 }], { port: 0 });
      const socket = connect(proxy.port, "127.0.0.1");
      socket.unref();
      await new Promise((resolve) => socket.on("connect", resolve));
      socket.write("CONNECT example.com:443 HTTP/1.1\\r\\n");
      await new Promise((resolve) => setTimeout(resolve, 200));
      console.log("done");
    `;
    const started = Date.now();
    const child = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" });
    const code = await child.exited;
    expect(await new Response(child.stdout).text()).toContain("done");
    expect(code).toBe(0);
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 40_000);

  test("a refused client that keeps its sending side open is still disconnected", async () => {
    const proxy = await proxyFor([{ host: "example.com", port: 443 }]);
    const closed = await new Promise<string>((resolve) => {
      const socket = connect({ port: proxy.port, host: "127.0.0.1", allowHalfOpen: true });
      socket.on("connect", () => socket.write("CONNECT other.example:443 HTTP/1.1\r\n\r\n"));
      socket.on("data", () => {});
      // Never calls end(): only the proxy can finish this connection. Once
      // the proxy has answered and let go, a later write meets a closed
      // peer, which is how this side can observe it.
      socket.on("end", () => { setTimeout(() => { socket.write("more"); setTimeout(() => socket.write("more"), 200); }, 300); });
      socket.on("close", () => resolve("closed"));
      socket.on("error", () => resolve("closed"));
      setTimeout(() => resolve("still open"), 8_000);
    });
    expect(closed).toBe("closed");
  }, 15_000);

  test("an upstream error right after the tunnel opened is a reset, never an HTTP answer inside the tunnel", async () => {
    const server = createServer((socket) => socket.resetAndDestroy());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;
    const proxy = await proxyFor([{ host: "127.0.0.1", port }]);
    for (let attempt = 0; attempt < 5; attempt++) {
      const result = await exchange({ port: proxy.port }, `CONNECT 127.0.0.1:${port} HTTP/1.1\r\n\r\n${HELLO}`, "\n\nnever");
      // Either the dial failed before the tunnel opened (a clean 502), or it
      // opened and was reset. Never both in one stream.
      if (result.data.startsWith("HTTP/1.1 200 Connection Established")) {
        expect(result.data).toBe("HTTP/1.1 200 Connection Established\r\n\r\n");
      } else {
        expect(result.data).toStartWith("HTTP/1.1 502 Bad Gateway\r\n");
      }
    }
  });

  test("an allowed target that cannot be reached is a 502", async () => {
    const dead = await echoServer("dead");
    const port = dead.port;
    await new Promise<void>((resolve) => dead.server.close(() => resolve()));
    const proxy = await proxyFor([{ host: "127.0.0.1", port }]);
    const result = await exchange({ port: proxy.port }, `CONNECT 127.0.0.1:${port} HTTP/1.1\r\n\r\n`, "\n\nnever");
    expect(result.data).toStartWith("HTTP/1.1 502 Bad Gateway\r\n");
  });

  test("an upstream that dies mid-stream resets the client instead of ending cleanly", async () => {
    const upstream = await echoServer("up");
    const proxy = await proxyFor([{ host: "127.0.0.1", port: upstream.port }]);
    const result = await new Promise<{ data: string; ended: string }>((resolve) => {
      const socket = connect(proxy.port, "127.0.0.1");
      let data = "";
      socket.on("connect", () => socket.write(`CONNECT 127.0.0.1:${upstream.port} HTTP/1.1\r\n\r\n${HELLO}`, "latin1"));
      socket.on("data", (chunk) => {
        data += chunk.toString("latin1");
        if (data.endsWith(`up:${HELLO}`)) upstream.sockets[0]!.resetAndDestroy();
      });
      socket.on("end", () => resolve({ data, ended: "end" }));
      socket.on("error", () => resolve({ data, ended: "error" }));
      setTimeout(() => resolve({ data, ended: "timeout" }), 5_000);
    });
    expect(result.data).toEndWith(`up:${HELLO}`);
    expect(result.ended).toBe("error");
  });

  test("it listens on a Unix socket for Linux and reports the relay port", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codemux-provider-net-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const upstream = await echoServer("up");
    const socketPath = join(dir, "proxy.sock");
    const proxy = await startProviderNetProxy([{ host: "127.0.0.1", port: upstream.port }], { socketPath, relayPort: 18080 });
    cleanups.push(() => proxy.close());
    expect(proxy.port).toBe(18080);
    expect(proxy.socketPath).toBe(socketPath);
    const result = await exchange({ path: socketPath },
      `CONNECT 127.0.0.1:${upstream.port} HTTP/1.1\r\n\r\n${HELLO}`, `up:${HELLO}`);
    expect(result.data).toEndWith(`up:${HELLO}`);
  });

  test("over the Unix socket a refused handshake and an upstream reset end the client without crashing the proxy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codemux-provider-net-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const upstream = await echoServer("up");
    const socketPath = join(dir, "proxy.sock");
    const proxy = await startProviderNetProxy([{ host: "api.example.org", port: 443 }], { socketPath, relayPort: 18080 },
      () => connect({ host: "127.0.0.1", port: upstream.port, allowHalfOpen: true }));
    cleanups.push(() => proxy.close());
    const wrong = clientHello({ serverName: "example.com" }).toString("latin1");
    const refused = await exchange({ path: socketPath }, `CONNECT api.example.org:443 HTTP/1.1\r\n\r\n${wrong}`, "\n\nnever");
    expect(refused.data).toBe("HTTP/1.1 200 Connection Established\r\n\r\n");
    expect(proxy.refused()).toEqual(["api.example.org:443: the TLS handshake names example.com"]);
    // An established tunnel whose upstream is reset.
    const right = clientHello({ serverName: "api.example.org" }).toString("latin1");
    const cut = await new Promise<string>((resolve) => {
      const socket = connect(socketPath);
      let data = "";
      socket.on("connect", () => socket.write(`CONNECT api.example.org:443 HTTP/1.1\r\n\r\n${right}`, "latin1"));
      socket.on("data", (chunk) => {
        data += chunk.toString("latin1");
        if (data.endsWith(`up:${right}`)) upstream.sockets.at(-1)!.resetAndDestroy();
      });
      socket.on("close", () => resolve("closed"));
      socket.on("error", () => resolve("closed"));
      setTimeout(() => resolve("open"), 5_000);
    });
    expect(cut).toBe("closed");
    // The proxy is still serving.
    const again = await exchange({ path: socketPath }, `CONNECT api.example.org:443 HTTP/1.1\r\n\r\n${right}`, `up:${right}`);
    expect(again.ended).toBe("match");
  });

  test("close ends open tunnels and frees the port", async () => {
    const upstream = await echoServer("up");
    const proxy = await startProviderNetProxy([{ host: "127.0.0.1", port: upstream.port }], { port: 0 });
    const ended = new Promise<string>((resolve) => {
      const socket = connect(proxy.port, "127.0.0.1");
      socket.on("connect", () => socket.write(`CONNECT 127.0.0.1:${upstream.port} HTTP/1.1\r\n\r\n${HELLO}`, "latin1"));
      socket.on("close", () => resolve("closed"));
      socket.on("error", () => {});
      socket.on("data", () => { void proxy.close(); });
    });
    expect(await ended).toBe("closed");
    const again = await new Promise<string>((resolve) => {
      const socket = connect(proxy.port, "127.0.0.1");
      socket.on("connect", () => { socket.destroy(); resolve("open"); });
      socket.on("error", () => resolve("refused"));
    });
    expect(again).toBe("refused");
  });

  // The tunnel is opened to a named host through a dial that lands on a
  // local server: what is tested is what the proxy lets through.
  async function namedProxy(host: string) {
    const upstream = await echoServer("up");
    const proxy = await startProviderNetProxy([{ host, port: 443 }], { port: 0 },
      () => connect({ host: "127.0.0.1", port: upstream.port, allowHalfOpen: true }));
    cleanups.push(() => proxy.close());
    return { proxy, upstream };
  }
  const tunnel = (proxy: ProviderNetProxy, host: string, hello: Buffer, pieces = 1) =>
    new Promise<{ data: string; ended: string }>((resolve) => {
      const socket = connect(proxy.port, "127.0.0.1");
      let data = "";
      socket.on("connect", () => socket.write(`CONNECT ${host}:443 HTTP/1.1\r\n\r\n`));
      socket.on("data", (chunk) => {
        const first = data === "";
        data += chunk.toString("latin1");
        if (first) {
          const step = Math.ceil(hello.length / pieces);
          for (let at = 0; at < hello.length; at += step) socket.write(hello.subarray(at, at + step));
        }
        if (data.endsWith(`up:${hello.toString("latin1")}`)) { socket.destroy(); resolve({ data, ended: "match" }); }
      });
      socket.on("end", () => resolve({ data, ended: "end" }));
      socket.on("error", () => resolve({ data, ended: "error" }));
      setTimeout(() => resolve({ data, ended: "timeout" }), 5_000);
    });

  test("a tunnel passes when the TLS handshake names the host of the CONNECT request", async () => {
    const { proxy, upstream } = await namedProxy("api.example.org");
    const hello = clientHello({ serverName: "api.example.org" });
    expect((await tunnel(proxy, "api.example.org", hello)).ended).toBe("match");
    // Case and a trailing dot do not make another host.
    expect((await tunnel(proxy, "api.example.org", clientHello({ serverName: "API.Example.ORG" }))).ended).toBe("match");
    // Delivered in small pieces and over several TLS records.
    expect((await tunnel(proxy, "api.example.org", hello, 7)).ended).toBe("match");
    expect((await tunnel(proxy, "api.example.org", clientHello({ serverName: "api.example.org", recordSize: 20 }))).ended).toBe("match");
    expect(upstream.sockets.length).toBe(4);
    expect(proxy.refusedCount()).toBe(0);
    expect(proxy.allowedCount()).toBe(4);
  });

  test.each([
    ["another site's name", clientHello({ serverName: "example.com" }), "api.example.org:443: the TLS handshake names example.com"],
    ["no server name", clientHello(), "api.example.org:443: the TLS handshake names no server"],
    ["an Encrypted Client Hello", clientHello({ serverName: "api.example.org", ech: true }), "api.example.org:443: the TLS handshake hides its server name (Encrypted Client Hello)"],
    ["two server names", clientHello({ serverName: "api.example.org", extra: [serverNameExtension("example.com")] }), "api.example.org:443: the tunnel did not start with a TLS handshake (malformed ClientHello)"],
    ["plain HTTP inside the tunnel", Buffer.from("GET / HTTP/1.1\r\nHost: example.com\r\n\r\n"), "api.example.org:443: the tunnel did not start with a TLS handshake (not a TLS handshake)"],
  ])("a tunnel whose handshake carries %s is reset, counted, and nothing reaches the target", async (_label, hello, refusal) => {
    const { proxy, upstream } = await namedProxy("api.example.org");
    const result = await tunnel(proxy, "api.example.org", hello);
    expect(result.data).toBe("HTTP/1.1 200 Connection Established\r\n\r\n");
    expect(result.ended).not.toBe("match");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(upstream.sockets.every((socket) => socket.bytesRead === 0)).toBe(true);
    expect(proxy.refused()).toEqual([refusal]);
    expect(proxy.refusedCount()).toBe(1);
    expect(proxy.allowedCount()).toBe(0);
  });

  test("a real TLS client's handshake passes for its own server name and not for another", async () => {
    const { proxy } = await namedProxy("api.example.org");
    const viaProxy = (servername: string) => new Promise<string>((resolve) => {
      const socket = connect(proxy.port, "127.0.0.1");
      socket.once("data", () => {
        const tls = tlsConnect({ socket, servername });
        tls.on("error", () => {});
        setTimeout(() => { tls.destroy(); socket.destroy(); resolve("sent"); }, 400);
      });
      socket.on("error", () => {});
      socket.write("CONNECT api.example.org:443 HTTP/1.1\r\n\r\n");
    });
    await viaProxy("api.example.org");
    expect(proxy.allowedCount()).toBe(1);
    expect(proxy.refusedCount()).toBe(0);
    await viaProxy("example.com");
    expect(proxy.refused()).toEqual(["api.example.org:443: the TLS handshake names example.com"]);
  });

  test("more distinct refusals than the cap are reported as an overflow", async () => {
    const proxy = await proxyFor([{ host: "example.com", port: 443 }]);
    expect(proxy.refusedOverflow()).toBe(false);
    for (let index = 0; index < 52; index++) {
      await exchange({ port: proxy.port }, `CONNECT host-${index}.example:443 HTTP/1.1\r\n\r\n`, "\n\nnever");
    }
    expect(proxy.refused()).toHaveLength(50);
    expect(proxy.refusedCount()).toBe(52);
    expect(proxy.refusedOverflow()).toBe(true);
  }, 30_000);
});
