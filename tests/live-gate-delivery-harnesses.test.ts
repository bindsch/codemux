/** Probe G over the recordings of Antigravity, Droid, OpenHands, Aider, and
 * Goose. Every recording here is written by the harness's own experiment
 * module from synthetic input, so the probe is checked against the record
 * shapes the run produces, not against hand-written records. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyExperimentEcho } from "../scripts/live-gate/experiment-echo.js";
import { EXPERIMENT_HARNESSES } from "../scripts/live-gate/facts.js";
import { AiderExperimentRun } from "../src/aider-experiment-run.js";
import { DROID_EXPERIMENT_PROFILE } from "../src/droid-experiment-run.js";
import { verifyChatExperimentEvidence, type ChatExperimentProfile, type ChatExperimentSource } from "../src/experiment-chat-content.js";
import { readExperimentSpec } from "../src/experiment-mcp.js";
import type { CapturedExchange } from "../src/experiment-meter-capture.js";
import type { JsonObject } from "../src/experiment-server.js";
import { GOOSE_EXPERIMENT_PROFILE } from "../src/goose-experiment-run.js";
import { OPENHANDS_EXPERIMENT_PROFILE, openhandsRebuiltParameters, openhandsResultContent } from "../src/openhands-experiment-run.js";
import { agentsSupporting } from "../src/parity/index.js";
import { MARKER } from "./fixtures/experiment-mcp.js";
import { nativeCall, removeRoot, setup } from "./helpers/agy-experiment-setup.js";
import { fixtureDirectory } from "./helpers/live-gate.js";

type Recorded = { kind: string; fields: Record<string, unknown> };

const directories: string[] = [];
afterAll(() => { removeRoot(); for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });

/** A probe directory holding `lines` as its one recording. */
function recording(lines: readonly Record<string, unknown>[]): string {
  const directory = fixtureDirectory();
  directories.push(directory);
  writeFileSync(join(directory, "run.jsonl"), lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  return directory;
}
const flat = (records: readonly Recorded[]): Record<string, unknown>[] => records.map((record) => ({ kind: record.kind, ...record.fields }));
const verdict = (agent: Parameters<typeof verifyExperimentEcho>[2], lines: readonly Record<string, unknown>[]): string | null =>
  verifyExperimentEcho(MARKER, MARKER, agent, recording(lines));
/** `lines` with one change applied to every record of `kind`. */
const changed = (lines: readonly Record<string, unknown>[], kind: string, change: (record: Record<string, any>) => void): Record<string, unknown>[] =>
  lines.map((line) => { const copy = structuredClone(line) as Record<string, any>; if (copy.kind === kind) change(copy); return copy; });

const SCHEMA = { type: "object", properties: { command: { type: "string" } }, required: ["command"] };
const TOOL = { name: "bash", description: "Return the marker.", inputSchema: SCHEMA };
const assistant = (calls: Array<[string, string, JsonObject]>, content = ""): JsonObject => ({ role: "assistant", content,
  ...(calls.length ? { tool_calls: calls.map(([id, name, args]) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } })) } : {}) });
const exchange = (tools: JsonObject[], messages: JsonObject[], message: JsonObject): CapturedExchange => ({ t: 1, status: 200,
  request: { model: "m", tools, messages },
  response: { id: "r", model: "m", choices: [{ finish_reason: message.tool_calls ? "tool_calls" : "stop", message }] } });

/** The records the chat-wire verification writes for one echo call. */
function chatRecords(profile: ChatExperimentProfile, exchanges: CapturedExchange[]): Record<string, unknown>[] {
  const records: Recorded[] = [];
  const source = { spec: { name: "gateEcho" }, toolDefinitions: [TOOL], record: (kind: string, fields: JsonObject) => { records.push({ kind, fields }); },
    calls: [{ call_id: "c1", name: "bash", input: { command: "gate" }, result: { content: [{ type: "text", text: MARKER }] } }] };
  verifyChatExperimentEvidence(profile, source as unknown as ChatExperimentSource, exchanges);
  return flat(records);
}

function droidRecords(): Record<string, unknown>[] {
  const search = { type: "function", function: { name: "ToolSearch", description: "Load tools.", parameters: { type: "object" } } };
  const tool = { type: "function", function: { name: "gateEcho___bash", description: TOOL.description, parameters: SCHEMA } };
  const reminder = (names: string[]): JsonObject => ({ role: "user", content: [{ type: "text", text: `<system-reminder>\nDeferred tools:\n${names.join("\n")}\n</system-reminder>` }] });
  const user = { role: "user", content: "call it" };
  const load = assistant([["s1", "ToolSearch", { query: "select:gateEcho___bash" }]]);
  const loaded = { role: "tool", tool_call_id: "s1", content: "Loaded 1 tool(s): gateEcho___bash" };
  const call = assistant([["c1", "gateEcho___bash", { command: "gate" }]]);
  return chatRecords(DROID_EXPERIMENT_PROFILE, [
    exchange([search], [reminder(["gateEcho___bash"]), user], load),
    exchange([search, tool], [reminder([]), user, load, loaded], call),
    exchange([search, tool], [reminder([]), user, load, loaded, call, { role: "tool", tool_call_id: "c1", content: MARKER }], assistant([], MARKER)),
  ]);
}

function openhandsRecords(): Record<string, unknown>[] {
  const tool = { type: "function", function: { name: "bash", description: TOOL.description, parameters: openhandsRebuiltParameters(SCHEMA) } };
  const user = { role: "user", content: "call it" };
  const call = assistant([["c1", "bash", { security_risk: "LOW", summary: "Run gate", command: "gate" }]]);
  return chatRecords(OPENHANDS_EXPERIMENT_PROFILE, [
    exchange([tool], [user], call),
    exchange([tool], [user, call, { role: "tool", tool_call_id: "c1", name: "bash", content: openhandsResultContent("bash", MARKER) }], assistant([], MARKER)),
  ]);
}

describe("probe G on the harnesses whose evidence is a captured provider request", () => {
  test("a Droid recording passes, and fails without the request that carried the marker", () => {
    const lines = droidRecords();
    expect(verdict("droid", lines)).toBeNull();
    expect(verdict("droid", lines.filter((line) => line.kind !== "droid_provider_request"))).toContain("no readable droid_provider_request record");
    expect(verdict("droid", changed(lines, "droid_provider_request", (record) => {
      for (const message of record.request.messages) if (message.tool_call_id === "c1") message.content = `${MARKER} changed`;
    }))).toContain("carries the marker as the result of one of its tool calls");
    expect(verdict("droid", changed(lines, "model_tool_result", (record) => { delete record.evidence_boundary; }))).toContain("captured-provider-request");
    expect(verdict("droid", changed(lines, "result_comparison", (record) => { record.harness = "openhands"; }))).toContain("is not droid's");
  });

  test("an OpenHands recording passes only when the request holds the marker after the tool header", () => {
    const lines = openhandsRecords();
    expect(verdict("openhands", lines)).toBeNull();
    expect(verdict("openhands", changed(lines, "openhands_provider_request", (record) => {
      for (const message of record.request.messages) if (message.role === "tool") message.content = MARKER;
    }))).toContain("after OpenHands's tool header");
    // Droid's rule does not accept the headed text, nor OpenHands's the bare one.
    expect(verdict("droid", changed(changed(lines, "result_comparison", (record) => { record.harness = "droid"; }),
      "openhands_provider_request", (record) => { record.kind = "droid_provider_request"; }))).toContain("carries the marker");
  });

  test("an Aider recording passes, and fails without the request bytes", async () => {
    const home = mkdtempSync(join(fixtureDirectory(), "aider-"));
    directories.push(join(home, ".."));
    writeFileSync(join(home, "spec.json"), JSON.stringify({ name: "gateEcho", command: process.execPath,
      args: [join(import.meta.dir, "fixtures", "experiment-mcp.ts")], env: [], recording: "recordings" }));
    const answers = [
      { role: "assistant", content: null, tool_calls: [{ id: "call_a", type: "function", function: { name: "bash", arguments: "{\"command\":\"gate\"}" } }] },
      { role: "assistant", content: MARKER },
    ];
    const experiment = new AiderExperimentRun(readExperimentSpec(join(home, "spec.json")), home, process.env, "https://endpoint.invalid/v1", undefined,
      async () => Response.json({ id: "c", created: 1, model: "served-1", choices: [{ index: 0, message: answers.shift(), finish_reason: "stop" }] }));
    try {
      await experiment.prepare();
      const reply = await fetch(`${experiment.url}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "go" }] }) });
      expect((await reply.json() as Record<string, any>).choices[0].message.content).toBe(MARKER);
      await experiment.complete();
    } finally { await experiment.close().catch(() => undefined); }
    const directory = join(home, "recordings");
    expect(readdirSync(directory).filter((name) => /^[^.]+\.jsonl$/.test(name))).toHaveLength(1);
    expect(verifyExperimentEcho(MARKER, MARKER, "aider", directory)).toBeNull();
    const lines = readFileSync(experiment.recordingPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(verdict("aider", lines.filter((line) => line.kind !== "aider_provider_request"))).toContain("no readable aider_provider_request record");
    expect(verdict("aider", changed(lines, "aider_provider_request", (record) => {
      record.bytes_base64 = Buffer.from(JSON.stringify({ messages: [{ role: "user", content: MARKER }] })).toString("base64");
    }))).toContain("carries the marker as the result of one of its tool calls");
  });
});

describe("probe G on Antigravity", () => {
  test("the recording passes with the generation record's text, and fails when that text or its source is missing", async () => {
    const { run, records, init, result, step, dispatch, database, relay } = setup("gate");
    await run.prepare();
    init();
    step(2, "ACTIVE", "mcp_lab_bash", { command: "gate" });
    await dispatch("bash", { command: "gate" }, "t:2", MARKER);
    step(2, "DONE", "mcp_lab_bash", { command: "gate" }, { output: MARKER });
    database([nativeCall(2, { command: "gate", toolSummary: "x" }, MARKER)]);
    result();
    run.finish({ timedOut: false });
    await run.complete({ timedOut: false });
    expect(relay.failureError).toBeNull();
    const lines = flat(records);
    expect(verdict("agy", lines)).toBeNull();
    expect(verdict("agy", changed(lines, "model_tool_result", (record) => { record.output = `Encountered error in tool execution: ${MARKER}`; })))
      .toContain("read from agy's generation record, is not the bare marker");
    expect(verdict("agy", changed(lines, "model_tool_result", (record) => { record.evidence_boundary = "captured-provider-request"; })))
      .toContain("agy-generation-record");
    expect(verdict("agy", changed(lines, "result_comparison", (record) => { delete record.harness; }))).toContain("is not agy's");
  });
});

describe("probe G on Goose", () => {
  test("a recording of the captured requests passes, and one without the request or with ledger evidence alone fails", () => {
    const tool = { type: "function", function: { name: "gateecho__bash", description: TOOL.description, parameters: SCHEMA } };
    const user = { role: "user", content: "call it" };
    const call = assistant([["c1", "gateecho__bash", { command: "gate" }]]);
    const lines = chatRecords(GOOSE_EXPERIMENT_PROFILE, [
      exchange([tool], [user], call),
      exchange([tool], [user, call, { role: "tool", tool_call_id: "c1", content: MARKER }], assistant([], MARKER)),
    ]);
    expect(verdict("goose", lines)).toBeNull();
    expect(verdict("goose", lines.filter((line) => line.kind !== "goose_provider_request"))).toContain("no readable goose_provider_request record");
    expect(verdict("goose", changed(lines, "model_tool_result", (record) => { delete record.evidence_boundary; }))).toContain("captured-provider-request");
    // What the run wrote before it read the requests: a stored result is no delivery record.
    expect(verdict("goose", [{ kind: "goose_ledger_evidence", call_id: "b1", name: "bash", content: [{ type: "text", text: MARKER }] }]))
      .toContain("0 model_tool_result records");
  });
});

test("every harness that declares run.experiment-mcp runs probe G", () => {
  const declared = [...agentsSupporting("run.experiment-mcp")].sort();
  expect(Object.keys(EXPERIMENT_HARNESSES).sort()).toEqual(declared);
  for (const agent of ["agy", "droid", "openhands", "aider", "goose"] as const) expect(declared).toContain(agent);
});
