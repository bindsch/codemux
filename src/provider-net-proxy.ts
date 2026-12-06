// The filtering proxy behind `--sandbox-provider-net`.
//
// The sandbox runs with the network off and one way out: a loopback port
// (scode 0.7.0 `--net-proxy-port`) that reaches this proxy. The proxy runs
// in the codemux process, outside the sandbox, and forwards a connection
// only when its target is on the allowlist: the harness's model provider
// hosts. Everything else is answered 403 and counted.
//
// Two request forms are served, both decided by the first request on a
// connection, after which the connection is a byte tunnel to that one
// target. A plain-HTTP request is forwarded in origin form with
// `Connection: close` and exactly the body its Content-Length states: one
// request per connection, and nothing a client appends reaches the target.
// Nothing leaves for a host that is not on the list:
//   CONNECT host:port          the HTTPS case; the proxy reads the server
//                              name of the TLS handshake, which must be
//                              that host, and nothing after it
//   METHOD http://host:port/…  plain HTTP, for an http:// provider override
// No TLS is intercepted and no payload is inspected. A target that is
// allowed is allowed for every use of it, by the harness and by any
// command the agent runs. The check is the host name of the request: a
// host that shares a front end with other services can lead to them
// (src/provider-net.ts refuses the harnesses where that was shown).
import { createServer, connect, type Server, type Socket } from "node:net";
import { clientHelloRefusal, readClientHello } from "./provider-net-tls.js";

export interface ProviderNetTarget {
  /** Lowercase host name or IP literal, without brackets. */
  host: string;
  port: number;
  /** True for an `http://` endpoint: reached by a plain-HTTP proxy
   * request only. Absent for `https://`: reached by CONNECT only. One
   * port never answers both ways. */
  plain?: boolean;
}

export interface ProviderNetProxy {
  /** macOS: the loopback TCP port the proxy listens on. Linux: the port
   * number the relay inside the sandbox listens on. */
  port: number;
  /** Linux: the Unix socket the proxy listens on; undefined on macOS. */
  socketPath?: string;
  /** What was refused so far, first seen first, capped: `host:port` for a
   * target outside the list, `host:port: <reason>` for a tunnel to a
   * listed target whose TLS handshake did not name it. */
  refused(): string[];
  /** Whether more distinct refusals happened than `refused()` holds. */
  refusedOverflow(): boolean;
  refusedCount(): number;
  allowedCount(): number;
  close(): Promise<void>;
}

const MAX_HEAD_BYTES = 16 * 1024;
const HEAD_TIMEOUT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 30_000;
const MAX_REFUSED_NAMES = 50;
const REFUSAL_LINGER_MS = 5_000;
const END_LINGER_MS = 30_000;

export function targetKey(target: ProviderNetTarget): string {
  return `${target.host}:${target.port}`;
}

/** The allowlist entry: the target and the one way it may be reached. */
function allowKey(target: ProviderNetTarget, plain: boolean): string {
  return `${plain ? "http" : "https"} ${targetKey(target)}`;
}

/** The target of a URL as the proxy compares it: lowercase host without
 * brackets or a trailing dot, and the explicit or default port. Null for
 * anything that is not an http(s) URL. */
export function targetOfUrl(url: string): ProviderNetTarget | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  const host = normalizeHost(parsed.hostname);
  if (host === null) return null;
  const port = parsed.port === "" ? (parsed.protocol === "https:" ? 443 : 80) : Number(parsed.port);
  if (port < 1 || port > 65535) return null;
  return parsed.protocol === "http:" ? { host, port, plain: true } : { host, port };
}

function normalizeHost(raw: string): string | null {
  let host = raw.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  // Printable, no separators: the value is compared, logged and dialed.
  return /^[a-z0-9._:-]{1,253}$/.test(host) ? host : null;
}

/** Parse `host:port` of a CONNECT request (`[v6]:port` included). */
function parseAuthority(authority: string): ProviderNetTarget | null {
  const match = /^(\[[0-9a-fA-F:.]+\]|[^:\s\[\]]+):(\d{1,5})$/.exec(authority);
  if (match === null) return null;
  const host = normalizeHost(match[1]!);
  const port = Number(match[2]);
  if (host === null || port < 1 || port > 65535) return null;
  return { host, port };
}

/** The target the first request names, and whether the head is forwarded
 * (plain HTTP) or answered by the proxy itself (CONNECT). */
export function parseProxyRequest(head: string): { target: ProviderNetTarget; connect: boolean } | null {
  const line = head.slice(0, head.indexOf("\r\n"));
  const parts = line.split(" ");
  if (parts.length !== 3 || !/^HTTP\/1\.[01]$/.test(parts[2]!)) return null;
  const [method, uri] = parts as [string, string, string];
  if (method === "CONNECT") {
    const target = parseAuthority(uri);
    return target === null ? null : { target, connect: true };
  }
  // No user part in the authority: the Host header is rebuilt from it.
  if (!/^[A-Z]+$/.test(method) || !/^http:\/\/[^/?#@\s\\]+([/?]|$)/.test(uri) || uri.includes("\\")) return null;
  const target = targetOfUrl(uri);
  return target === null ? null : { target: { host: target.host, port: target.port }, connect: false };
}

/** A plain-HTTP proxy request rewritten for the origin server: the request
 * line carries the path, since many servers take an absolute URL for the
 * route itself; the Host header is the target the proxy checked, in its
 * canonical spelling, whatever the client sent (a server with several virtual hosts
 * picks the site by that header, and the client must not pick another);
 * and `Connection: close` replaces the client's connection headers. One
 * request per connection: the next request on a kept-alive connection
 * would reach the same target with its absolute URL unread. */
export function originForm(head: Buffer, end: number, target: ProviderNetTarget): Buffer {
  const lines = head.subarray(0, end).toString("latin1").split("\r\n");
  const [method, uri, version] = lines[0]!.split(" ") as [string, string, string];
  const rest = uri.slice("http://".length);
  const slash = rest.search(/[/?]/);
  // From the target the allowlist matched, never from the client's own
  // spelling of it (`0177.0.0.1` parses to 127.0.0.1 but is another name).
  const name = target.host.includes(":") ? `[${target.host}]` : target.host;
  const authority = target.port === 80 ? name : `${name}:${target.port}`;
  const path = slash < 0 ? "/" : rest[slash] === "?" ? `/${rest.slice(slash)}` : rest.slice(slash);
  const headers = lines.slice(1).filter((line) => !/^(host|proxy-connection|connection|proxy-authorization):/i.test(line));
  const rewritten = [`${method} ${path} ${version}`, `Host: ${authority}`, ...headers, "Connection: close"].join("\r\n");
  return Buffer.from(`${rewritten}\r\n\r\n`, "latin1");
}

/** Whether the head of a plain-HTTP request is framed strictly: lines end
 * in CRLF and hold no other carriage return, line feed or control byte,
 * and each header is `name: value` with a token name and no space before
 * the colon. The proxy forwards such a head to a server that may read
 * looser framing than the proxy does (a bare line feed as a line end, a
 * name with a trailing space): what the proxy does not read exactly as the
 * server will, it does not forward. */
export function strictPlainHead(headText: string): boolean {
  const lines = headText.split("\r\n");
  if (!/^[A-Z]+ [\x21-\x7e]+ HTTP\/1\.[01]$/.test(lines[0] ?? "")) return false;
  return lines.slice(1).every((line) => /^[!#$%&'*+.^_`|~0-9A-Za-z-]+:[\x20-\x7e\x80-\xff\t]*$/.test(line));
}

/** The body length of a plain-HTTP request, which bounds what the proxy
 * forwards after the head: exactly one request, so a second request sent
 * on the same connection never reaches the target unread. Null when the
 * length cannot be told from one valid Content-Length header (a chunked
 * body, two lengths, a malformed one): such a request is refused. */
export function plainBodyLength(headText: string): number | null {
  const lines = headText.split("\r\n").slice(1);
  if (lines.some((line) => /^transfer-encoding:/i.test(line))) return null;
  const lengths = lines.filter((line) => /^content-length:/i.test(line)).map((line) => line.slice(line.indexOf(":") + 1).trim());
  if (lengths.length === 0) return 0;
  if (lengths.length > 1 || !/^\d{1,15}$/.test(lengths[0]!)) return null;
  return Number(lengths[0]);
}

/** Copy `source` to `sink`, at most `limit` bytes, pausing the source while
 * the sink is full. A clean end of the source ends the sink; an error is
 * the caller's to handle, and never becomes a clean end here. */
function forward(source: Socket, sink: Socket, limit = Number.POSITIVE_INFINITY): void {
  let left = limit;
  source.on("data", (chunk: Buffer) => {
    const part = chunk.length > left ? chunk.subarray(0, left) : chunk;
    left -= part.length;
    if (part.length > 0 && !sink.write(part)) {
      source.pause();
      sink.once("drain", () => source.resume());
    }
  });
  source.on("end", () => { if (!sink.destroyed) sink.end(); });
}

/** End a client connection after an error: a TCP reset on macOS. On
 * Linux the client is a Unix socket, which has no reset (and where the
 * call can throw), so the connection is destroyed. */
function resetClient(client: Socket): void {
  try {
    client.resetAndDestroy();
  } catch {
    client.destroy();
  }
  if (!client.destroyed) client.destroy();
}

function refuse(client: Socket, status: string, detail: string): void {
  const body = `codemux provider-net: ${detail}\n`;
  // The answer, then the whole connection: with half-open connections a
  // client that never ends its own side would otherwise stay open forever.
  client.end(
    `HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n` +
      `Connection: close\r\n\r\n${body}`,
    () => client.destroy()
  );
  setTimeout(() => client.destroy(), REFUSAL_LINGER_MS).unref();
}

/** Start the proxy. `listen` is a loopback port request (`{ port: 0 }`
 * picks a free one) or a Unix socket path. `dial` exists for tests. */
export async function startProviderNetProxy(
  allowed: readonly ProviderNetTarget[],
  listen: { port: number } | { socketPath: string; relayPort: number },
  dial: (target: ProviderNetTarget) => Socket = (target) => connect({ host: target.host, port: target.port, allowHalfOpen: true })
): Promise<ProviderNetProxy> {
  const allow = new Set(allowed.map((target) => allowKey(target, target.plain === true)));
  const refusedNames: string[] = [];
  let refusedTotal = 0;
  let refusedOverflow = false;
  let allowedTotal = 0;
  const open = new Set<Socket>();
  const noteRefusal = (name: string): void => {
    refusedTotal++;
    if (refusedNames.includes(name)) return;
    if (refusedNames.length < MAX_REFUSED_NAMES) refusedNames.push(name);
    else refusedOverflow = true;
  };

  // Half-open on both sides: a client that finishes sending and waits for
  // the reply must still get it.
  const server: Server = createServer({ allowHalfOpen: true }, (client) => {
    // Neither a connection nor a timer of the proxy keeps the codemux
    // process alive: when the run is over, an open tunnel or a client that
    // never finished its request must not delay the exit.
    client.unref();
    open.add(client);
    let head = Buffer.alloc(0);
    const headTimer = setTimeout(() => client.destroy(), HEAD_TIMEOUT_MS);
    headTimer.unref();
    client.on("close", () => { clearTimeout(headTimer); open.delete(client); });
    client.on("error", () => client.destroy());
    // A client may finish sending before the target is connected: the end
    // is remembered here and passed on once forwarding starts.
    let clientEnded = false;
    client.once("end", () => { clientEnded = true; });
    const onData = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      // The limit holds whether or not the terminator arrived in the same chunk.
      if (end < 0 ? head.length > MAX_HEAD_BYTES : end + 4 > MAX_HEAD_BYTES) {
        clearTimeout(headTimer);
        client.off("data", onData);
        refuse(client, "431 Request Header Fields Too Large", "request head too large");
        return;
      }
      if (end < 0) return;
      clearTimeout(headTimer);
      client.off("data", onData);
      client.pause();
      const request = parseProxyRequest(head.subarray(0, end + 2).toString("latin1"));
      if (request === null) {
        refuse(client, "400 Bad Request", "not a proxy request this proxy serves");
        return;
      }
      const key = targetKey(request.target);
      if (!allow.has(allowKey(request.target, !request.connect))) {
        // The other way to a listed target is refused like any other target.
        const listed = allow.has(allowKey(request.target, request.connect));
        noteRefusal(listed ? `${key}: ${request.connect ? "a tunnel to an http:// endpoint" : "plain HTTP to an https:// endpoint"}` : key);
        refuse(client, "403 Forbidden", `${key} is not a provider host of this run${listed ? " by this kind of request" : ""}`);
        return;
      }
      // Plain HTTP: strictly framed, one request with a known body length.
      if (!request.connect && !strictPlainHead(head.subarray(0, end).toString("latin1"))) {
        refuse(client, "400 Bad Request", "a plain-HTTP request needs strictly framed headers");
        return;
      }
      const bodyLength = request.connect ? 0 : plainBodyLength(head.subarray(0, end).toString("latin1"));
      if (bodyLength === null) {
        refuse(client, "411 Length Required", "a plain-HTTP request needs one Content-Length header and no Transfer-Encoding");
        return;
      }
      allowedTotal++;
      const upstream = dial(request.target);
      upstream.unref();
      open.add(upstream);
      const connectTimer = setTimeout(() => upstream.destroy(new Error("connect timeout")), CONNECT_TIMEOUT_MS);
      connectTimer.unref();
      upstream.on("close", () => { clearTimeout(connectTimer); open.delete(upstream); });
      let established = false;
      upstream.once("connect", () => {
        clearTimeout(connectTimer);
        established = true;
        forward(upstream, client);
        // The target finished its side: a client that keeps its own side
        // open has nothing left to wait for.
        upstream.once("end", () => setTimeout(() => { client.destroy(); upstream.destroy(); }, END_LINGER_MS).unref());
        if (!request.connect) {
          // Plain HTTP: the request goes to the target as an origin
          // server expects it (see originForm), with exactly its body.
          // Whatever the client sends after that is dropped here.
          const early = head.subarray(end + 4, end + 4 + bodyLength);
          upstream.write(Buffer.concat([originForm(head, end, request.target), early]));
          forward(client, upstream, bodyLength - early.length);
          if (clientEnded) upstream.end();
          client.resume();
          return;
        }
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        // The tunnel carries nothing to the target until the client's TLS
        // handshake names that same host (src/provider-net-tls.ts).
        let hello = head.subarray(end + 4);
        const helloTimer = setTimeout(() => { client.destroy(); upstream.destroy(); }, HEAD_TIMEOUT_MS);
        helloTimer.unref();
        client.once("close", () => clearTimeout(helloTimer));
        const onHello = (chunk: Buffer | null): void => {
          if (chunk !== null) hello = Buffer.concat([hello, chunk]);
          const verdict = readClientHello(hello);
          if (verdict.state === "incomplete") return;
          clearTimeout(helloTimer);
          client.off("data", onHelloData);
          const reason = clientHelloRefusal(verdict, request.target.host);
          if (reason !== null) {
            allowedTotal--;
            noteRefusal(`${key}: ${reason}`);
            upstream.destroy();
            resetClient(client);
            return;
          }
          client.pause();
          upstream.write(hello);
          forward(client, upstream);
          if (clientEnded) upstream.end();
          client.resume();
        };
        const onHelloData = (chunk: Buffer): void => onHello(chunk);
        client.on("data", onHelloData);
        client.resume();
        if (hello.length > 0) onHello(null);
      });
      upstream.on("error", () => {
        clearTimeout(connectTimer);
        if (!established) {
          // Nothing was sent to the client yet: an HTTP answer is valid.
          refuse(client, "502 Bad Gateway", `could not reach ${key}`);
        } else {
          // The tunnel is open, so every byte to the client is tunnel
          // data: a reset, never an HTTP answer and never a clean end the
          // client could take for the end of a reply. Over the Linux Unix
          // socket there is no reset, so the client sees the stream end;
          // TLS detects that cut, and a plain-HTTP reply without a length
          // does not.
          resetClient(client);
        }
      });
      client.on("error", () => upstream.destroy());
      client.on("close", () => upstream.destroy());
    };
    client.on("data", onData);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    if ("socketPath" in listen) server.listen(listen.socketPath, () => resolve());
    else server.listen(listen.port, "127.0.0.1", () => resolve());
  });
  // The proxy never keeps the codemux process alive on its own.
  server.unref();
  const address = server.address();
  const port = "socketPath" in listen ? listen.relayPort : (address as { port: number }).port;
  return {
    port,
    ...("socketPath" in listen ? { socketPath: listen.socketPath } : {}),
    refused: () => [...refusedNames],
    refusedOverflow: () => refusedOverflow,
    refusedCount: () => refusedTotal,
    allowedCount: () => allowedTotal,
    close: () => new Promise<void>((resolve) => {
      for (const socket of open) socket.destroy();
      server.close(() => resolve());
    }),
  };
}
