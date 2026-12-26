// The forwarding proxy behind the Claude refresh guard
// (src/claude-refresh-guard.ts).
//
// It forwards every connection except one to a refused host: the hosts
// that serve Claude Code's OAuth token endpoint. A refused request is
// answered 403 with no body the client could read as an OAuth answer, and
// nothing of it is read past the request head or sent anywhere.
//
// Two request forms are served, decided by the first request on a
// connection, after which the connection is a byte tunnel:
//   CONNECT host:port          HTTPS; no TLS is intercepted
//   METHOD http://host:port/…  plain HTTP, sent on in origin form with
//                              `Connection: close`
// With an upstream proxy the first request head goes to that proxy, and no
// later request on the connection reaches it unread. A CONNECT head goes
// unchanged and client bytes follow only after the upstream answers 2xx,
// when they are inside the tunnel; any other answer is passed back and
// the connection ends. A plain-HTTP head goes with `Connection: close` in
// place of the client's connection headers. With or without an upstream
// proxy, a plain-HTTP head is followed by its one body and nothing more:
// the bytes its Content-Length declares, or a chunked body up to its last
// chunk. A head whose body length cannot be told (both headers, two
// lengths, another transfer coding) is answered 400. The proxy adds no
// credentials of its own (review 25): it listens on loopback without a
// login, so credentials it added would be lent to every local process.
// The child sends the upstream's credentials itself, from the proxy URL
// the guard gives it (claude-refresh-guard.ts).
import { connect, createServer, type Server, type Socket } from "node:net";
import { originForm, parseProxyRequest, plainBodyLength } from "./provider-net-proxy.js";

export interface RefreshGuardUpstream {
  host: string;
  port: number;
  /** The `user:password` part of the upstream URL, as written there. The
   * child's proxy URL carries it; the proxy itself never reads it. */
  userinfo?: string;
  /** Hosts the child's own NO_PROXY reached without the upstream proxy.
   * The guard dials them directly, as the child did before the guard
   * took its proxy variables (review 29). */
  direct?: (host: string) => boolean;
}

/** Ends the client after the bytes already written to it have been sent.
 * A destroy at once would drop what is still in its write buffer. No
 * timer cuts a slow reader short: the socket goes when the client has
 * read the rest, when it closes, or when the proxy closes. */
function endAfterFlush(client: Socket): void {
  if (client.destroyed) return;
  if (client.writableFinished) { client.destroy(); return; }
  client.once("finish", () => client.destroy());
  client.end();
}

export interface RefreshGuardProxy {
  port: number;
  refusedCount(): number;
  close(): Promise<void>;
}

const MAX_HEAD_BYTES = 64 * 1024;
const HEAD_TIMEOUT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 30_000;
const REFUSAL_LINGER_MS = 5_000;

function answer(client: Socket, status: string, detail: string): void {
  const body = `codemux: ${detail}\n`;
  client.end(
    `HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n` +
      `Connection: close\r\n\r\n${body}`,
    () => client.destroy()
  );
  setTimeout(() => client.destroy(), REFUSAL_LINGER_MS).unref();
}

/** The host a request head names when the proxy cannot serve its form (an
 * absolute `https://` URL sent without CONNECT). Only used to refuse. */
function absoluteHttpsHost(head: string): string | null {
  const match = /^[A-Z]+ https:\/\/([^/?#@\s\\:]+)(?::\d+)?[/?\s]/i.exec(head);
  return match === null ? null : match[1]!.toLowerCase();
}

function pipeBoth(client: Socket, upstream: Socket): void {
  client.pipe(upstream);
  upstream.pipe(client);
}

/** A plain-HTTP request head for the upstream proxy: as the client sent
 * it, except that the connection ends after this one request. A second
 * request on a kept-alive connection would reach the upstream unread. */
function singleRequestHead(head: Buffer, end: number): Buffer {
  const lines = head.subarray(0, end).toString("latin1").split("\r\n")
    .filter((line, index) => index === 0 || !/^(proxy-connection|connection):/i.test(line));
  return Buffer.from(`${[...lines, "Connection: close", "Proxy-Connection: close"].join("\r\n")}\r\n\r\n`, "latin1");
}

/**
 * How much of each chunk of client bytes belongs to the body of the one
 * plain-HTTP request whose head this is: a function that returns the
 * count for the next chunk, and 0 once the body has ended. Null when the
 * head does not state the body's length in one way: a Content-Length
 * beside a Transfer-Encoding, two lengths, a malformed one, or a transfer
 * coding other than `chunked`. A chunked body ends after its last chunk
 * and trailer lines; framing this reader cannot follow ends it at once.
 */
export function plainBodyTaker(headText: string): ((chunk: Buffer) => number) | null {
  const lines = headText.split("\r\n").slice(1);
  const codings = lines.filter((line) => /^transfer-encoding:/i.test(line));
  if (codings.length === 0) {
    const length = plainBodyLength(headText);
    if (length === null) return null;
    let remaining = length;
    return (chunk) => { const count = Math.min(remaining, chunk.length); remaining -= count; return count; };
  }
  if (codings.length > 1 || !/^transfer-encoding:[ \t]*chunked[ \t]*$/i.test(codings[0]!)) return null;
  if (lines.some((line) => /^content-length:/i.test(line))) return null;
  // "size": a chunk-size line; "data": chunk bytes; "after": the line end
  // behind them; "trailer": the lines after the last chunk; "done".
  let state: "size" | "data" | "after" | "trailer" | "done" = "size";
  let line = "";
  let left = 0;
  return (chunk) => {
    let at = 0;
    while (at < chunk.length && state !== "done") {
      if (state === "data") {
        const count = Math.min(left, chunk.length - at);
        at += count;
        left -= count;
        if (left === 0) state = "after";
        continue;
      }
      const byte = chunk[at++]!;
      if (byte !== 0x0a) {
        line += String.fromCharCode(byte);
        if (line.length > 4096) state = "done";
        continue;
      }
      const text = line.endsWith("\r") ? line.slice(0, -1) : line;
      line = "";
      if (state === "after") state = text === "" ? "size" : "done";
      else if (state === "trailer") { if (text === "") state = "done"; }
      else {
        const size = /^([0-9a-f]{1,12})(?:[ \t]*;.*)?$/i.exec(text);
        left = size === null ? 0 : Number.parseInt(size[1]!, 16);
        state = size === null ? "done" : left === 0 ? "trailer" : "data";
      }
    }
    return at;
  };
}

/** A CONNECT through the upstream proxy. The head goes on as sent. Until
 * the upstream answers 2xx the connection to it is plain HTTP, where it
 * would read a second request, so nothing more of the client's is sent
 * before that answer. Any other answer goes back to the client with
 * `Connection: close`, and nothing the client sends afterwards is read. */
function tunnelAfterUpstreamAccepts(client: Socket, socket: Socket, head: Buffer, end: number): void {
  socket.write(head.subarray(0, end + 4));
  let reply = Buffer.alloc(0);
  const onReply = (chunk: Buffer): void => {
    reply = Buffer.concat([reply, chunk]);
    const replyEnd = reply.indexOf("\r\n\r\n");
    if (replyEnd < 0 && reply.length <= MAX_HEAD_BYTES) return;
    socket.off("data", onReply);
    if (replyEnd < 0) {
      socket.destroy();
      answer(client, "502 Bad Gateway", "the upstream proxy's answer head is too large");
      return;
    }
    const lines = reply.subarray(0, replyEnd).toString("latin1").split("\r\n");
    if (/^HTTP\/1\.[01] 2\d\d(?: |$)/.test(lines[0]!)) {
      client.write(reply);
      const rest = head.subarray(end + 4);
      if (rest.length > 0) socket.write(rest);
      pipeBoth(client, socket);
      client.resume();
      return;
    }
    const kept = lines.filter((line, index) => index === 0 || !/^(proxy-connection|connection):/i.test(line));
    client.write(Buffer.from(`${[...kept, "Connection: close"].join("\r\n")}\r\n\r\n`, "latin1"));
    client.write(reply.subarray(replyEnd + 4));
    // One way only: the client stays paused, so a later request is never read.
    socket.pipe(client);
    setTimeout(() => { socket.destroy(); client.destroy(); }, REFUSAL_LINGER_MS).unref();
  };
  socket.on("data", onReply);
}

/** Start the proxy on a free loopback port. `dial` exists for tests. */
export async function startRefreshGuardProxy(
  refusedHosts: readonly string[],
  upstream: RefreshGuardUpstream | null = null,
  dial: (host: string, port: number) => Socket = (host, port) => connect({ host, port })
): Promise<RefreshGuardProxy> {
  const refused = new Set(refusedHosts.map((host) => host.toLowerCase()));
  const open = new Set<Socket>();
  let refusedTotal = 0;

  const server: Server = createServer((client) => {
    // Nothing of the proxy keeps the codemux process alive.
    client.unref();
    open.add(client);
    let head = Buffer.alloc(0);
    const headTimer = setTimeout(() => client.destroy(), HEAD_TIMEOUT_MS);
    headTimer.unref();
    client.on("close", () => { clearTimeout(headTimer); open.delete(client); });
    client.on("error", () => client.destroy());
    const onData = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0 ? head.length > MAX_HEAD_BYTES : end + 4 > MAX_HEAD_BYTES) {
        clearTimeout(headTimer);
        client.off("data", onData);
        answer(client, "431 Request Header Fields Too Large", "request head too large");
        return;
      }
      if (end < 0) return;
      clearTimeout(headTimer);
      client.off("data", onData);
      client.pause();
      const headText = head.subarray(0, end + 2).toString("latin1");
      const request = parseProxyRequest(headText);
      const host = request?.target.host ?? absoluteHttpsHost(headText);
      if (host !== null && refused.has(host)) {
        refusedTotal++;
        answer(client, "403 Forbidden", "this launch shares the Claude login and does not refresh it");
        return;
      }
      if (request === null) {
        answer(client, "400 Bad Request", "not a proxy request this proxy serves");
        return;
      }
      const take = request.connect ? null : plainBodyTaker(headText);
      if (!request.connect && take === null) {
        answer(client, "400 Bad Request", "the length of this plain-HTTP request's body cannot be told from its head");
        return;
      }
      const via = upstream !== null && upstream.direct?.(request.target.host) !== true ? upstream : null;
      const socket = via === null ? dial(request.target.host, request.target.port) : dial(via.host, via.port);
      socket.unref();
      open.add(socket);
      const connectTimer = setTimeout(() => socket.destroy(new Error("connect timeout")), CONNECT_TIMEOUT_MS);
      connectTimer.unref();
      let established = false;
      // A clean end of the upstream leaves the client its unsent bytes; an error does not.
      socket.on("close", (hadError) => { clearTimeout(connectTimer); open.delete(socket); if (!hadError) endAfterFlush(client); else if (established) client.destroy(); });
      client.on("close", () => socket.destroy());
      socket.on("error", () => {
        clearTimeout(connectTimer);
        if (!established) answer(client, "502 Bad Gateway", `could not reach ${request.target.host}:${request.target.port}`);
        else client.destroy();
      });
      socket.once("connect", () => {
        clearTimeout(connectTimer);
        established = true;
        const rest = head.subarray(end + 4);
        // The upstream proxy answers a CONNECT itself, credentials and all.
        if (via !== null && request.connect) { tunnelAfterUpstreamAccepts(client, socket, head, end); return; }
        if (take === null) {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (rest.length > 0) socket.write(rest);
          pipeBoth(client, socket);
        } else {
          // Plain HTTP: the head and its one body go on, and nothing after
          // them. A second request sent on the connection would reach the
          // upstream unread, whatever `Connection: close` asks of it
          // (review a35).
          socket.write(via !== null ? singleRequestHead(head, end) : originForm(head, end, request.target));
          const pass = (chunk: Buffer): void => {
            const part = chunk.subarray(0, take(chunk));
            if (part.length > 0 && !socket.write(part)) {
              client.pause();
              socket.once("drain", () => client.resume());
            }
          };
          pass(rest);
          client.on("data", pass);
          client.on("end", () => { if (!socket.destroyed) socket.end(); });
          socket.pipe(client);
        }
        client.resume();
      });
    };
    client.on("data", onData);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  server.unref();
  return {
    port: (server.address() as { port: number }).port,
    refusedCount: () => refusedTotal,
    close: () => new Promise<void>((resolve) => {
      for (const socket of open) socket.destroy();
      server.close(() => resolve());
    }),
  };
}
