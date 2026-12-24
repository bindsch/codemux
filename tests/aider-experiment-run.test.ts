import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AiderAdapter } from "../src/adapters/aider.js";
import { AiderExperimentRun, assertAiderExperimentResult } from "../src/aider-experiment-run.js";
import { assertAiderToolsRequest } from "../src/aider-tools.js";
import { assertExperimentMcpUnavailable, EXPERIMENT_MCP_HARNESSES, readExperimentSpec } from "../src/experiment-mcp.js";
import { featureFloor } from "../src/harness-contracts.js";
import { McpStdioClient } from "../src/tool-loop/mcp-stdio.js";

type Json = Record<string, any>;

const FIXTURE = join(import.meta.dir, "fixtures", "experiment-mcp.ts");
const MARKER = "CODEMUX-MCP-RESULT-8B73E209";

function completion(message: Json): Response {
  return Response.json({ id: "c", created: 1, model: "served-1", choices: [{ index: 0, message, finish_reason: "stop" }], usage: { completion_tokens: 1 } });
}

function toolCall(id: string, name = "bash", args = "{\"command\":\"marker\"}"): Json {
  return { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: args } }] };
}

/** One experiment run over the fixture server, with the endpoint's answers scripted. */
async function rig(answers: (() => Response)[], run: (h: { experiment: AiderExperimentRun; ask: () => Promise<Response>; records: () => Json[]; bodies: Json[] }) => Promise<void>): Promise<void> {
  const parent = join(process.cwd(), "scratch", "fix", "aider-experiment");
  mkdirSync(parent, { recursive: true });
  const home = mkdtempSync(join(parent, "run-"));
  writeFileSync(join(home, "spec.json"), JSON.stringify({ name: "experiment", command: process.execPath, args: [FIXTURE], env: [], recording: "recordings" }));
  const bodies: Json[] = [];
  const experiment = new AiderExperimentRun(readExperimentSpec(join(home, "spec.json")), home, process.env, "https://endpoint.invalid/v1", undefined,
    async (request) => { bodies.push(JSON.parse(await request.text()) as Json); return answers.shift()!(); });
  try {
    await experiment.prepare();
    await run({ experiment, bodies,
      ask: () => fetch(`${experiment.url}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "go" }] }) }),
      records: () => readFileSync(experiment.recordingPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Json) });
  } finally {
    // The relay's close reports a failed run again; the test already saw it.
    await experiment.close().catch(() => undefined);
    rmSync(home, { recursive: true, force: true });
  }
}

describe("aider experiment MCP", () => {
  test("aider is an experiment harness with a version floor, and needs a provider override", () => {
    expect(Object.keys(EXPERIMENT_MCP_HARNESSES)).toContain("aider");
    expect(featureFloor("aider", "experiment-mcp")).toBe("0.86.2");
    expect(() => assertExperimentMcpUnavailable("aider", "spec.json")).not.toThrow();
    expect(() => assertAiderToolsRequest({ experimentMcp: "spec.json" }, false)).toThrow("aider --experiment-mcp requires a provider override");
    expect(() => assertAiderToolsRequest({ experimentMcp: "spec.json" }, true)).not.toThrow();
    expect(() => new AiderAdapter({ HOME: "/nonexistent" }).validateRunRequest({ agent: "aider", prompt: "p", experimentMcp: "spec.json", cwd: process.cwd() }))
      .toThrow(/provider override|--hermetic|experiment/);
  });

  test("the loop calls the server and the recording proves what the model received", async () => {
    await rig([() => completion(toolCall("call_a")), () => completion({ role: "assistant", content: "the marker" })], async (h) => {
      const answer = await (await h.ask()).json() as Json;
      expect(answer.choices[0].message.content).toBe("the marker");
      // The model is told exactly the server's inventory, and receives the server's text.
      expect(h.bodies[0]!.tools.map((tool: Json) => tool.function.name)).toEqual(["bash"]);
      expect(h.bodies[1]!.messages.at(-1)).toEqual({ role: "tool", tool_call_id: "call_a", content: MARKER });
      await h.experiment.complete();
      expect(h.experiment.servedModel).toBe("served-1");
      const records = h.records();
      const kinds = records.map((record) => record.kind);
      for (const kind of ["aider_provider_request", "aider_native_call", "tool_call", "server_tool_result", "call_ledger", "tool_result_delivered"]) expect(kinds).toContain(kind);
      const received = records.filter((record) => record.kind === "model_tool_result");
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({ call_id: "call_a", output: MARKER, is_error: false, evidence_boundary: "captured-provider-request" });
      expect(records.filter((record) => record.kind === "result_comparison")).toMatchObject([{ call_id: "call_a", equal: true, harness: "aider" }]);
    });
  });

  test("a result the endpoint never accepted fails the run", async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      await rig([() => completion(toolCall("call_a")), () => new Response("no", { status: 400 }), () => completion({ role: "assistant", content: "x" })], async (h) => {
        expect((await h.ask()).status).toBe(400);
        // The harness asks again. The tool already ran for the failed request, so the loop
        // sends nothing more and no tool runs a second time (review 24).
        expect((await h.ask()).status).toBe(502);
        await expect(h.experiment.complete()).rejects.toThrow();
        expect(h.records().some((record) => record.kind === "model_tool_result")).toBe(false);
      });
    } finally { errors.mockRestore(); }
  });

  test("a call to a tool the server does not have is answered by the loop and recorded", async () => {
    await rig([() => completion(toolCall("call_x", "nope", "{}")), () => completion({ role: "assistant", content: "ok" })], async (h) => {
      expect((await h.ask()).status).toBe(200);
      expect(h.bodies[1]!.messages.at(-1).content).toBe("codemux: no tool named \"nope\" exists");
      await h.experiment.complete();
      expect(h.records().filter((record) => record.kind === "model_tool_error")).toMatchObject([{ call_id: "call_x", name: "nope" }]);
    });
  });

  test("only one plain text block has an exact tool-message form", () => {
    expect(() => assertAiderExperimentResult({ content: [{ type: "text", text: "a" }] })).not.toThrow();
    expect(() => assertAiderExperimentResult({ content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] })).toThrow("one plain text result block");
    expect(() => assertAiderExperimentResult({ content: [{ type: "image", data: "" }] })).toThrow("one plain text result block");
    expect(() => assertAiderExperimentResult({ content: [{ type: "text", text: "a" }], structuredContent: {} })).toThrow("one plain text result block");
  });
});

describe("McpStdioClient", () => {
  test("initializes a stdio server, lists its tools, calls one and stops it", async () => {
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const client = new McpStdioClient([process.execPath, FIXTURE], env, process.cwd());
    try {
      await client.start();
      expect((await client.listTools()).map((tool) => tool.name)).toEqual(["bash"]);
      expect(await client.callTool("bash", { command: "marker" })).toEqual({ content: [{ type: "text", text: MARKER }] });
    } finally { await client.close(); }
    await expect(client.callTool("bash", {})).rejects.toThrow();
  });
});
