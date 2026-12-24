/** Goose's experiment MCP run: the relay rides the private root's
 * config.yaml and the delivery evidence is the provider requests codemux
 * captures on the override route (src/goose-experiment-run.ts). The
 * end-to-end tests stand in for Goose: they read the launch environment
 * and the planted file the adapter prepared, send the chat requests Goose
 * sends (shapes from its own request logs of 2026-12-09), and call the
 * relay the way an MCP client does. No Goose process runs. */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { verifyExperimentEcho } from "../scripts/live-gate/experiment-echo.js";
import { GooseAdapter } from "../src/adapters/goose.js";
import type { RunContext } from "../src/adapters/base.js";
import {
  GOOSE_EXPERIMENT_PROFILE, GOOSE_PLATFORM_EXTENSIONS, gooseExperimentConfig, gooseExperimentConfigPath, gooseExperimentToolName,
  gooseControlConfigPath, gooseExtensionKey, plantGooseExperimentConfig, readGooseExperimentConfig,
} from "../src/goose-experiment-run.js";
import { PARITY } from "../src/parity/index.js";
import type { RunRequest } from "../src/types.js";
import { MARKER } from "./fixtures/experiment-mcp.js";

type Json = Record<string, any>;

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/goose-experiment-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const SCHEMA = { type: "object", properties: { command: { type: "string" } }, required: ["command"] };
const DESCRIPTION = "Return the fixed experiment marker. No command is executed.";
const tool = (name: string, parameters: Json = SCHEMA): Json => ({ type: "function", function: { name, description: DESCRIPTION, parameters } });
const relayStub = { url: "http://127.0.0.1:12345/mcp", token: "synthetic-secret", spec: { name: "gateEcho", command: "x", args: [], env: [], tool_timeout_seconds: 45 } };

describe("goose experiment configuration", () => {
  test("the extension key is lowercase letters, digits and underscores, and tools are named <key>__<tool>", () => {
    expect(gooseExtensionKey("gateEcho")).toBe("gateecho");
    expect(gooseExtensionKey("My-Probe 2")).toBe("myprobe2");
    expect(gooseExperimentToolName("gateEcho", "bash")).toBe("gateecho__bash");
    expect(GOOSE_EXPERIMENT_PROFILE.toolName("lab_1", "read")).toBe("lab_1__read");
    for (const name of ["---", "Developer", "todo"]) expect(() => gooseExtensionKey(name)).toThrow("gives no usable Goose extension name");
  });

  test("the planted file enables the relay alone and declares every platform extension disabled", () => {
    const config = gooseExperimentConfig(relayStub as never) as { extensions: Record<string, Json> };
    expect(config.extensions.gateecho).toEqual({ enabled: true, type: "streamable_http", name: "gateecho", description: "codemux experiment server",
      uri: relayStub.url, headers: { Authorization: "Bearer synthetic-secret" }, timeout: 45 });
    const others = Object.entries(config.extensions).filter(([name]) => name !== "gateecho");
    expect(others.map(([name]) => name).sort()).toEqual([...GOOSE_PLATFORM_EXTENSIONS].sort());
    for (const [name, entry] of others) expect(entry).toMatchObject({ enabled: false, type: "platform", name, available_tools: [] });
    // The tools a default hermetic run declared live on 2026-12-09 belong to these extensions.
    for (const name of ["developer", "analyze", "summon", "todo", "apps", "extensionmanager", "skills"]) expect(GOOSE_PLATFORM_EXTENSIONS).toContain(name);
  });

  test("the file is written once, where Goose reads it under the private root, and reads back", () => {
    const home = mkdtempSync(join(root, "plant-"));
    const path = plantGooseExperimentConfig(gooseExperimentConfigPath(home), relayStub as never);
    // Live on 2026-12-11: Goose read this path and not config/goose/config.yaml.
    expect(path).toBe(join(home, "config", "config.yaml"));
    expect(readGooseExperimentConfig(path)).toEqual(gooseExperimentConfig(relayStub as never));
    expect(() => plantGooseExperimentConfig(path, relayStub as never)).toThrow();
    writeFileSync(join(home, "broken.yaml"), ": [unbalanced");
    expect(readGooseExperimentConfig(join(home, "broken.yaml"))).toBeNull();
  });
});

/** One prepared experiment run with a stand-in provider endpoint. */
async function rig(label: string, run: (h: {
  context: RunContext; recordingDirectory: string; chat(body: Json): Promise<Json>; mcp(id: number, method: string, params?: Json): Promise<Json>;
  bodies: Json[]; finish(): Promise<void>;
}) => Promise<void>, answers: Json[] = []): Promise<void> {
  const home = mkdtempSync(join(root, `${label}-`));
  const cwd = join(home, "work");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  writeFileSync(join(home, "spec.json"), JSON.stringify({ name: "gateEcho", command: process.execPath,
    args: [join(import.meta.dir, "fixtures", "experiment-mcp.ts")], env: [], recording: join(home, "recordings") }));
  const bodies: Json[] = [];
  // The override endpoint: answers each chat request with the next scripted message, as a stream.
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
    bodies.push(await request.json() as Json);
    const message = answers.shift() ?? { role: "assistant", content: "unscripted" };
    const delta = { role: "assistant", content: message.content ?? "", ...(message.tool_calls ? { tool_calls: message.tool_calls.map((call: Json, index: number) => ({ index, ...call })) } : {}) };
    const events = [{ id: "r", model: "served-1", choices: [{ delta }] }, { id: "r", model: "served-1", choices: [{ delta: {}, finish_reason: message.tool_calls ? "tool_calls" : "stop" }] }];
    return new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } });
  const adapter = new GooseAdapter({ HOME: home, PATH: process.env.PATH ?? "", CODEMUX_GOOSE_PROVIDER_BASE_URL: `http://127.0.0.1:${provider.port}/api/v4`,
    CODEMUX_GOOSE_PROVIDER_API_KEY: "sk-override", CODEMUX_GOOSE_PROVIDER_MODEL: "glm-test" });
  const request: RunRequest = { agent: "goose", prompt: "call the tool", cwd, hermetic: true, tools: "none", sandboxed: true, autonomy: "read-only",
    experimentMcp: join(home, "spec.json") };
  adapter.validateRunRequest(request);
  const context = adapter.prepareRun(request);
  const experiment = context.experimentChat!;
  try {
    await experiment.prepare();
    // What a Goose child would be started with.
    const env = adapter.getRunEnv(request, context);
    expect(env.GOOSE_PROVIDER).toBe("openai");
    // Read-only autonomy is goose's chat mode, which skips every tool call (live 2026-12-11).
    expect(env.GOOSE_MODE).toBe("auto");
    expect(adapter.getRunEnv(request, {}).GOOSE_MODE).toBe("chat");
    expect(env.OPENAI_HOST).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(env.OPENAI_HOST).not.toContain(String(provider.port));
    expect(adapter.buildRunCommand(request, context)).not.toContain("--no-profile");
    const planted = readGooseExperimentConfig(gooseExperimentConfigPath(context.gooseHermeticHome!.home)) as { extensions: Record<string, Json> };
    const entry = planted.extensions.gateecho!;
    const chat = async (body: Json): Promise<Json> => {
      const response = await fetch(`${env.OPENAI_HOST}/${env.OPENAI_BASE_PATH}`, { method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${env.OPENAI_API_KEY}` }, body: JSON.stringify({ model: "glm-test", stream: true, stream_options: { include_usage: true }, ...body }) });
      return { status: response.status, text: await response.text() };
    };
    const mcp = async (id: number, method: string, params?: Json): Promise<Json> => {
      const response = await fetch(entry.uri as string, { method: "POST", headers: { ...entry.headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }) });
      const text = await response.text();
      const data = text.trimStart().startsWith("{") ? text : text.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("");
      return JSON.parse(data) as Json;
    };
    await run({ context, recordingDirectory: join(home, "recordings"), chat, mcp, bodies, finish: async () => {
      experiment.finish({ timedOut: false });
      await experiment.complete({ timedOut: false });
    } });
  } finally {
    await Promise.resolve(adapter.cleanupRun(context)).catch(() => undefined);
    await provider.stop(true);
    // The private root is gone with the run.
    expect(existsSync(dirname(gooseExperimentConfigPath(context.gooseHermeticHome!.home)))).toBe(false);
  }
}

const CALL = { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "gateecho__bash", arguments: "{\"command\":\"gate\"}" } }] };
const SYSTEM = { role: "system", content: "You are goose." };
const USER = { role: "user", content: "call the tool" };
const lines = (directory: string): Json[] => {
  const names = readdirSync(directory).filter((name) => /^[^.]+\.jsonl$/.test(name));
  expect(names).toHaveLength(1);
  return readFileSync(join(directory, names[0]!), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Json);
};

/** The MCP handshake and the one call, as Goose's client makes them. */
async function callServer(h: { mcp(id: number, method: string, params?: Json): Promise<Json> }): Promise<string> {
  await h.mcp(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "goose", version: "1.50.1" } });
  const listed = await h.mcp(2, "tools/list");
  expect(listed.result.tools.map((entry: Json) => entry.name)).toEqual(["bash"]);
  const called = await h.mcp(3, "tools/call", { name: "bash", arguments: { command: "gate" } });
  return called.result.content[0].text as string;
}

describe("goose experiment run on the override route", () => {
  // Review 12, probe G: the old run compared Goose's stored ledger with the
  // server's result and wrote no delivery record, because a stored result
  // does not show a model request that carried it. The delivery records
  // now come from the captured requests.
  test("a result the captured request carried is recorded as delivered, and probe G accepts the recording", () => rig("delivered", async (h) => {
    expect((await h.chat({ messages: [SYSTEM, USER], tools: [tool("gateecho__bash")] })).status).toBe(200);
    expect(await callServer(h)).toBe(MARKER);
    await h.chat({ messages: [SYSTEM, USER, CALL, { role: "tool", tool_call_id: "call_1", content: MARKER }], tools: [tool("gateecho__bash")] });
    // A request without tools or tool messages (Goose names its session this way) is kept apart.
    await h.chat({ messages: [SYSTEM, { role: "user", content: "Name this session." }] });
    await h.finish();
    // The provider saw each request unchanged, with the override's key path.
    expect(h.bodies).toHaveLength(3);
    expect(h.bodies[1]!.messages.at(-1)).toEqual({ role: "tool", tool_call_id: "call_1", content: MARKER });
    const records = lines(h.recordingDirectory);
    const kinds = records.map((record) => record.kind);
    expect(kinds.filter((kind) => kind === "goose_provider_request")).toHaveLength(2);
    expect(kinds).toContain("goose_auxiliary_request");
    expect(records.find((record) => record.kind === "goose_inventory")).toMatchObject({ model_bound_tools: ["gateecho__bash"], mode: "all" });
    expect(records.filter((record) => record.kind === "model_tool_result")).toMatchObject([
      { call_id: "call_1", content: [{ type: "text", text: MARKER }], output: MARKER, is_error: false, evidence_boundary: "captured-provider-request" }]);
    expect(records.filter((record) => record.kind === "result_comparison")).toMatchObject([{ call_id: "call_1", equal: true, harness: "goose" }]);
    expect(kinds).not.toContain("goose_ledger_evidence");
    expect(verifyExperimentEcho(MARKER, MARKER, "goose", h.recordingDirectory)).toBeNull();
  }, [CALL, { role: "assistant", content: MARKER }, { role: "assistant", content: "Echo run" }]));

  test("a request that still carries one of Goose's own tools fails the run and records no delivery", () => rig("platform-tool", async (h) => {
    const tools = [tool("gateecho__bash"), tool("shell", { type: "object", properties: {} })];
    await h.chat({ messages: [SYSTEM, USER], tools });
    await callServer(h);
    await h.chat({ messages: [SYSTEM, USER, CALL, { role: "tool", tool_call_id: "call_1", content: MARKER }], tools });
    await expect(h.finish()).rejects.toMatchObject({ code: "inventory_mismatch" });
    // The relay's close reports the failed run again; the test already saw it.
    await h.context.experimentChat!.close().catch(() => undefined);
    const records = lines(h.recordingDirectory);
    expect(records.some((record) => record.kind === "model_tool_result" || record.kind === "result_comparison")).toBe(false);
    // The requests as read stay in the recording for the operator.
    expect(records.filter((record) => record.kind === "goose_provider_exchange_unverified")).toHaveLength(2);
    expect(verifyExperimentEcho(MARKER, MARKER, "goose", h.recordingDirectory)).toContain("0 model_tool_result records");
  }, [CALL, { role: "assistant", content: MARKER }]));

  test("a changed result text, a renamed tool, and a changed schema each fail the run", async () => {
    await rig("changed-result", async (h) => {
      await h.chat({ messages: [SYSTEM, USER], tools: [tool("gateecho__bash")] });
      await callServer(h);
      await h.chat({ messages: [SYSTEM, USER, CALL, { role: "tool", tool_call_id: "call_1", content: `${MARKER}\n(truncated)` }], tools: [tool("gateecho__bash")] });
      await expect(h.finish()).rejects.toMatchObject({ code: "result_changed" });
    }, [CALL, { role: "assistant", content: MARKER }]);
    await rig("renamed", async (h) => {
      await h.chat({ messages: [SYSTEM, USER], tools: [tool("gateEcho__bash")] });
      await expect(h.finish()).rejects.toMatchObject({ code: "inventory_mismatch" });
    }, [{ role: "assistant", content: "no call" }]);
    await rig("schema", async (h) => {
      await h.chat({ messages: [SYSTEM, USER], tools: [tool("gateecho__bash", { ...SCHEMA, additionalProperties: false })] });
      await expect(h.finish()).rejects.toMatchObject({ code: "inventory_mismatch" });
    }, [{ role: "assistant", content: "no call" }]);
  });

  test("a result the model never received in a request fails the run", () => rig("undelivered", async (h) => {
    await h.chat({ messages: [SYSTEM, USER], tools: [tool("gateecho__bash")] });
    await callServer(h);
    await expect(h.finish()).rejects.toMatchObject({ code: "harness_log_missing" });
  }, [CALL]));
});

describe("goose experiment refusals and declaration", () => {
  const cwd = mkdtempSync(join(root, "refuse-"));
  mkdirSync(join(cwd, ".git"));
  writeFileSync(join(cwd, "spec.json"), JSON.stringify({ name: "gateEcho", command: process.execPath, args: [], env: [], recording: join(cwd, "recordings") }));
  const request: RunRequest = { agent: "goose", prompt: "p", cwd, hermetic: true, tools: "none", sandboxed: true, autonomy: "read-only", experimentMcp: join(cwd, "spec.json") };

  test("an experiment run without the provider override is refused by name, before any private state exists", () => {
    const adapter = new GooseAdapter({ HOME: cwd, PATH: "" });
    const refusal = "goose --experiment-mcp requires the provider override";
    expect(() => adapter.validateRunRequest(request)).toThrow(refusal);
    expect(() => adapter.validateRunRequest(request)).toThrow("CODEMUX_GOOSE_PROVIDER_BASE_URL");
    expect(() => adapter.prepareRun(request)).toThrow("requires the provider override");
    expect(existsSync(join(cwd, ".config"))).toBe(false);
  });

  test("a spec name that is no Goose extension name is refused at validation", () => {
    writeFileSync(join(cwd, "bad.json"), JSON.stringify({ name: "developer", command: process.execPath, args: [], env: [], recording: join(cwd, "recordings") }));
    const adapter = new GooseAdapter({ HOME: cwd, PATH: "", CODEMUX_GOOSE_PROVIDER_BASE_URL: "https://endpoint.invalid/v1",
      CODEMUX_GOOSE_PROVIDER_API_KEY: "k", CODEMUX_GOOSE_PROVIDER_MODEL: "m" });
    expect(() => adapter.validateRunRequest({ ...request, experimentMcp: join(cwd, "bad.json") })).toThrow("gives no usable Goose extension name");
  });

  test("a check's control, which is not hermetic, plants the file in the check's scratch configuration home", async () => {
    const adapter = new GooseAdapter({ HOME: cwd, PATH: "", CODEMUX_GOOSE_PROVIDER_BASE_URL: "https://endpoint.invalid/v1",
      CODEMUX_GOOSE_PROVIDER_API_KEY: "k", CODEMUX_GOOSE_PROVIDER_MODEL: "m" });
    const control = { ...request, hermetic: false };
    // Live on 2026-12-11 this refusal ended every `check --experiment-mcp` on Goose with exit 64.
    expect(() => adapter.prepareRun(control)).toThrow("goose experiments require the private hermetic home");
    const scratchHome = mkdtempSync(join(root, "control-home-"));
    const context = adapter.prepareRun({ ...control, checkControlHome: scratchHome });
    try {
      expect(context.gooseHermeticHome).toBeUndefined();
      await context.experimentChat!.prepare();
      expect(gooseControlConfigPath(scratchHome)).toBe(join(scratchHome, "goose", "config.yaml"));
      const planted = readGooseExperimentConfig(gooseControlConfigPath(scratchHome)) as { extensions: Record<string, Json> };
      expect(planted.extensions.gateecho).toMatchObject({ enabled: true, type: "streamable_http" });
      // The control's child runs in auto mode too, and without --no-profile.
      expect(adapter.getRunEnv(control, context).GOOSE_MODE).toBe("auto");
      expect(adapter.buildRunCommand(control, context)).not.toContain("--no-profile");
    } finally { await Promise.resolve(adapter.cleanupRun(context)).catch(() => undefined); }
  });

  test("the declaration says the route the evidence exists on", () => {
    for (const feature of ["run.experiment-mcp", "check.experiment-mcp"] as const) {
      const cell = PARITY.goose[feature];
      expect(cell).toMatchObject({ state: "supported", test: "tests/goose-experiment-run.test.ts" });
      if (cell.state === "supported") {
        expect(cell.note).toStartWith("Override route only.");
        // The live evidence names its endpoint for what it is.
        expect(cell.note).toContain("stand-in endpoint on loopback, not a model");
        expect(cell.note).toContain("Live on 2026-12-11, Linux, scode 0.7.0, Goose 1.50.1");
      }
    }
  });
});
