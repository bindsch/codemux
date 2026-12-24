import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenHandsAdapter } from "../src/adapters/openhands.js";
import { assertExperimentMcpUnavailable, EXPERIMENT_MCP_HARNESSES, EXPERIMENT_MCP_HARNESS_SCHEMAS, validateExperimentRequest } from "../src/experiment-mcp.js";
import { FEATURE_FLOORS } from "../src/harness-contracts.js";
import {
  OPENHANDS_ADDED_PROPERTIES, OPENHANDS_CONTROL_PROFILE, OPENHANDS_EXPERIMENT_PREFIX, OPENHANDS_EXPERIMENT_PROFILE, OPENHANDS_EXPERIMENT_SCHEMA,
  openhandsDroppedConstraints, openhandsExperimentAgentSettings, openhandsRebuiltParameters, openhandsResultContent, openhandsSchemaAllowance,
  plantOpenhandsExperiment,
} from "../src/openhands-experiment-run.js";
import { PARITY } from "../src/parity/index.js";

// run.experiment-mcp and check.experiment-mcp for openhands: the spec
// accepts the SDK's schema rebuild by name, the recording states what the
// rebuild dropped, and the evidence is the provider requests codemux
// captures (src/openhands-experiment-run.ts).
function scratch(): { dir: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "codemux-openhands-exp-"));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}
function spec(dir: string, extra: Record<string, unknown> = {}): string {
  const path = join(dir, "spec.json");
  writeFileSync(path, JSON.stringify({ name: "probe", command: process.execPath, args: [], env: [], recording: dir, ...extra }));
  return path;
}
const ACCEPTED = { accept_harness_schema: [OPENHANDS_EXPERIMENT_SCHEMA], accept_harness_prefix: [OPENHANDS_EXPERIMENT_PREFIX] };

describe("openhands experiment MCP", () => {
  test("the table, the floor and the declarations list openhands with both acceptances", () => {
    expect(EXPERIMENT_MCP_HARNESSES.openhands).toEqual([OPENHANDS_EXPERIMENT_PREFIX]);
    expect(EXPERIMENT_MCP_HARNESS_SCHEMAS.openhands).toEqual([OPENHANDS_EXPERIMENT_SCHEMA]);
    expect(FEATURE_FLOORS.openhands?.["experiment-mcp"]).toBe("1.16.0");
    for (const feature of ["run.experiment-mcp", "check.experiment-mcp"] as const) {
      expect(PARITY.openhands[feature]).toMatchObject({ state: "supported", test: "tests/openhands-experiment-run.test.ts" });
    }
  });

  test("a spec must accept the schema rebuild and the result header by name", () => {
    const s = scratch();
    try {
      expect(() => assertExperimentMcpUnavailable("openhands", spec(s.dir))).toThrow('requires accept_harness_schema: ["openhands-action-schema"]');
      expect(() => assertExperimentMcpUnavailable("openhands", spec(s.dir, { accept_harness_schema: [OPENHANDS_EXPERIMENT_SCHEMA] })))
        .toThrow('requires accept_harness_prefix: ["openhands-tool-header"]');
      expect(() => assertExperimentMcpUnavailable("openhands", spec(s.dir, ACCEPTED))).not.toThrow();
      // The refusal says what the acceptance covers.
      expect(() => assertExperimentMcpUnavailable("openhands", spec(s.dir))).toThrow("drops enum and every other constraint");
    } finally { s.done(); }
  });

  test("the rebuilt schema keeps types and descriptions, drops enum, and adds the two SDK properties", () => {
    const rebuilt = openhandsRebuiltParameters({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", additionalProperties: false,
      properties: { mode: { type: "string", enum: ["a", "b"], description: "The mode." }, count: { type: "integer", minimum: 1 },
        tags: { type: "array", items: { type: "string", pattern: "^x" } } }, required: ["mode"] });
    expect(rebuilt).toEqual({ type: "object", required: ["mode", "security_risk"], properties: { ...OPENHANDS_ADDED_PROPERTIES,
      mode: { type: "string", description: "The mode." }, count: { type: "integer" }, tags: { type: "array", items: { type: "string" } } } });
  });

  test("the allowance record names every keyword the rebuild dropped", () => {
    const schema = { $schema: "s", type: "object", additionalProperties: false, properties: { mode: { type: "string", enum: ["a"], description: "d" },
      tags: { type: "array", items: { type: "string", pattern: "^x" }, minItems: 1 } }, required: ["mode"] };
    expect(openhandsDroppedConstraints(schema)).toEqual(["$schema", "additionalProperties", "properties.mode.enum", "properties.tags.items.pattern", "properties.tags.minItems"]);
    expect(openhandsSchemaAllowance([{ name: "bash", inputSchema: schema }])).toEqual({ accepted_schema: OPENHANDS_EXPERIMENT_SCHEMA,
      accepted_prefix: OPENHANDS_EXPERIMENT_PREFIX, added_properties: ["security_risk", "summary"],
      tools: [{ name: "bash", dropped: ["$schema", "additionalProperties", "properties.mode.enum", "properties.tags.items.pattern", "properties.tags.minItems"] }] });
  });

  test("a schema whose conversion was not read is refused, not guessed", () => {
    expect(() => openhandsRebuiltParameters({ type: "object", properties: { nested: { type: "object", properties: {} } } })).toThrow("scalar properties and arrays of scalars only");
    expect(() => openhandsRebuiltParameters({ type: "object", properties: { either: { type: ["string", "null"] } } })).toThrow("scalar properties");
    expect(() => openhandsRebuiltParameters({ type: "object", properties: { summary: { type: "string" } } })).toThrow("adds its own summary property");
    expect(() => openhandsRebuiltParameters({ type: "string" })).toThrow("object input schemas only");
  });

  test("the profile strips the added arguments, expects the header, and only the control accepts invoke_skill", () => {
    expect(OPENHANDS_EXPERIMENT_PROFILE.input({ security_risk: "LOW", summary: "s", command: "gate" })).toEqual({ command: "gate" });
    expect(OPENHANDS_EXPERIMENT_PROFILE.contents("bash", "text")).toEqual(["[Tool 'bash' executed.]\ntext"]);
    expect(openhandsResultContent("bash", "t")).toBe("[Tool 'bash' executed.]\nt");
    expect(OPENHANDS_EXPERIMENT_PROFILE.toolName("probe", "bash")).toBe("bash");
    expect(OPENHANDS_EXPERIMENT_PROFILE.harnessTools.has("invoke_skill")).toBe(false);
    expect(OPENHANDS_CONTROL_PROFILE.harnessTools.has("invoke_skill")).toBe(true);
  });

  test("the planted files carry the relay entry and a filter for the server's tools alone", () => {
    const s = scratch();
    try {
      const persistence = join(s.dir, ".openhands");
      const relay = { url: "http://127.0.0.1:9/mcp", token: "tok", spec: { name: "probe" },
        toolDefinitions: [{ name: "bash" }, { name: "a.b" }] };
      plantOpenhandsExperiment(persistence, "m-1", relay, 30);
      expect(JSON.parse(readFileSync(join(persistence, "mcp.json"), "utf8"))).toEqual({ mcpServers: { probe: { url: relay.url, transport: "http",
        headers: { Authorization: "Bearer tok" }, timeout: 30_000 } } });
      const settings = JSON.parse(readFileSync(join(persistence, "agent_settings.json"), "utf8"));
      expect(settings).toEqual(JSON.parse(openhandsExperimentAgentSettings("m-1", ["bash", "a.b"])));
      expect(settings).toMatchObject({ tools: [], include_default_tools: [], filter_tools_regex: "^(?:bash|a\\.b)$" });
      const filter = new RegExp(settings.filter_tools_regex);
      expect(["bash", "a.b"].every((name) => filter.test(name))).toBe(true);
      expect(["terminal", "file_editor", "axb", "bash2"].some((name) => filter.test(name))).toBe(false);
      // A second plant replaces the first; an empty inventory refuses.
      plantOpenhandsExperiment(persistence, "m-1", relay, 30);
      expect(() => plantOpenhandsExperiment(persistence, "m-1", { ...relay, toolDefinitions: [] }, 30)).toThrow("no server inventory");
    } finally { s.done(); }
  });

  test("a run outside --hermetic is refused, and the internal control home cannot be set by a caller", () => {
    const s = scratch();
    try {
      mkdirSync(join(s.dir, "home"));
      const adapter = new OpenHandsAdapter({ PATH: "", HOME: join(s.dir, "home"), CODEMUX_OPENHANDS_PROVIDER_BASE_URL: "https://provider.invalid/v1",
        CODEMUX_OPENHANDS_PROVIDER_API_KEY: "k", CODEMUX_OPENHANDS_PROVIDER_MODEL: "m-1" });
      const request = { agent: "openhands" as const, prompt: "p", tools: "none" as const, autonomy: "read-only" as const, cwd: s.dir, experimentMcp: spec(s.dir, ACCEPTED) };
      expect(() => adapter.prepareRun(request)).toThrow("requires --hermetic and the provider override");
      expect(() => adapter.prepareRun({ ...request, hermetic: true }, undefined, undefined, { printOnly: true })).toThrow("print-only");
      expect(existsSync(join(s.dir, "home", ".openhands", "mcp.json"))).toBe(false);
      expect(() => validateExperimentRequest({ ...request, hermetic: true, sandboxed: true, checkControlHome: s.dir })).toThrow("checkControlHome is internal");
    } finally { s.done(); }
  });
});
