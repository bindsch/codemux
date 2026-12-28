/**
 * attachRefreshGuard (src/claude-refresh-guard.ts) beyond the cases of
 * tests/claude-refresh-guard.test.ts: a launch behind an http:// proxy, a
 * NO_PROXY entry that covers a token host, a proxy that cannot start, the
 * default warning, and the line written at exit.
 */
import { afterAll, expect, spyOn, test } from "bun:test";
import { connect, createServer, type Server } from "node:net";
import { attachRefreshGuard, refreshRefusalLine, reportRefusedRefreshes } from "../src/claude-refresh-guard.js";

const servers: Server[] = [];
afterAll(() => { for (const server of servers) server.close(); });

/** A loopback server that records the head each connection sent and answers `reply`. */
async function listener(reply: string): Promise<{ port: number; seen: string[] }> {
  const seen: string[] = [];
  const server = createServer((socket) => {
    let text = "";
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      text += chunk.toString("latin1");
      if (text.includes("\r\n\r\n")) { seen.push(text); socket.end(reply); }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { port: (server.address() as { port: number }).port, seen };
}

/** Send `request` to a proxy and collect everything it answers until the connection closes. */
function exchange(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    let text = "";
    socket.on("connect", () => socket.write(request));
    socket.on("data", (chunk) => { text += chunk.toString("latin1"); });
    socket.on("close", () => resolve(text));
    socket.on("error", reject);
  });
}

const guardPort = (env: Record<string, string>) => Number(new URL(env.HTTPS_PROXY!).port);

/** What reportRefusedRefreshes writes to stderr, or "" when it writes nothing. */
function exitReport(): string {
  const write = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    reportRefusedRefreshes();
    return write.mock.calls.map(([chunk]) => String(chunk)).join("");
  } finally {
    write.mockRestore();
  }
}

/** The count in the exit line; 0 when no line is written. */
function refusedSoFar(): number {
  const report = exitReport();
  if (report === "") return 0;
  const count = Number(/the shared login (\d+) time\(s\)/.exec(report)?.[1]);
  expect(report).toBe(`${refreshRefusalLine(count)}\n`);
  return count;
}

test("behind an http:// proxy the guard forwards through it, keeps its credentials in the child's URL, and still refuses the token host", async () => {
  const upstream = await listener("HTTP/1.1 200 Connection established\r\n\r\n");
  const guard = await attachRefreshGuard({ HTTPS_PROXY: `http://user:pass@127.0.0.1:${upstream.port}` }, { environment: {} });
  expect(guard).not.toBeNull();
  const port = guardPort(guard!.env);
  expect(guard!.env.HTTPS_PROXY).toBe(`http://user:pass@127.0.0.1:${port}`);
  expect(port).not.toBe(upstream.port);
  const before = refusedSoFar();
  expect(await exchange(port, "CONNECT platform.claude.com:443 HTTP/1.1\r\n\r\n")).toStartWith("HTTP/1.1 403");
  expect(await exchange(port, "CONNECT api.example.test:443 HTTP/1.1\r\nProxy-Authorization: Basic dXNlcjpwYXNz\r\n\r\n")).toStartWith("HTTP/1.1 200");
  // The refused request never reached the upstream proxy; the other one did, with the child's credentials.
  expect(upstream.seen).toHaveLength(1);
  expect(upstream.seen[0]).toStartWith("CONNECT api.example.test:443 HTTP/1.1\r\n");
  expect(upstream.seen[0]).toContain("Proxy-Authorization: Basic dXNlcjpwYXNz");
  // The refusal is counted, and the line for it is written at exit.
  expect(refusedSoFar()).toBe(before + 1);
});

test("a NO_PROXY entry that covers a token host is withheld from the child, and the guard dials what it covered directly", async () => {
  const upstream = await listener("HTTP/1.1 200 Connection established\r\n\r\n");
  const target = await listener("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
  const child = { HTTP_PROXY: `http://127.0.0.1:${upstream.port}`, NO_PROXY: "*, internal.example" };
  const guard = await attachRefreshGuard(child, { environment: {} });
  expect(guard).not.toBeNull();
  // `*` would send the token hosts around the guard, so the child does not keep it.
  expect(guard!.env.NO_PROXY).toBe("localhost,127.0.0.1,::1,internal.example");
  const port = guardPort(guard!.env);
  // The child's NO_PROXY covered this host, so the guard does not send it through the upstream proxy.
  const answer = await exchange(port, `GET http://127.0.0.1:${target.port}/ping HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\n\r\n`);
  expect(answer).toStartWith("HTTP/1.1 204");
  expect(target.seen).toHaveLength(1);
  expect(target.seen[0]).toStartWith("GET /ping HTTP/1.1\r\n");
  expect(upstream.seen).toEqual([]);
  // The token host is refused all the same.
  expect(await exchange(port, "CONNECT console.anthropic.com:443 HTTP/1.1\r\n\r\n")).toStartWith("HTTP/1.1 403");
  // The same upstream without the entry is another proxy: it forwards through the upstream.
  const plain = await attachRefreshGuard({ HTTP_PROXY: child.HTTP_PROXY }, { environment: {} });
  expect(guardPort(plain!.env)).not.toBe(port);
});

test("a guard whose proxy cannot start warns, is not applied, and is tried again by the next launch", async () => {
  const upstream = await listener("HTTP/1.1 200 Connection established\r\n\r\n");
  const child = { HTTPS_PROXY: `http://127.0.0.1:${upstream.port}`, NO_PROXY: "start-failure.example" };
  const lines: string[] = [];
  let starts = 0;
  const failing = async (): Promise<never> => { starts += 1; throw new Error("listen EADDRNOTAVAIL 127.0.0.1"); };
  expect(await attachRefreshGuard(child, { environment: {}, warn: (line) => lines.push(line), start: failing })).toBeNull();
  expect(lines).toEqual(["codemux: the Claude refresh guard is not applied to this launch: listen EADDRNOTAVAIL 127.0.0.1"]);
  // A value that is not an Error is printed as text.
  expect(await attachRefreshGuard(child, { environment: {}, warn: (line) => lines.push(line), start: async () => { starts += 1; throw "no loopback"; } })).toBeNull();
  expect(lines[1]).toBe("codemux: the Claude refresh guard is not applied to this launch: no loopback");
  // The failed start was not kept: each launch started its own, and the real one now works.
  expect(starts).toBe(2);
  const guard = await attachRefreshGuard(child, { environment: {} });
  expect(guard?.env.HTTPS_PROXY).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
});

test("without a warn function the warning goes to console.error", async () => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await attachRefreshGuard({ ALL_PROXY: "socks5://127.0.0.1:1" }, { environment: {} })).toBeNull();
    expect(error.mock.calls).toEqual([["codemux: the Claude refresh guard is not applied to this launch: it forwards only through an http:// proxy, " +
      "and the proxy in this environment is another kind"]]);
  } finally {
    error.mockRestore();
  }
});
