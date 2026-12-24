/**
 * OpenHands' experiment MCP run: the private persistence directory's
 * `mcp.json` carries the relay as an HTTP server, the agent settings keep
 * only the probe server's tools, and the provider requests are read
 * through codemux's provider capture (src/experiment-chat-run.ts).
 *
 * OpenHands 1.16.0 with SDK 1.21.0, read 2026-12-11 in the installed
 * packages and in provider requests recorded through codemux on a GLM 5.3
 * endpoint:
 * - `mcp.json` under OPENHANDS_PERSISTENCE_DIR is a fastmcp config
 *   (fastmcp/mcp_config.py RemoteMCPServer: url, transport, headers).
 * - The SDK rebuilds every MCP input schema (openhands/sdk/mcp/tool.py
 *   _create_mcp_action_type, tool/schema.py:25-52 py_type and :108-170
 *   _process_schema_node): a property keeps its JSON type and its
 *   description; `enum` and every other constraint, `$schema` and
 *   `additionalProperties` are dropped. It adds the required enum property
 *   `security_risk` and the optional string property `summary`
 *   (tool/tool.py:427-428). The spec accepts this by name
 *   (accept_harness_schema: ["openhands-action-schema"]) and the recording
 *   states it (`openhands_schema_allowance`), with the constraints dropped
 *   from each tool.
 * - The SDK's logger removes the final tool list
 *   (llm/utils/telemetry.py:361-367), so the request is read on the wire.
 * - A tool result reaches the model as "[Tool '<name>' executed.]\n" and
 *   the server's text (sdk/mcp/definition.py:63), accepted by
 *   accept_harness_prefix: ["openhands-tool-header"].
 */
import { lstatSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertSingleTextResult, type ChatExperimentProfile } from "./experiment-chat-content.js";
import { ExperimentFailure, ExperimentFailureCode as Code } from "./experiment-records.js";
import type { JsonObject } from "./experiment-server.js";
import { OPENHANDS_AGENT_SETTINGS } from "./openhands-agent-settings.js";
import { openhandsMcpConfigPath } from "./openhands-mcp.js";
import { ownDirectoryUnder } from "./openhands-private-dirs.js";
import { ChatExperimentRun } from "./experiment-chat-run.js";
import type { RunContext } from "./run-context.js";
import { ExperimentProviderCapture } from "./experiment-meter-capture.js";
import { experimentToolTimeoutSeconds, type ExperimentSpec } from "./experiment-mcp.js";

export const OPENHANDS_EXPERIMENT_SCHEMA = "openhands-action-schema";
export const OPENHANDS_EXPERIMENT_PREFIX = "openhands-tool-header";

/** The two properties the SDK adds to every tool (tool/tool.py:427-428
 * and the security analyzer's risk field), as the wire carries them. */
export const OPENHANDS_ADDED_PROPERTIES: Readonly<Record<string, JsonObject>> = {
  security_risk: { type: "string", description: "Security risk levels for actions.\n\nBased on OpenHands security risk levels but adapted for agent-sdk.\nInteger values allow for easy comparison and ordering.", enum: ["UNKNOWN", "LOW", "MEDIUM", "HIGH"] },
  summary: { type: "string", description: "A concise summary (approximately 10 words) describing what this specific action does. Focus on the key operation and target. Example: 'List all Python files in current directory'" },
};
const SCALARS = new Set(["string", "integer", "number", "boolean"]);

function mismatch(message: string): never {
  throw new ExperimentFailure(Code.InventoryMismatch, `OpenHands ${message}`);
}

/** One property as the SDK rebuilds it. Only the forms whose conversion
 * was verified are accepted: a scalar and an array of scalars. Every other
 * form, an object-typed property included, fails with InventoryMismatch. */
function rebuiltProperty(name: string, value: unknown): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) mismatch(`cannot rebuild the property ${name}: it is not a schema object`);
  const spec = value as JsonObject;
  const description = typeof spec.description === "string" && spec.description !== "" ? { description: spec.description } : {};
  if (SCALARS.has(spec.type)) return { type: spec.type, ...description };
  if (spec.type === "array" && spec.items !== null && typeof spec.items === "object" && SCALARS.has(spec.items.type)) {
    return { type: "array", items: { type: spec.items.type }, ...description };
  }
  return mismatch(`schema conversion is verified for scalar properties and arrays of scalars only; ${name} is neither`);
}

/** The model-bound `parameters` of a server input schema. */
export function openhandsRebuiltParameters(inputSchema: JsonObject): JsonObject {
  if (inputSchema.type !== "object") mismatch("supports object input schemas only");
  const source = (inputSchema.properties ?? {}) as Record<string, unknown>;
  const required = new Set<unknown>(Array.isArray(inputSchema.required) ? inputSchema.required : []);
  const properties: JsonObject = { ...OPENHANDS_ADDED_PROPERTIES };
  for (const [name, spec] of Object.entries(source)) {
    if (name in OPENHANDS_ADDED_PROPERTIES) mismatch(`adds its own ${name} property, which the server tool already uses`);
    properties[name] = rebuiltProperty(name, spec);
  }
  return { type: "object", properties, required: [...Object.keys(source).filter((name) => required.has(name)), "security_risk"] };
}

/** What the rebuild removed from one input schema, for the recording:
 * the paths of every keyword the model-bound schema no longer carries. */
export function openhandsDroppedConstraints(inputSchema: JsonObject): string[] {
  const rebuilt = openhandsRebuiltParameters(inputSchema);
  const dropped: string[] = [];
  for (const key of Object.keys(inputSchema)) if (!["type", "properties", "required"].includes(key)) dropped.push(key);
  for (const [name, spec] of Object.entries((inputSchema.properties ?? {}) as Record<string, JsonObject>)) {
    const kept = rebuilt.properties[name] as JsonObject;
    for (const key of Object.keys(spec)) {
      if (key === "items") {
        for (const inner of Object.keys(spec.items as JsonObject)) if (inner !== "type") dropped.push(`properties.${name}.items.${inner}`);
      } else if (!isDeepStrictEqual(kept[key], spec[key])) dropped.push(`properties.${name}.${key}`);
    }
  }
  return dropped.sort();
}

export function openhandsResultContent(tool: string, text: string): string {
  return `[Tool '${tool}' executed.]\n${text}`;
}

export const OPENHANDS_EXPERIMENT_PROFILE: ChatExperimentProfile = {
  harness: "openhands",
  toolName: (_server, tool) => tool,
  parameters: openhandsRebuiltParameters,
  harnessTools: new Set(["finish", "think"]),
  inventory: "all",
  input: (args) => {
    if (args === null || typeof args !== "object" || Array.isArray(args)) return args;
    const { security_risk: _risk, summary: _summary, ...rest } = args as JsonObject;
    return rest;
  },
  contents: (tool, text) => [openhandsResultContent(tool, text)],
  assertResult: (result) => assertSingleTextResult("OpenHands", result),
};

/** A check's planted control loads the canary skill on purpose, and
 * OpenHands then adds its own `invoke_skill` tool past the name filter
 * (live, 2026-12-11). Only the control accepts it: a hermetic run has no
 * skill, so the tool in its request fails the inventory check. */
export const OPENHANDS_CONTROL_PROFILE: ChatExperimentProfile = { ...OPENHANDS_EXPERIMENT_PROFILE,
  harnessTools: new Set([...OPENHANDS_EXPERIMENT_PROFILE.harnessTools, "invoke_skill"]) };

/** The allowance record: which spec values accepted the rebuild, and what
 * it removed from each tool. */
export function openhandsSchemaAllowance(tools: readonly JsonObject[]): JsonObject {
  return {
    accepted_schema: OPENHANDS_EXPERIMENT_SCHEMA,
    accepted_prefix: OPENHANDS_EXPERIMENT_PREFIX,
    added_properties: Object.keys(OPENHANDS_ADDED_PROPERTIES),
    tools: tools.map((tool) => ({ name: tool.name, dropped: openhandsDroppedConstraints(tool.inputSchema as JsonObject) })),
  };
}

/** The MCP protocol revision the relay asks the server for before launch:
 * the newest handshake revision of the client OpenHands 1.16.0 ships
 * (mcp_types/version.py HANDSHAKE_PROTOCOL_VERSIONS, mcp 2.3.0). */
const OPENHANDS_MCP_PROTOCOL = "2025-11-25";

/** Opens the experiment host over an already created private home. The
 * capture starts first, so the override the adapter delivers next is the
 * capture's address. */
export function openOpenhandsExperiment(input: { spec: ExperimentSpec; cwd: string; environment: NodeJS.ProcessEnv;
  routeKey: object; upstream: string; model: string; persistenceDir: string }): RunContext {
  const capture = new ExperimentProviderCapture("openhands", input.routeKey, input.upstream);
  try {
    capture.start();
    const host = new ChatExperimentRun(input.spec.control === true ? OPENHANDS_CONTROL_PROFILE : OPENHANDS_EXPERIMENT_PROFILE, input.spec, input.cwd, input.environment, capture, {
      inner: null, stdin: null, finalize: () => {}, preloadProtocol: OPENHANDS_MCP_PROTOCOL,
      plant: (relay) => {
        plantOpenhandsExperiment(input.persistenceDir, input.model, relay, experimentToolTimeoutSeconds(input.spec));
        relay.record("openhands_schema_allowance", openhandsSchemaAllowance(relay.toolDefinitions ?? []));
      },
    });
    return { experimentChat: host, experimentRecording: host.recordingPath, stdoutSink: host };
  } catch (error) { void capture.close().catch(() => undefined); throw error; }
}

function escapeRegex(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

/** The agent settings of an experiment run: no default tool, and a name
 * filter that keeps the probe server's tools alone
 * (src/openhands-agent-settings.ts for the two fields). */
export function openhandsExperimentAgentSettings(model: string, toolNames: readonly string[]): string {
  return JSON.stringify({ llm: { model, usage_id: "agent" }, tools: [], include_default_tools: [],
    filter_tools_regex: `^(?:${toolNames.map(escapeRegex).join("|")})$` });
}

function replaceFile(path: string, text: string): void {
  const old = lstatSync(path, { throwIfNoEntry: false });
  if (old?.isDirectory()) throw new Error(`the openhands private home holds a directory at ${path}`);
  if (old) unlinkSync(path);
  writeFileSync(path, `${text}\n`, { mode: 0o600, flag: "wx" });
}

/** Writes the relay's server entry and the tool filter into the private
 * persistence directory. Runs once the relay has read the server's tools. */
export function plantOpenhandsExperiment(persistenceDir: string, model: string,
  relay: { url: string; token: string; spec: { name: string }; toolDefinitions: readonly JsonObject[] | undefined },
  timeoutSeconds: number): void {
  if (!relay.toolDefinitions?.length) throw new ExperimentFailure(Code.InventoryMismatch, "OpenHands experiment has no server inventory");
  ownDirectoryUnder(dirname(persistenceDir), [basename(persistenceDir)]);
  replaceFile(openhandsMcpConfigPath(persistenceDir), JSON.stringify({ mcpServers: { [relay.spec.name]: {
    url: relay.url, transport: "http", headers: { Authorization: `Bearer ${relay.token}` }, timeout: timeoutSeconds * 1000,
  } } }));
  replaceFile(join(persistenceDir, OPENHANDS_AGENT_SETTINGS),
    openhandsExperimentAgentSettings(model, relay.toolDefinitions.map((tool) => String(tool.name))));
}
