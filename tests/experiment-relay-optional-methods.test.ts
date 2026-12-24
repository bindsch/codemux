import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join, resolve } from "node:path";
import { ExperimentHttpRelay } from "../src/experiment-relay.js";
import { ExperimentFailureCode } from "../src/experiment-records.js";
import { relayErrorFailure } from "../src/experiment-relay-respond.js";
import { respond } from "./fixtures/experiment-mcp.js";
import { readRelayHttpResponse } from "./experiment-relay-http.js";

// Live on 2026-12-12, Linux: Copilot 1.0.85 opens with `server/discover`
// and Qwen 0.24.0 asks `prompts/list`. The fixture server declares tools
// only and answers both with -32601, as MCP defines for a method a server
// does not have. The relay failed both runs with `server_error`.
const relays: ExperimentHttpRelay[] = [];
afterEach(async () => { for (const relay of relays.splice(0)) await relay.close().catch(() => {}); });

async function setup(server = resolve("tests/fixtures/experiment-mcp.ts")) {
  const parent = resolve("scratch/fix/relay-optional");
  mkdirSync(parent, { recursive: true });
  const cwd = mkdtempSync(join(parent, "case-"));
  const relay = new ExperimentHttpRelay({ name: "experiment", command: process.execPath,
    args: ["--no-env-file", "--no-install", `--config=${resolve("bunfig.runtime.toml")}`, server],
    env: [], recording: join(cwd, "recordings") }, cwd, {});
  relays.push(relay);
  await relay.start();
  return { relay, cwd };
}
const records = (relay: ExperimentHttpRelay): any[] =>
  readFileSync(relay.recordingPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));

async function post(relay: ExperimentHttpRelay, message: object) {
  const request = httpRequest(relay.url, { method: "POST", agent: false, headers: {
    Authorization: `Bearer ${relay.token}`, "Content-Type": "application/json" } });
  const response = readRelayHttpResponse(request);
  request.end(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const reply = await response;
  return { status: reply.status, body: reply.body ? JSON.parse(reply.body) : null };
}

test("the fixture server answers Method not found to methods outside its tools capability", () => {
  for (const method of ["server/discover", "prompts/list", "completion/complete"]) {
    expect(respond({ id: 1, method })).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } });
  }
});

test.each(["server/discover", "prompts/list"])("a -32601 reply to %s reaches the client and the run continues", async (method) => {
  const { relay } = await setup();
  const reply = await post(relay, { id: 0, method });
  expect(reply).toEqual({ status: 200, body: { jsonrpc: "2.0", id: 0, error: { code: -32601, message: "Method not found" } } });
  expect(relay.failureError).toBeNull();
  expect(records(relay).filter((entry) => entry.kind === "relay_method_unsupported")).toEqual([
    expect.objectContaining({ method, rpc_id: 0 })]);
  // The client's fallback still works on the same relay.
  const initialized = await post(relay, { id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  expect(initialized.body.result.capabilities).toEqual({ tools: {} });
  const listed = await post(relay, { id: 2, method: "tools/list" });
  expect(listed.body.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["bash"]);
  expect(relay.failureError).toBeNull();
});

test("an error reply to a required method, or another error code, still fails the run", () => {
  const seen: string[] = [];
  const record = ((kind: string) => { seen.push(kind); }) as never;
  const error = (code: number) => ({ jsonrpc: "2.0", id: 1, error: { code, message: "refused" } });
  for (const method of ["initialize", "tools/list", "tools/call", "ping", "fixture/unknown"]) {
    expect(relayErrorFailure(record, { id: 1, method }, error(-32601))?.code).toBe(ExperimentFailureCode.ServerError);
  }
  expect(relayErrorFailure(record, { id: 1, method: "prompts/list" }, error(-32603))?.message).toBe("experiment MCP prompts/list returned a JSON-RPC error: refused");
  expect(relayErrorFailure(record, { id: 1, method: "prompts/list" }, error(-32602))?.code).toBe(ExperimentFailureCode.ServerError);
  expect(seen).toEqual([]);
  expect(relayErrorFailure(record, { id: 1, method: "prompts/list" }, { jsonrpc: "2.0", id: 1, result: {} })).toBeNull();
  expect(relayErrorFailure(record, { id: 1, method: "prompts/list" }, error(-32601))).toBeNull();
  expect(seen).toEqual(["relay_method_unsupported"]);
});

test("through the relay, -32601 to tools/list fails the run with server_error", async () => {
  const parent = resolve("scratch/fix/relay-optional");
  mkdirSync(parent, { recursive: true });
  const server = join(mkdtempSync(join(parent, "server-")), "no-tools.ts");
  writeFileSync(server, `import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.id === undefined) continue;
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
}
`);
  const { relay } = await setup(server);
  await post(relay, { id: 1, method: "tools/list" }).catch(() => null);
  expect(relay.failureError?.code).toBe(ExperimentFailureCode.ServerError);
  expect(records(relay).filter((entry) => entry.kind === "relay_method_unsupported")).toEqual([]);
});
