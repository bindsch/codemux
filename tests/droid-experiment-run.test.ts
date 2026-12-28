import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DroidAdapter } from "../src/adapters/droid.js";
import type { RunContext } from "../src/adapters/base.js";
import { DROID_EXPERIMENT_PROFILE, DROID_EXPERIMENT_SCHEMA, droidExperimentSettings, droidExperimentToolName, plantDroidExperimentMcp } from "../src/droid-experiment-run.js";
import { assertExperimentMcpUnavailable, EXPERIMENT_MCP_HARNESSES, EXPERIMENT_MCP_HARNESS_SCHEMAS } from "../src/experiment-mcp.js";
import { ExperimentProviderCapture } from "../src/experiment-meter-capture.js";
import { FEATURE_FLOORS } from "../src/harness-contracts.js";
import { plantCanary } from "../src/hermetic-canary.js";
import { HERMETIC_CHECK_CHANNELS } from "../src/hermetic-check-channels.js";
import { PARITY } from "../src/parity/index.js";
import { writeDroidProviderSettings } from "../src/droid-provider.js";

// run.experiment-mcp and check.experiment-mcp for droid: the relay rides
// the private brand home's mcp.json and the evidence is the provider
// requests codemux captures (src/droid-experiment-run.ts).
function scratch(): { dir: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "codemux-droid-exp-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}
function spec(dir: string, extra: Record<string, unknown> = {}): string {
  const path = join(dir, "spec.json");
  writeFileSync(path, JSON.stringify({ name: "probe", command: process.execPath, args: [], env: [], recording: dir, ...extra }));
  return path;
}
const OVERRIDE = { CODEMUX_DROID_PROVIDER_BASE_URL: "https://provider.invalid/v1", CODEMUX_DROID_PROVIDER_API_KEY: "k", CODEMUX_DROID_PROVIDER_MODEL: "m-1" };

describe("droid experiment MCP", () => {
  test("the table, the floor and the declarations list droid with its schema acceptance", () => {
    expect(EXPERIMENT_MCP_HARNESSES.droid).toEqual([]);
    expect(EXPERIMENT_MCP_HARNESS_SCHEMAS.droid).toEqual([DROID_EXPERIMENT_SCHEMA]);
    expect(FEATURE_FLOORS.droid?.["experiment-mcp"]).toBe("0.221.0");
    for (const feature of ["run.experiment-mcp", "check.experiment-mcp"] as const) {
      expect(PARITY.droid[feature]).toMatchObject({ state: "supported", test: "tests/droid-experiment-run.test.ts" });
    }
  });

  test("a spec that does not accept the ToolSearch loading is refused by name", () => {
    const s = scratch();
    try {
      expect(() => assertExperimentMcpUnavailable("droid", spec(s.dir))).toThrow('requires accept_harness_schema: ["droid-tool-search"]');
      expect(() => assertExperimentMcpUnavailable("droid", spec(s.dir, { accept_harness_schema: [DROID_EXPERIMENT_SCHEMA] }))).not.toThrow();
    } finally { s.done(); }
  });

  test("the relay entry is the private brand home's only server, written through no link", () => {
    const s = scratch();
    try {
      const relay = { url: "http://127.0.0.1:9/mcp", token: "tok", spec: { name: "probe" } };
      const path = plantDroidExperimentMcp(s.dir, relay, 30);
      expect(path).toBe(join(s.dir, ".factory", "mcp.json"));
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ mcpServers: { probe: { type: "http", url: relay.url,
        headers: { Authorization: "Bearer tok" }, disabled: false, timeout: 30_000 } } });
      // A link left where the file belongs is removed, never written through.
      const elsewhere = join(s.dir, "elsewhere.json");
      writeFileSync(elsewhere, "keep");
      rmSync(path);
      symlinkSync(elsewhere, path);
      plantDroidExperimentMcp(s.dir, relay, 30);
      expect(readFileSync(elsewhere, "utf8")).toBe("keep");
    } finally { s.done(); }
  });

  test("the settings file puts the server's tools at Droid's lowest impact level", () => {
    const s = scratch();
    try {
      expect(droidExperimentSettings("probe")).toEqual({ mcpAutonomyOverrides: { probe: { defaultLevel: "low" } } });
      const settings = writeDroidProviderSettings(s.dir, { baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", model: "m-1" }, "m-1", false, droidExperimentSettings("probe"));
      try {
        const file = JSON.parse(readFileSync(settings.path, "utf8"));
        expect(file.mcpAutonomyOverrides).toEqual({ probe: { defaultLevel: "low" } });
        expect(file.customModels[0].baseUrl).toBe("http://127.0.0.1:1/v1");
      } finally { settings.finalize(); }
    } finally { s.done(); }
  });

  test("the child runs --auto low with ToolSearch and the server's tools only", () => {
    const adapter = new DroidAdapter({ PATH: "", HOME: "/synthetic/home", ...OVERRIDE });
    const context = { experimentChat: { relay: { spec: { name: "probe" } } }, droidProviderSettings: { path: "/synthetic/settings.json", finalize: () => {} },
      droidHermeticHome: { home: "/synthetic/private", finalize: () => {} } } as unknown as RunContext;
    const command = adapter.buildRunCommand({ agent: "droid", prompt: "p", hermetic: true, tools: "none", autonomy: "read-only", experimentMcp: "/synthetic/spec.json" }, context);
    expect(command.slice(command.indexOf("--auto"), command.indexOf("--auto") + 2)).toEqual(["--auto", "low"]);
    expect(command.slice(command.indexOf("--only-tools"), command.indexOf("--only-tools") + 4)).toEqual(["--only-tools", "ToolSearch", "--add-tools", "MCP:probe"]);
    expect(command).toContain("HOME=/synthetic/private");
    // A run without the experiment keeps read-only: no --auto flag at all.
    expect(adapter.buildRunCommand({ agent: "droid", prompt: "p", hermetic: true, tools: "none", autonomy: "read-only" },
      { droidProviderSettings: context.droidProviderSettings, droidHermeticHome: context.droidHermeticHome })).not.toContain("--auto");
  });

  test("without the provider override the run is refused before any private state exists", () => {
    const s = scratch();
    try {
      const adapter = new DroidAdapter({ PATH: "", HOME: s.dir }, s.dir);
      expect(() => adapter.prepareRun({ agent: "droid", prompt: "p", hermetic: true, tools: "none", autonomy: "read-only",
        cwd: s.dir, experimentMcp: spec(s.dir, { accept_harness_schema: [DROID_EXPERIMENT_SCHEMA] }) })).toThrow("requires the provider override");
      expect(existsSync(join(s.dir, ".factory"))).toBe(false);
      expect(() => adapter.prepareRun({ agent: "droid", prompt: "p", experimentMcp: spec(s.dir) }, undefined, undefined, { printOnly: true })).toThrow("print-only");
    } finally { s.done(); }
  });

  test("the profile names tools server___tool and keeps schema, arguments and result text unchanged", () => {
    expect(droidExperimentToolName("probe", "bash")).toBe("probe___bash");
    const schema = { type: "object", properties: { a: { type: "string", enum: ["x"] } }, additionalProperties: false };
    expect(DROID_EXPERIMENT_PROFILE.parameters(schema)).toBe(schema);
    expect(DROID_EXPERIMENT_PROFILE.input({ a: "x" })).toEqual({ a: "x" });
    expect(DROID_EXPERIMENT_PROFILE.contents("bash", "text")).toEqual(["text"]);
    expect(() => DROID_EXPERIMENT_PROFILE.assertResult({ content: [{ type: "text", text: "t" }], isError: true })).toThrow("single text result");
  });
});

describe("provider capture", () => {
  test("keeps each chat request as sent upstream with its settled response, behind the adapter's route", async () => {
    const key = {};
    const seen: string[] = [];
    const capture = new ExperimentProviderCapture("droid", key, "https://provider.invalid/v1", async (request) => {
      seen.push(new URL(request.url).pathname);
      const body = await request.json() as { n: number };
      if (body.n === 2) return new Response("{\"error\":\"rate\"}", { status: 429, headers: { "content-type": "application/json" } });
      return new Response(`data: ${JSON.stringify({ id: "r", model: "m", choices: [{ delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } });
    });
    const local = capture.start();
    try {
      expect(local).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/cmx-[0-9a-f]{32}\/v1$/);
      // A second capture over the same environment object is refused.
      expect(() => new ExperimentProviderCapture("droid", key, "https://provider.invalid/v1").start()).toThrow("already has a provider meter");
      for (const n of [1, 2]) {
        const response = await fetch(`${local}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "hi" }], n }) });
        await response.text();
      }
      const exchanges = await capture.exchanges();
      expect(seen).toEqual(["/v1/chat/completions", "/v1/chat/completions"]);
      expect(exchanges.map((exchange) => exchange.status)).toEqual([200, 429]);
      expect(exchanges[0]!.request.messages).toEqual([{ role: "user", content: "hi" }]);
      expect(exchanges[0]!.response?.choices[0].message).toEqual({ role: "assistant", content: "OK" });
      expect(exchanges[1]!.response).toBeNull();
    } finally { await capture.close(); }
  });
});

describe("a prepared experiment run", () => {
  const FIXTURE = join(import.meta.dir, "fixtures", "experiment-mcp.ts");
  const prepared = (dir: string) => {
    const adapter = new DroidAdapter({ PATH: process.env.PATH ?? "", HOME: dir, ...OVERRIDE }, dir);
    const request = { agent: "droid" as const, prompt: "call the tool", hermetic: true, tools: "none" as const, autonomy: "read-only" as const, cwd: dir,
      experimentMcp: spec(dir, { args: [FIXTURE], accept_harness_schema: [DROID_EXPERIMENT_SCHEMA] }) };
    return { adapter, request };
  };

  test("the settings file names the capture, the private home gets the relay as its only server, and cleanup removes both", async () => {
    const s = scratch();
    try {
      const { adapter, request } = prepared(s.dir);
      const context = adapter.prepareRun(request);
      const experiment = context.experimentChat!;
      try {
        expect(context.stdoutSink).toBe(experiment);
        expect(context.experimentRecording).toBe(experiment.recordingPath);
        expect(dirname(experiment.recordingPath)).toBe(realpathSync(s.dir));
        // The model requests go to codemux's capture, which forwards to the override endpoint.
        const settings = JSON.parse(readFileSync(context.droidProviderSettings!.path, "utf8"));
        expect(settings.customModels[0].baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/cmx-[0-9a-f]{32}\/v1$/);
        expect(settings.mcpAutonomyOverrides).toEqual({ probe: { defaultLevel: "low" } });
        const home = context.droidHermeticHome!.home;
        const planted = join(home, ".factory", "mcp.json");
        // The server entry is written once the relay listens, not before.
        expect(existsSync(planted)).toBe(false);
        await experiment.prepare();
        const entry = JSON.parse(readFileSync(planted, "utf8")).mcpServers;
        expect(Object.keys(entry)).toEqual(["probe"]);
        expect(entry.probe).toMatchObject({ type: "http", disabled: false, headers: { Authorization: `Bearer ${experiment.relay.token}` } });
        expect(entry.probe.url).toBe(experiment.relay.url);
        // The prompt reaches Droid on stdin, through the run's sink.
        const written: string[] = [];
        experiment.start((text) => written.push(text), () => {}, () => {});
        expect(written.join("")).toContain("call the tool");
        // A second run over the same adapter while this one is open is refused, and leaves no second private home.
        expect(() => adapter.prepareRun(request)).toThrow("already has a provider meter");
        expect(existsSync(home)).toBe(true);
      } finally { await Promise.resolve(adapter.cleanupRun(context)).catch(() => undefined); }
      expect(existsSync(context.droidHermeticHome!.home)).toBe(false);
      expect(existsSync(context.droidProviderSettings!.path)).toBe(false);
      // The route is free again after the cleanup.
      const again = adapter.prepareRun(request);
      await Promise.resolve(adapter.cleanupRun(again)).catch(() => undefined);
    } finally { s.done(); }
  });

  test("a run that is not hermetic is refused, unless it is a check's control with its scratch home", async () => {
    const s = scratch();
    try {
      const { adapter, request } = prepared(s.dir);
      expect(() => adapter.prepareRun({ ...request, hermetic: false })).toThrow("droid --experiment-mcp requires --hermetic");
      const controlHome = mkdtempSync(join(s.dir, "control-"));
      const context = adapter.prepareRun({ ...request, hermetic: false, checkControlHome: controlHome });
      try {
        expect(context.droidHermeticHome).toBeUndefined();
        await context.experimentChat!.prepare();
        expect(Object.keys(JSON.parse(readFileSync(join(controlHome, ".factory", "mcp.json"), "utf8")).mcpServers)).toEqual(["probe"]);
      } finally { await Promise.resolve(adapter.cleanupRun(context)).catch(() => undefined); }
    } finally { s.done(); }
  });
});

describe("check control home", () => {
  test("the scratch home is a sibling of the cwd, so a read-only sandbox can grant it for writing", () => {
    for (const experiment of [false, true]) {
      const canary = plantCanary(HERMETIC_CHECK_CHANNELS.droid as never, undefined, experiment);
      try {
        expect(canary.home).toBeDefined();
        expect(dirname(canary.home!)).toBe(dirname(canary.cwd));
        expect(canary.home!.startsWith(`${canary.cwd}/`)).toBe(false);
        expect(existsSync(join(canary.home!, ".factory", "AGENTS.md"))).toBe(true);
      } finally { canary.cleanup(); }
      expect(existsSync(canary.home!)).toBe(false);
      expect(existsSync(canary.cwd)).toBe(false);
    }
  });
});
