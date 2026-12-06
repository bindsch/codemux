/** Shared pieces of the provider-net proxy tests: a ClientHello for IP
 * targets, an echo server, a proxy that is closed after the test, and one
 * request/response exchange with the proxy. */
import { afterEach } from "bun:test";
import { createServer, connect, type AddressInfo, type Server, type Socket } from "node:net";
import { startProviderNetProxy, type ProviderNetProxy } from "../../src/provider-net-proxy.js";
import { clientHello } from "./client-hello.js";

export const HELLO = clientHello().toString("latin1");

export const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

/** A TCP server that answers each chunk with `tag:<chunk>`. */
export async function echoServer(tag: string): Promise<{ port: number; server: Server; sockets: Socket[] }> {
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    socket.on("data", (chunk) => socket.write(`${tag}:${chunk.toString("latin1")}`, "latin1"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); }));
  return { port: (server.address() as AddressInfo).port, server, sockets };
}

export async function proxyFor(allowed: { host: string; port: number; plain?: boolean }[]): Promise<ProviderNetProxy> {
  const proxy = await startProviderNetProxy(allowed, { port: 0 });
  cleanups.push(() => proxy.close());
  return proxy;
}

/** Send `request` to the proxy and collect what comes back until `until`
 * is seen, the peer ends, or the socket fails. */
export function exchange(where: { port: number } | { path: string }, request: string, until: string, then?: string):
Promise<{ data: string; ended: "end" | "error" | "match" }> {
  return new Promise((resolve) => {
    const socket = "path" in where ? connect(where.path) : connect(where.port, "127.0.0.1");
    let data = "";
    let sent = false;
    const done = (ended: "end" | "error" | "match") => { socket.destroy(); resolve({ data, ended }); };
    socket.on("connect", () => socket.write(request, "latin1"));
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
      if (then !== undefined && !sent && data.includes("\r\n\r\n")) { sent = true; socket.write(then, "latin1"); }
      if (data.includes(until)) done("match");
    });
    socket.on("end", () => done("end"));
    socket.on("error", () => done("error"));
    setTimeout(() => done("error"), 5_000);
  });
}

