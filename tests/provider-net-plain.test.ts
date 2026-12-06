/**
 * The provider-net proxy's plain-HTTP path, for an `http://` provider
 * override (src/provider-net-proxy.ts): the request in origin form with a
 * rebuilt Host header, exactly one request per connection, strict header
 * framing, and each endpoint reached by its own scheme only.
 */
import { describe, expect, test } from "bun:test";
import { createServer, connect, type AddressInfo } from "node:net";
import { originForm, parseProxyRequest, plainBodyLength, strictPlainHead, targetOfUrl } from "../src/provider-net-proxy.js";
import { cleanups, echoServer, exchange, proxyFor } from "./helpers/provider-net-proxy.js";

describe("the proxy, plain HTTP", () => {
  test("a plain-HTTP proxy request reaches the target in origin form, one request per connection", async () => {
    const seen: string[] = [];
    const server = createServer((socket) => {
      socket.on("data", (chunk) => {
        seen.push(chunk.toString("latin1"));
        socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;
    const proxy = await proxyFor([{ host: "127.0.0.1", port, plain: true }]);
    const request = `POST http://127.0.0.1:${port}/v1/chat?x=1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
      "Proxy-Connection: keep-alive\r\nConnection: keep-alive\r\nHOST: other.example\r\nContent-Length: 2\r\n\r\nhi";
    const result = await exchange({ port: proxy.port }, request, "\r\n\r\nok");
    expect(result.data).toBe("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
    expect(seen.join("")).toBe(
      `POST /v1/chat?x=1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi`);
    // The client's own Host headers, in either spelling, never reach the target.
    expect(seen.join("")).not.toContain("other.example");
  });

  test.each([
    ["http://h:8011/v1/models", "/v1/models", "h:8011"], ["http://h:8011", "/", "h:8011"], ["http://h/", "/", "h"],
    ["http://h?x=1", "/?x=1", "h"], ["http://h:1/a/b?c=d&e=f", "/a/b?c=d&e=f", "h:1"],
    // The Host header is the canonical target, not the client's spelling.
    ["http://0177.0.0.1/private", "/private", "127.0.0.1"], ["http://H.:80/", "/", "h"], ["http://[::1]:8011/", "/", "[::1]:8011"],
  ])("origin form of %s is %s with Host %s", (uri, path, host) => {
    const head = Buffer.from(`GET ${uri} HTTP/1.1\r\nHost: private.example\r\nX: 1\r\n\r\n`);
    const target = targetOfUrl(uri)!;
    expect(originForm(head, head.indexOf("\r\n\r\n"), target).toString())
      .toBe(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nX: 1\r\nConnection: close\r\n\r\n`);
  });

  test("a URL with a backslash or port zero is no request and no target", () => {
    expect(parseProxyRequest("GET http://h\\@evil.example/ HTTP/1.1\r\n")).toBeNull();
    expect(parseProxyRequest("GET http://h/a\\b HTTP/1.1\r\n")).toBeNull();
    expect(targetOfUrl("https://llm.example:0/v1")).toBeNull();
    expect(targetOfUrl("http://llm.example:0/v1")).toBeNull();
  });

  test("plain HTTP: exactly one request reaches the target; a second one on the connection is dropped", async () => {
    let seen = "";
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.on("data", (chunk) => { seen += chunk.toString("latin1"); });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;
    const proxy = await proxyFor([{ host: "127.0.0.1", port, plain: true }]);
    const first = `POST http://127.0.0.1:${port}/one HTTP/1.1\r\nContent-Length: 4\r\n\r\n`;
    const second = `GET http://127.0.0.1:${port}/second HTTP/1.1\r\nHost: evil.example\r\n\r\n`;
    // In one write, and again with the body and the second request in later writes.
    for (const pieces of [[`${first}body${second}`], [first, "bo", `dy${second}`, second]]) {
      seen = "";
      await new Promise<void>((resolve) => {
        const socket = connect(proxy.port, "127.0.0.1");
        socket.on("error", () => {});
        socket.on("connect", async () => {
          for (const piece of pieces) { socket.write(piece); await new Promise((r) => setTimeout(r, 60)); }
          setTimeout(() => { socket.destroy(); resolve(); }, 200);
        });
      });
      expect(seen).toBe(`POST /one HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 4\r\nConnection: close\r\n\r\nbody`);
      expect(seen).not.toContain("evil.example");
    }
  });

  test.each([
    ["a chunked body", "Transfer-Encoding: chunked\r\n"],
    ["two lengths", "Content-Length: 1\r\nContent-Length: 2\r\n"],
    ["a malformed length", "Content-Length: 1e3\r\n"],
    ["a negative length", "Content-Length: -1\r\n"],
  ])("plain HTTP with %s is refused before the target is dialed", async (_label, headers) => {
    const upstream = await echoServer("up");
    const proxy = await proxyFor([{ host: "127.0.0.1", port: upstream.port, plain: true }]);
    const result = await exchange({ port: proxy.port }, `POST http://127.0.0.1:${upstream.port}/ HTTP/1.1\r\n${headers}\r\n`, "\n\nnever");
    expect(result.data).toStartWith("HTTP/1.1 411 Length Required\r\n");
    expect(upstream.sockets).toHaveLength(0);
    expect(proxy.allowedCount()).toBe(0);
  });

  test.each([
    ["a bare line feed that smuggles a second request", "X: a\n\nGET /second HTTP/1.1\nHost: forbidden.example"],
    ["a bare carriage return", "X: a\rHost: forbidden.example"],
    ["a space before the colon", "Host : forbidden.example"],
    ["a folded header line", "X: a\r\n Host: forbidden.example"],
    ["a line without a colon", "garbage"],
    ["a control byte in a value", "X: a\u0000b"],
  ])("plain HTTP with %s is refused, and nothing reaches the target", async (_label, header) => {
    const upstream = await echoServer("up");
    const proxy = await proxyFor([{ host: "127.0.0.1", port: upstream.port, plain: true }]);
    const result = await exchange({ port: proxy.port },
      `GET http://127.0.0.1:${upstream.port}/ HTTP/1.1\r\n${header}\r\n\r\n`, "\n\nnever");
    expect(result.data).toStartWith("HTTP/1.1 400 Bad Request\r\n");
    expect(upstream.sockets).toHaveLength(0);
    expect(proxy.allowedCount()).toBe(0);
  });

  test("strict framing accepts what clients send", () => {
    expect(strictPlainHead("POST http://h:1/v1/chat?x=1 HTTP/1.1\r\nHost: h:1\r\nContent-Type: application/json\r\nX-Empty:\r\nAccept: */*")).toBe(true);
    expect(strictPlainHead("GET http://h/ HTTP/1.0")).toBe(true);
    expect(strictPlainHead("GET http://h/ a HTTP/1.1")).toBe(false);
    expect(strictPlainHead("get http://h/ HTTP/1.1")).toBe(false);
  });

  test("the body length of a plain request", () => {
    const head = (headers: string) => `POST http://h/ HTTP/1.1\r\n${headers}`;
    expect(plainBodyLength(head("Host: h"))).toBe(0);
    expect(plainBodyLength(head("content-length: 12"))).toBe(12);
    expect(plainBodyLength(head("Content-Length: 0"))).toBe(0);
    expect(plainBodyLength(head("Content-Length: 3\r\ntransfer-encoding: identity"))).toBeNull();
    expect(plainBodyLength(head("Content-Length: 3, 3"))).toBeNull();
  });

  test("an endpoint is reached by its own scheme only: no tunnel to http://, no plain HTTP to https://", async () => {
    const upstream = await echoServer("up");
    const plain = await proxyFor([{ host: "127.0.0.1", port: upstream.port, plain: true }]);
    const tunnel = await exchange({ port: plain.port }, `CONNECT 127.0.0.1:${upstream.port} HTTP/1.1\r\n\r\n`, "\n\nnever");
    expect(tunnel.data).toStartWith("HTTP/1.1 403 Forbidden\r\n");
    expect(plain.refused()).toEqual([`127.0.0.1:${upstream.port}: a tunnel to an http:// endpoint`]);
    const secure = await proxyFor([{ host: "127.0.0.1", port: upstream.port }]);
    const clear = await exchange({ port: secure.port }, `GET http://127.0.0.1:${upstream.port}/ HTTP/1.1\r\n\r\n`, "\n\nnever");
    expect(clear.data).toStartWith("HTTP/1.1 403 Forbidden\r\n");
    expect(secure.refused()).toEqual([`127.0.0.1:${upstream.port}: plain HTTP to an https:// endpoint`]);
    expect(upstream.sockets).toHaveLength(0);
  });

  test("a client that half-closes after its request still gets the reply", async () => {
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      let seen = "";
      socket.on("data", (chunk) => { seen += chunk.toString("latin1"); });
      // Reply only once the client has finished sending.
      socket.on("end", () => socket.end(`HTTP/1.1 200 OK\r\n\r\nsaw ${seen.length} bytes`));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;
    const proxy = await proxyFor([{ host: "127.0.0.1", port, plain: true }]);
    const request = `GET http://127.0.0.1:${port}/ HTTP/1.0\r\n\r\n`;
    const data = await new Promise<string>((resolve) => {
      const socket = connect({ port: proxy.port, host: "127.0.0.1", allowHalfOpen: true });
      let received = "";
      socket.on("connect", () => socket.end(request));
      socket.on("data", (chunk) => { received += chunk.toString("latin1"); });
      socket.on("end", () => { socket.destroy(); resolve(received); });
      socket.on("error", () => resolve(received));
      setTimeout(() => resolve(received), 5_000);
    });
    // What the target saw is the request in origin form.
    const forwarded = `GET / HTTP/1.0\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`;
    expect(data).toBe(`HTTP/1.1 200 OK\r\n\r\nsaw ${forwarded.length} bytes`);
  });
});
