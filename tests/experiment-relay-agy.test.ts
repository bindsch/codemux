import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join, resolve } from "node:path";
import { ExperimentHttpRelay } from "../src/experiment-relay.js";
import { preloadRelayInventory } from "../src/experiment-relay-preload.js";
import { readRelayHttpResponse } from "./experiment-relay-http.js";

// The two relay behaviors the agy carrier needs (agy 1.5.25): the
// stateless-protocol probe it sends first, and an inventory read before
// any client connects.
const relays: ExperimentHttpRelay[] = [];
afterEach(async () => { for (const relay of relays.splice(0)) await relay.close().catch(() => {}); });

async function setup() {
  const parent = resolve("scratch/fix/relay-agy");
  mkdirSync(parent, { recursive: true });
  const cwd = mkdtempSync(join(parent, "case-"));
  const relay = new ExperimentHttpRelay({ name: "experiment", command: process.execPath,
    args: ["--no-env-file", "--no-install", `--config=${resolve("bunfig.runtime.toml")}`,
      resolve("tests/fixtures/experiment-mcp.ts")], env: [], recording: join(cwd, "recordings") }, cwd, {});
  relays.push(relay);
  await relay.start();
  return relay;
}
const records = (relay: ExperimentHttpRelay): any[] =>
  readFileSync(relay.recordingPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
const sent = (relay: ExperimentHttpRelay): any[] => records(relay).filter((entry) => entry.kind === "server_stdin")
  .map((entry) => JSON.parse(Buffer.from(entry.bytes_base64, "base64").toString()));

async function post(relay: ExperimentHttpRelay, message: object) {
  const request = httpRequest(relay.url, { method: "POST", agent: false, headers: {
    Authorization: `Bearer ${relay.token}`, "Content-Type": "application/json" } });
  const response = readRelayHttpResponse(request);
  request.end(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const reply = await response;
  return { status: reply.status, body: reply.body ? JSON.parse(reply.body) : null };
}

test("after its own handshake the relay declines server/discover itself: no dispatch, no failure, one record", async () => {
  const relay = await setup();
  await relay.preloadInventory("2025-11-25");
  const before = sent(relay).length;
  const reply = await post(relay, { id: 1, method: "server/discover", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } });
  expect(reply).toEqual({ status: 200, body: { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } } });
  expect(sent(relay).length).toBe(before);
  expect(relay.failureError).toBeNull();
  expect(records(relay).filter((entry) => entry.kind === "relay_discover")).toEqual([expect.objectContaining({ rpc_id: 1 })]);
  // The client then falls back to the handshake the server speaks.
  const initialized = await post(relay, { id: 2, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "c", version: "1" } } });
  expect(initialized.body.result).toBeDefined();
  expect(relay.failureError).toBeNull();
});

test("the inventory is known before a client connects, and the client's handshake is replayed", async () => {
  const relay = await setup();
  const definitions = await relay.preloadInventory("2025-11-25");
  expect(definitions.map((tool) => tool.name)).toEqual(["bash"]);
  expect(relay.toolDefinitions).toEqual(definitions as any);
  expect(sent(relay).map((message) => message.method)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
  expect(records(relay).filter((entry) => entry.kind === "mcp_request" && entry.preload === true)).toHaveLength(2);

  const before = sent(relay).length;
  const initialized = await post(relay, { id: "client-1", method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "c", version: "1" } } });
  expect(initialized.body.id).toBe("client-1");
  expect(initialized.body.result).toBeDefined();
  // Replayed from the relay's own handshake: the server sees no second initialize.
  expect(sent(relay).length).toBe(before);
  expect(records(relay).filter((entry) => entry.kind === "relay_reinitialize")).toHaveLength(1);

  // The client's initialized notification is not forwarded a second time.
  const notified = await post(relay, { method: "notifications/initialized" });
  expect(notified.status).toBe(202);
  expect(sent(relay).length).toBe(before);
  expect(records(relay).filter((entry) => entry.kind === "relay_initialized")).toHaveLength(1);

  const listed = await post(relay, { id: "client-2", method: "tools/list" });
  expect(listed.body.result.tools).toEqual(definitions);
  const called = await (async () => {
    relay.resolveCallId = async () => "native-1";
    return post(relay, { id: "client-3", method: "tools/call", params: { name: "bash", arguments: { command: "marker" } } });
  })();
  expect(called.body.result.content[0].text).toContain("CODEMUX-MCP-RESULT");
  expect(relay.failureError).toBeNull();
});

test("without a preload the client's initialized notification is forwarded", async () => {
  const relay = await setup();
  await post(relay, { id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "c", version: "1" } } });
  await post(relay, { method: "notifications/initialized" });
  expect(sent(relay).map((message) => message.method)).toEqual(["initialize", "notifications/initialized"]);
  expect(records(relay).filter((entry) => entry.kind === "relay_initialized")).toEqual([]);
});

test("without a preload, server/discover is forwarded like any other method", async () => {
  const relay = await setup();
  await post(relay, { id: 1, method: "server/discover" }).catch(() => null);
  expect(sent(relay).map((message) => message.method)).toEqual(["server/discover"]);
  expect(records(relay).filter((entry) => entry.kind === "relay_discover")).toEqual([]);
});

test("the pre-launch bound covers later inventory pages", async () => {
  const server = { request: async (message: any) => message.id === undefined ? undefined : { jsonrpc: "2.0", id: message.id, result: {} } };
  const stuck = { accept: () => new Promise<void>(() => {}) };
  await expect(preloadRelayInventory(server, stuck, (() => {}) as any, "2025-11-25", 50))
    .rejects.toThrow("tools/list pagination did not answer within 50 ms before launch");
});

test("the pre-launch bound covers the initialized notification's write", async () => {
  const server = { request: (message: any) => message.method === "notifications/initialized" ? new Promise<undefined>(() => {})
    : Promise.resolve({ jsonrpc: "2.0", id: message.id, result: {} }) };
  await expect(preloadRelayInventory(server, { accept: async () => {} }, (() => {}) as any, "2025-11-25", 50))
    .rejects.toThrow("notifications/initialized did not answer within 50 ms before launch");
});

test("a server that never answers the pre-launch handshake fails within the bound", async () => {
  const silent = { request: () => new Promise<undefined>(() => {}) };
  const started = Date.now();
  await expect(preloadRelayInventory(silent, { accept: async () => {} }, (() => {}) as any, "2025-11-25", 50))
    .rejects.toThrow("initialize did not answer within 50 ms before launch");
  expect(Date.now() - started).toBeLessThan(2000);
  const refusing = { request: async (message: any) => message.id === undefined ? undefined : { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "no" } } };
  await expect(preloadRelayInventory(refusing, { accept: async () => {} }, (() => {}) as any, "2025-11-25", 50))
    .rejects.toThrow("initialize failed before launch");
});
