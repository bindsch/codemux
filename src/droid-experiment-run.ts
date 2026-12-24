/**
 * Droid's experiment MCP run: the private brand home's `mcp.json` carries
 * the relay as an HTTP server, and the provider requests are read through
 * codemux's provider capture (src/experiment-chat-run.ts).
 *
 * Droid 0.221.0, read 2026-12-11 in the installed binary and in provider
 * requests recorded through codemux on a GLM 5.3 endpoint:
 * - An `mcp.json` server entry is `{type:"http", url, headers}` (the
 *   binary's server schema, beside `type:"stdio"`).
 * - MCP tools never reach the first request. The model loads one through
 *   Droid's own `ToolSearch` tool (`select:<server>___<tool>`); from the
 *   next request on the tool is in `tools` under that name with the
 *   server's description and input schema unchanged. The binary sets
 *   `mcpToolSearchEnabled:!0` and has no switch for it, so the spec must
 *   accept it by name (accept_harness_schema: ["droid-tool-search"]).
 * - A tool result reaches the model as the server's text, unchanged.
 * - Every MCP tool has an impact level of at least `low`
 *   (`mcpAutonomyOverrides[<server>].defaultLevel` accepts only low,
 *   medium and high), and a run without `--auto` allows none. The
 *   experiment child therefore runs `--auto low` with a tool list of
 *   `ToolSearch` and the probe server's tools only: no Droid tool that
 *   reads, writes or executes is in the request (the capture proves it).
 */
import { writeFileSync } from "node:fs";
import type { RunContext } from "./run-context.js";
import { createDroidHermeticHome } from "./droid-hermetic.js";
import { writeDroidProviderSettings } from "./droid-provider.js";
import { ChatExperimentRun } from "./experiment-chat-run.js";
import { ExperimentProviderCapture } from "./experiment-meter-capture.js";
import { experimentToolTimeoutSeconds, readExperimentRunSpec } from "./experiment-mcp.js";
import type { ProviderOverride } from "./provider-override.js";
import { droidStreamFold } from "./result-envelope/droid.js";
import type { LaunchIntent, RunRequest } from "./types.js";
import { UsageRefusalError } from "./validation.js";
import { assertSingleTextResult, type ChatExperimentProfile } from "./experiment-chat-content.js";
import { droidExperimentConfigPath } from "./droid-mcp.js";
import type { JsonObject } from "./experiment-server.js";
import { finalizeAll } from "./run-finalizers.js";

export const DROID_EXPERIMENT_SCHEMA = "droid-tool-search";
/** Droid's loader for deferred tools, the one tool it pins. */
export const DROID_TOOL_SEARCH = "ToolSearch";

export function droidExperimentToolName(server: string, tool: string): string {
  return `${server}___${tool}`;
}

/** The tools Droid tells the model it may load: the "Deferred tools:" list
 * of a system reminder in a user message, one name per line. A tool the
 * model has loaded leaves the list and joins the request's tools. */
export function droidDeferredTools(messages: readonly JsonObject[]): string[] {
  const names: string[] = [];
  for (const message of messages) {
    if (message?.role !== "user") continue;
    const texts = typeof message.content === "string" ? [message.content]
      : Array.isArray(message.content) ? message.content.map((part: JsonObject) => typeof part?.text === "string" ? part.text : "") : [];
    for (const text of texts) {
      for (const match of text.matchAll(/(?:^|\n)Deferred tools:\n([\s\S]*?)\n<\/system-reminder>/g)) {
        names.push(...match[1]!.split("\n").map((line: string) => line.trim()).filter((line: string) => line !== ""));
      }
    }
  }
  return [...new Set(names)];
}

export const DROID_EXPERIMENT_PROFILE: ChatExperimentProfile = {
  harness: "droid",
  toolName: droidExperimentToolName,
  parameters: (inputSchema: JsonObject) => inputSchema,
  harnessTools: new Set([DROID_TOOL_SEARCH]),
  inventory: "loaded",
  offered: droidDeferredTools,
  input: (args) => args,
  contents: (_tool, text) => [text],
  assertResult: (result) => assertSingleTextResult("Droid", result),
};

/** The settings keys an experiment run adds to its per-run settings file:
 * the probe server's tools at the lowest impact level Droid has. */
export function droidExperimentSettings(server: string): JsonObject {
  return { mcpAutonomyOverrides: { [server]: { defaultLevel: "low" } } };
}

/** Writes the relay's entry as the private brand home's only server. */
export function plantDroidExperimentMcp(home: string, relay: { url: string; token: string; spec: { name: string } }, timeoutSeconds: number): string {
  const path = droidExperimentConfigPath(home);
  writeFileSync(path, `${JSON.stringify({ mcpServers: { [relay.spec.name]: {
    type: "http", url: relay.url, headers: { Authorization: `Bearer ${relay.token}` },
    disabled: false, timeout: timeoutSeconds * 1000,
  } } })}\n`, { mode: 0o600, flag: "wx" });
  return path;
}

/** What the adapter lends an experiment run: its environment, its meter
 * route key, the real brand home, and its own override and model readers
 * (the override is read again once the capture's route is open). */
export interface DroidExperimentHost {
  environment: NodeJS.ProcessEnv;
  routeKey: object;
  brandHome: string;
  provider(): (ProviderOverride & { baseUrl: string; apiKey: string }) | null;
  model(): string;
}

/** Prepares an experiment run. The provider capture opens first, so the
 * settings file written next carries the capture's address. A check's
 * planted control is not hermetic: its server file goes to the check's
 * scratch home (RunRequest.checkControlHome). */
export function openDroidExperiment(request: RunRequest, launch: LaunchIntent, host: DroidExperimentHost): RunContext {
  if (launch.printOnly) throw new UsageRefusalError("Droid experiment MCP cannot be prepared for a print-only preview");
  const spec = readExperimentRunSpec(request);
  const upstream = host.provider();
  if (upstream === null) {
    throw new UsageRefusalError("droid --experiment-mcp requires the provider override: codemux reads the requests the model receives between Droid and the override endpoint (set CODEMUX_DROID_PROVIDER_BASE_URL, _API_KEY and _MODEL)");
  }
  if (!request.hermetic && request.checkControlHome === undefined) throw new UsageRefusalError("droid --experiment-mcp requires --hermetic");
  const model = host.model();
  const capture = new ExperimentProviderCapture("droid", host.routeKey, upstream.baseUrl);
  const context: RunContext = {};
  try {
    capture.start();
    const home = request.hermetic ? (context.droidHermeticHome = createDroidHermeticHome(host.brandHome)).home : request.checkControlHome!;
    context.droidProviderSettings = writeDroidProviderSettings(host.brandHome, host.provider()!, model, false, droidExperimentSettings(spec.name));
    const experiment = new ChatExperimentRun(DROID_EXPERIMENT_PROFILE, spec, request.cwd ?? process.cwd(), host.environment, capture, {
      inner: droidStreamFold(), stdin: request.prompt, finalize: () => {},
      plant: (relay) => { plantDroidExperimentMcp(home, relay, experimentToolTimeoutSeconds(spec)); },
    });
    return { ...context, stdoutSink: experiment, experimentChat: experiment, experimentRecording: experiment.recordingPath };
  } catch (error) {
    try { finalizeAll(null, [() => context.droidProviderSettings?.finalize(), () => context.droidHermeticHome?.finalize()]); } catch { /* The preparation error is the one reported. */ }
    void capture.close().catch(() => undefined);
    throw error;
  }
}
