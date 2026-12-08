// The synthetic relay, stream frames, and conversation database the agy
// experiment run tests share.
import { expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AgyExperimentRun, type AgyExperimentRelay } from "../../src/agy-experiment-run.js";
import type { ExperimentSpec } from "../../src/experiment-mcp.js";
import { experimentFailure, type ExperimentFailure, type ExperimentRecord } from "../../src/experiment-records.js";
import type { ExperimentRelayCall } from "../../src/experiment-relay.js";
import { AGY_BUILTINS, agyDeclared, agyModelRequestBytes, writeAgyConversation, type SyntheticCall } from "./agy-conversation.js";

const parent = join(process.cwd(), "scratch", "fix", "agy-experiment-run");
mkdirSync(parent, { recursive: true });
export const root = mkdtempSync(join(parent, "run-"));
/** Each test file removes the root in its afterAll; the root is created
 * again on demand, so two files in one process do not disturb each other. */
export const removeRoot = (): void => rmSync(root, { recursive: true, force: true });
export function ensureRoot(): string { mkdirSync(root, { recursive: true }); return root; }

export const CONVERSATION = "11111111-2222-3333-4444-555555555555";
export const bash = { name: "bash", description: "Return the marker.", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } };
export const spec: ExperimentSpec = { name: "lab", command: "/synthetic/probe", args: [], env: [],
  accept_harness_schema: ["agy-tool-summary"], accept_harness_prefix: ["agy-error-header"] };

export function setup(label: string) {
  const home = mkdtempSync(join(ensureRoot(), `${label}-`));
  const records: Array<{ kind: string; fields: Record<string, unknown> }> = [];
  const listeners = new Set<() => void>();
  let failure: ExperimentFailure | null = null;
  let definitions: typeof bash[] | undefined;
  const counts = { starts: 0, preloads: 0, finishes: 0, closes: 0 };
  const relay: AgyExperimentRelay = {
    spec, token: "synthetic-secret", url: "http://127.0.0.1:12345/mcp", recordingPath: join(home, "recording.jsonl"),
    calls: [],
    get toolDefinitions() { return definitions; },
    get failureError() { return failure; },
    record: ((kind: string, fields: Record<string, unknown>) => { records.push({ kind, fields }); }) as ExperimentRecord,
    start: async () => { counts.starts++; },
    preloadInventory: async (protocol: string) => { counts.preloads++; expect(protocol).toBe("2025-11-25"); definitions = [bash]; return definitions; },
    finish: () => { counts.finishes++; },
    fail: (error: unknown) => { failure ??= experimentFailure(error); for (const listener of listeners) listener(); },
    onFailure: (listener: (error: Error) => void) => { const call = () => listener(failure!); listeners.add(call); return () => { listeners.delete(call); }; },
    terminateProtocol: () => {}, close: async () => { counts.closes++; }, closeSync: () => { counts.closes++; },
  };
  const run = new AgyExperimentRun(spec, home, home, {}, "the prompt", relay);
  const frame = (value: unknown) => run.push(`${JSON.stringify(value)}\n`);
  const init = () => frame({ event: "init", conversation_id: CONVERSATION, init: { tools: ["read_file"] } });
  const result = (status = "SUCCESS") => frame({ event: "result", result: { conversation_id: CONVERSATION, status, response: "x" } });
  const step = (index: number, state: string, name: string, parameters?: unknown, extra: Record<string, unknown> = {}) =>
    frame({ event: "step_update", step_update: { conversation_id: CONVERSATION, step_index: index, state, step_type: "tool",
      tool_name: name, tool_info: { name, ...(parameters === undefined ? {} : { parameters }), ...extra } } });
  /** One relay call the way the relay drives it: resolve, then the result. */
  const dispatch = async (name: string, input: unknown, token: unknown, text = "MARK", isError = false) => {
    const call: ExperimentRelayCall = { relay_index: relay.calls.length, name, input };
    call.call_id = await relay.resolveCallId!(call, { params: { _meta: { progressToken: token }, name, arguments: input } });
    call.result = { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
    (relay.calls as ExperimentRelayCall[]).push(call);
    return call;
  };
  const database = (calls: SyntheticCall[], tools = [...AGY_BUILTINS, agyDeclared("lab", bash)]) => {
    const directory = join(home, ".gemini", "antigravity-cli", "conversations");
    mkdirSync(directory, { recursive: true });
    writeAgyConversation(join(directory, `${CONVERSATION}.db`), [agyModelRequestBytes([], []), agyModelRequestBytes(tools, calls)]);
  };
  return { home, relay, run, records, counts, init, result, step, dispatch, database, failure: () => failure };
}
export const nativeCall = (step: number, args: unknown, result: string, isError = false): SyntheticCall =>
  ({ id: `call_${step}`, name: "mcp_lab_bash", arguments: args, step, result, isError });
export const failed = async (promise: Promise<unknown>): Promise<string> => {
  try { await promise; return "none"; } catch (error) { return (error as { code?: string }).code ?? String(error); }
};
