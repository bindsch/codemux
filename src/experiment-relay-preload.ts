import { randomUUID } from "node:crypto";
import { ExperimentFailure, ExperimentFailureCode, type ExperimentRecord } from "./experiment-records.js";
import type { ExperimentInventory } from "./experiment-inventory.js";
import type { JsonObject } from "./experiment-server.js";

/** The startup bound the relay harnesses give an MCP server (Codex's
 * `startup_timeout_sec`, Kimi's `startupTimeoutMs`). */
export const PRELOAD_TIMEOUT_MS = 120_000;

/** Reads the experiment server's inventory before any client connects, for
 * a harness whose private configuration must name each tool (agy marks
 * every one eager). The relay performs the MCP handshake itself and keeps
 * the server's initialize reply; the client's own initialize is then
 * answered from it and its `notifications/initialized` is not forwarded,
 * so the server sees one handshake. Returns that reply. */
export async function preloadRelayInventory(
  server: { request(message: JsonObject): Promise<JsonObject | undefined> },
  inventory: Pick<ExperimentInventory, "accept">,
  record: ExperimentRecord,
  protocolVersion: string,
  timeoutMs = PRELOAD_TIMEOUT_MS,
): Promise<JsonObject> {
  // No harness is running yet, so no run timeout bounds these waits.
  const bounded = async <T>(step: string, work: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([work, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new ExperimentFailure(ExperimentFailureCode.ServerError,
        `experiment MCP ${step} did not answer within ${timeoutMs} ms before launch`)), timeoutMs);
    })]).finally(() => clearTimeout(timer));
  };
  const ask = async (method: string, params?: JsonObject): Promise<JsonObject> => {
    const message = { jsonrpc: "2.0", id: randomUUID(), method, ...(params ? { params } : {}) };
    record("mcp_request", { rpc_id: message.id, preload: true, message });
    const reply = await bounded(method, server.request(message));
    if (!reply || reply.id !== message.id || reply.error !== undefined) {
      throw new ExperimentFailure(ExperimentFailureCode.ServerError, `experiment MCP ${method} failed before launch`);
    }
    return reply;
  };
  const initialized = await ask("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "codemux-relay", version: "1" } });
  await bounded("notifications/initialized", server.request({ jsonrpc: "2.0", method: "notifications/initialized" }));
  // accept() follows nextCursor itself: the bound covers every later page.
  await bounded("tools/list pagination", inventory.accept(await ask("tools/list"), null));
  return initialized;
}
