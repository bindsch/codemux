// What the provider-net proxy reads of a TLS handshake: the server name
// the client asks for, in the clear, in its first message.
//
// A CONNECT request names a host, but the tunnel behind it is opaque.
// Providers sit behind shared front ends (a CDN serves many sites from
// the same addresses), and the front end picks the site by the server
// name of the TLS handshake, not by the address. A client that asked the
// proxy for an allowed host and then named another site in its handshake
// reached that site (shown on 2026-12-06: example.com through
// api.openai.com). So the proxy reads the ClientHello and forwards the
// tunnel only when its server name is the host of the CONNECT request.
//
// Two things a client could do to hide the name are refused as well: a
// handshake without a server name (except to an IP literal, which has
// none), and the Encrypted Client Hello extension, whose inner name the
// proxy cannot read.
//
// What stays outside this check: the HTTP Host header inside TLS. With
// the right server name and another Host, the front ends measured for the
// hosts on codemux's lists answer 403, 404 or 421; Google's answers 200,
// which is why the Google-served harnesses have no list
// (src/provider-net.ts).

const RECORD_HANDSHAKE = 22;
const HANDSHAKE_CLIENT_HELLO = 1;
const EXTENSION_SERVER_NAME = 0;
const EXTENSION_ENCRYPTED_CLIENT_HELLO = 0xfe0d;
/** A ClientHello with post-quantum key shares is under 2 KiB; the bound
 * only stops a client from making the proxy buffer without end. */
export const MAX_CLIENT_HELLO_BYTES = 32 * 1024;

export type ClientHelloVerdict =
  | { state: "incomplete" }
  | { state: "invalid"; why: string }
  | { state: "hello"; serverName: string | null; encryptedClientHello: boolean };

/** Read the ClientHello at the start of `stream`, which holds the first
 * bytes a client sent into a tunnel. The message may span TLS records and
 * arrive in pieces: `incomplete` asks for more bytes. */
export function readClientHello(stream: Buffer): ClientHelloVerdict {
  // Reassemble the handshake message from consecutive handshake records.
  let offset = 0;
  const parts: Buffer[] = [];
  let have = 0;
  let need: number | null = null;
  while (need === null || have < need) {
    if (stream.length < offset + 5) return stream.length > MAX_CLIENT_HELLO_BYTES ? { state: "invalid", why: "too long" } : { state: "incomplete" };
    if (stream[offset] !== RECORD_HANDSHAKE) return { state: "invalid", why: "not a TLS handshake" };
    if (stream[offset + 1] !== 3) return { state: "invalid", why: "not a TLS record" };
    const length = stream.readUInt16BE(offset + 3);
    if (length === 0 || length > 16_384 + 256) return { state: "invalid", why: "bad record length" };
    if (stream.length < offset + 5 + length) {
      return offset + 5 + length > MAX_CLIENT_HELLO_BYTES ? { state: "invalid", why: "too long" } : { state: "incomplete" };
    }
    parts.push(stream.subarray(offset + 5, offset + 5 + length));
    have += length;
    offset += 5 + length;
    if (need === null && have >= 4) {
      const head = Buffer.concat(parts);
      if (head[0] !== HANDSHAKE_CLIENT_HELLO) return { state: "invalid", why: "not a ClientHello" };
      need = 4 + head.readUIntBE(1, 3);
      if (need > MAX_CLIENT_HELLO_BYTES) return { state: "invalid", why: "too long" };
    }
  }
  const hello = Buffer.concat(parts).subarray(4, need);
  try {
    return parseHelloBody(hello);
  } catch {
    return { state: "invalid", why: "malformed ClientHello" };
  }
}

function parseHelloBody(hello: Buffer): ClientHelloVerdict {
  let at = 2 + 32; // client version, random
  const take = (count: number): Buffer => {
    if (at + count > hello.length) throw new RangeError("short");
    const slice = hello.subarray(at, at + count);
    at += count;
    return slice;
  };
  take(take(1).readUInt8(0)); // session id
  take(take(2).readUInt16BE(0)); // cipher suites
  take(take(1).readUInt8(0)); // compression methods
  if (at === hello.length) return { state: "hello", serverName: null, encryptedClientHello: false };
  const extensions = take(take(2).readUInt16BE(0));
  if (at !== hello.length) throw new RangeError("trailing bytes");
  let serverName: string | null = null;
  let encryptedClientHello = false;
  let cursor = 0;
  let names = 0;
  while (cursor < extensions.length) {
    if (cursor + 4 > extensions.length) throw new RangeError("short extension");
    const type = extensions.readUInt16BE(cursor);
    const size = extensions.readUInt16BE(cursor + 2);
    if (cursor + 4 + size > extensions.length) throw new RangeError("short extension");
    const body = extensions.subarray(cursor + 4, cursor + 4 + size);
    cursor += 4 + size;
    if (type === EXTENSION_ENCRYPTED_CLIENT_HELLO) encryptedClientHello = true;
    if (type !== EXTENSION_SERVER_NAME) continue;
    // server_name_list: one host_name entry (type 0). Two server name
    // extensions, two entries, or another entry type are refused: the
    // front end and this reader must not be able to disagree.
    names++;
    if (names > 1 || body.length < 5 || body.readUInt16BE(0) !== body.length - 2 || body[2] !== 0 ||
        body.readUInt16BE(3) !== body.length - 5) throw new RangeError("server name");
    const name = body.subarray(5).toString("latin1");
    if (!/^[A-Za-z0-9._-]{1,253}$/.test(name)) throw new RangeError("server name");
    serverName = name.toLowerCase().replace(/\.$/, "");
  }
  return { state: "hello", serverName, encryptedClientHello };
}

/** Whether a host is an IP literal, for which TLS carries no server name. */
export function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

/** Null when the handshake may pass to `host`, else the reason it may not. */
export function clientHelloRefusal(verdict: Exclude<ClientHelloVerdict, { state: "incomplete" }>, host: string): string | null {
  if (verdict.state === "invalid") return `the tunnel did not start with a TLS handshake (${verdict.why})`;
  if (verdict.encryptedClientHello) return "the TLS handshake hides its server name (Encrypted Client Hello)";
  if (verdict.serverName === null) return isIpLiteral(host) ? null : "the TLS handshake names no server";
  return verdict.serverName === host ? null : `the TLS handshake names ${verdict.serverName}`;
}
