// The Pi extension's MCP transport closes although its server ignores both
// signals (review of 2026-12-28, the class of edges 1): the timer only sent
// SIGKILL, and the close waited for a "close" event that never came.
import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createPiMcpStdioTransport } from "../src/pi-mcp-stdio.js";

test("close ends a few seconds after the SIGKILL when the server never closes", async () => {
  const signals: string[] = [];
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), kill: (signal: string) => { signals.push(signal); return true; }, unref: () => {},
  });
  const transport = createPiMcpStdioTransport("server", [], (() => child) as never);
  const started = performance.now();
  await transport.close();
  expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  expect(performance.now() - started).toBeGreaterThan(5_500);
}, 20_000);
