/**
 * What the provider-net proxy reads of a TLS handshake
 * (src/provider-net-tls.ts): the server name of the ClientHello, which
 * must be the host a tunnel was asked for.
 */
import { describe, expect, test } from "bun:test";
import { clientHelloRefusal, isIpLiteral, MAX_CLIENT_HELLO_BYTES, readClientHello } from "../src/provider-net-tls.js";
import { clientHello } from "./helpers/client-hello.js";

describe("reading a ClientHello", () => {
  test("the server name, its absence, and the Encrypted Client Hello extension", () => {
    expect(readClientHello(clientHello({ serverName: "api.example.org" })))
      .toEqual({ state: "hello", serverName: "api.example.org", encryptedClientHello: false });
    expect(readClientHello(clientHello())).toEqual({ state: "hello", serverName: null, encryptedClientHello: false });
    expect(readClientHello(clientHello({ noExtensions: true }))).toEqual({ state: "hello", serverName: null, encryptedClientHello: false });
    expect(readClientHello(clientHello({ serverName: "a.b", ech: true })))
      .toEqual({ state: "hello", serverName: "a.b", encryptedClientHello: true });
  });

  test("every prefix of a hello is incomplete, and bytes after it are ignored", () => {
    const hello = clientHello({ serverName: "api.example.org", recordSize: 30 });
    for (let length = 0; length < hello.length; length++) {
      expect(readClientHello(hello.subarray(0, length)).state, String(length)).toBe("incomplete");
    }
    expect(readClientHello(Buffer.concat([hello, Buffer.from("more")])).state).toBe("hello");
  });

  test.each([
    ["not a handshake record", Buffer.from([23, 3, 3, 0, 1, 0])],
    ["not a TLS version", Buffer.from([22, 2, 0, 0, 5, 1, 0, 0, 1, 0])],
    ["an empty record", Buffer.from([22, 3, 1, 0, 0])],
    ["a server hello", Buffer.from([22, 3, 3, 0, 5, 2, 0, 0, 1, 0])],
    ["a truncated body", Buffer.from([22, 3, 3, 0, 8, 1, 0, 0, 4, 3, 3, 0, 0])],
    ["a server name with a NUL", clientHello({ serverName: "api.example.org\0.evil" })],
    ["a claimed length past the bound", Buffer.from([22, 3, 3, 0, 4, 1, 0xff, 0xff, 0xff])],
  ])("%s is invalid", (_label, bytes) => {
    expect(readClientHello(bytes).state).toBe("invalid");
  });

  test("a stream that never completes a hello is invalid once past the bound", () => {
    const record = Buffer.concat([Buffer.from([22, 3, 3, 0x40, 0]), Buffer.alloc(16_384, 1)]);
    const stream = Buffer.concat([Buffer.from([22, 3, 3, 0, 4, 1, 0, 0x7f, 0xff]), record, record]);
    expect(stream.length).toBeGreaterThan(MAX_CLIENT_HELLO_BYTES);
    expect(readClientHello(stream).state).toBe("invalid");
  });

  test("the refusal: the name must be the host; an IP literal carries none", () => {
    const named = (serverName: string | null, ech = false) => ({ state: "hello" as const, serverName, encryptedClientHello: ech });
    expect(clientHelloRefusal(named("api.example.org"), "api.example.org")).toBeNull();
    expect(clientHelloRefusal(named("example.com"), "api.example.org")).toBe("the TLS handshake names example.com");
    expect(clientHelloRefusal(named(null), "api.example.org")).toBe("the TLS handshake names no server");
    expect(clientHelloRefusal(named(null), "127.0.0.1")).toBeNull();
    expect(clientHelloRefusal(named(null), "::1")).toBeNull();
    expect(clientHelloRefusal(named("example.com"), "127.0.0.1")).toBe("the TLS handshake names example.com");
    expect(clientHelloRefusal(named("api.example.org", true), "api.example.org")).toContain("Encrypted Client Hello");
    expect(clientHelloRefusal({ state: "invalid", why: "not a TLS handshake" }, "x")).toContain("did not start with a TLS handshake");
    expect(isIpLiteral("10.0.0.1")).toBe(true);
    expect(isIpLiteral("fe80::1")).toBe(true);
    expect(isIpLiteral("api.example.org")).toBe(false);
  });
});
