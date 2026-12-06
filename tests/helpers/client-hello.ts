/** A TLS ClientHello built byte by byte, for the provider-net proxy tests
 * (src/provider-net-tls.ts): the server name, an Encrypted Client Hello
 * extension, a second server name, and delivery in several records. */

const u16 = (value: number): Buffer => Buffer.from([value >> 8, value & 0xff]);
const u24 = (value: number): Buffer => Buffer.from([value >> 16, (value >> 8) & 0xff, value & 0xff]);

export function serverNameExtension(name: string): Buffer {
  const host = Buffer.from(name, "latin1");
  const entry = Buffer.concat([Buffer.from([0]), u16(host.length), host]);
  const list = Buffer.concat([u16(entry.length), entry]);
  return Buffer.concat([u16(0), u16(list.length), list]);
}

export interface HelloSpec {
  serverName?: string | null;
  /** Add the encrypted_client_hello extension (0xfe0d). */
  ech?: boolean;
  /** Raw extensions appended after the generated ones. */
  extra?: Buffer[];
  /** Split the handshake message over records of at most this many bytes. */
  recordSize?: number;
  /** Omit the extensions block altogether (a TLS 1.0 style hello). */
  noExtensions?: boolean;
}

export function clientHello(spec: HelloSpec = {}): Buffer {
  const extensions: Buffer[] = [];
  // supported_versions, so the message looks like a current client's.
  extensions.push(Buffer.concat([u16(43), u16(3), Buffer.from([2, 3, 4])]));
  if (spec.serverName !== undefined && spec.serverName !== null) extensions.push(serverNameExtension(spec.serverName));
  if (spec.ech) extensions.push(Buffer.concat([u16(0xfe0d), u16(4), Buffer.from([0, 1, 2, 3])]));
  extensions.push(...(spec.extra ?? []));
  const block = Buffer.concat(extensions);
  const body = Buffer.concat([
    Buffer.from([3, 3]), Buffer.alloc(32, 7), // version, random
    Buffer.from([0]), // session id
    u16(2), Buffer.from([0x13, 0x01]), // one cipher suite
    Buffer.from([1, 0]), // compression: null
    ...(spec.noExtensions ? [] : [u16(block.length), block]),
  ]);
  const message = Buffer.concat([Buffer.from([1]), u24(body.length), body]);
  const size = spec.recordSize ?? message.length;
  const records: Buffer[] = [];
  for (let at = 0; at < message.length; at += size) {
    const part = message.subarray(at, at + size);
    records.push(Buffer.concat([Buffer.from([22, 3, 1]), u16(part.length), part]));
  }
  return Buffer.concat(records);
}
