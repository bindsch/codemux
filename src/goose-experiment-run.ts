/**
 * Goose's experiment MCP run: the private configuration root's
 * `config.yaml` carries the relay as a streamable HTTP extension, and the
 * provider requests are read through codemux's provider capture
 * (src/experiment-chat-run.ts), as on Droid and OpenHands.
 *
 * Why the capture: Goose's own session ledger stores each tool call and
 * result, but it does not show a model request that carried the result.
 * A Goose experiment always runs on a provider override (a hermetic Goose
 * run has no other provider, src/adapters/goose.ts), so the loopback
 * forwarder between Goose and the override endpoint already exists. The
 * run keeps every chat-completions request as it was sent, and the
 * delivery records come from those requests (`captured-provider-request`).
 *
 * What Goose sends, live on 2026-12-11 (Linux, Goose 1.50.1, scode
 * 0.7.0, through `codemux run` and `codemux check`, against a stand-in
 * chat endpoint on loopback that logs each request, answers a request
 * with tools by calling the tool the request names, and answers a request
 * with a tool result by repeating it; it is no model, so this shows what
 * Goose sends and what codemux records, not how a model behaves):
 * - The override route is the OpenAI chat wire (`model`, `messages`,
 *   `tools`, `stream`, `stream_options`). Goose first lists `/models` and
 *   sends one request without tools (its session name).
 * - With the planted file, the requests carry one tool: the server's, as
 *   `<key>__<tool>` (`gateecho__bash`), with the server's description and
 *   input schema unchanged. No platform tool is in them.
 * - A tool result reaches the endpoint as `{role:"tool", tool_call_id,
 *   content:<the server's text>}`.
 * - In `chat` mode, which read-only autonomy maps to, Goose runs no tool
 *   and gives the model "the tool call was skipped in goose chat mode" as
 *   the result. The experiment child therefore runs in `auto` mode
 *   (src/adapters/goose.ts).
 * - Without the disabled platform entries below, Goose ended right after
 *   its banner, before any model request (two of two runs).
 * - Goose's own request logs of override runs on a GLM 5.3 endpoint
 *   (2026-12-09) show the same wire, and that a private root without any
 *   extension entry declares the platform tools (shell, write, edit and
 *   fifteen more).
 *
 * The verification does not depend on any of this staying true: a request
 * that carries any tool but the server's, or a server tool under another
 * name or schema, fails the run with `inventory_mismatch`, and the
 * recording keeps the requests as read.
 *
 * `--tools none`: the run declares each platform extension disabled in the
 * planted file, in the form the `--no-web` layer uses for the skills
 * extension (src/goose-no-web.ts). `--no-profile` is not usable: it skips
 * the configuration file's extensions, the relay's included.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import yaml from "js-yaml";
import { assertSingleTextResult, type ChatExperimentProfile } from "./experiment-chat-content.js";
import { ChatExperimentRun, type ChatExperimentRelay } from "./experiment-chat-run.js";
import { experimentToolTimeoutSeconds, type ExperimentSpec } from "./experiment-mcp.js";
import { ExperimentProviderCapture } from "./experiment-meter-capture.js";
import { readUtf8FileBounded } from "./file-io.js";
import { gooseStreamFold } from "./goose-answer.js";
import type { ProviderOverride } from "./provider-override.js";
import type { RunContext } from "./run-context.js";
import type { RunRequest } from "./types.js";
import { UsageRefusalError } from "./validation.js";

/** The refusal of an experiment run without the provider override. */
export const GOOSE_EXPERIMENT_OVERRIDE_REFUSAL = "goose --experiment-mcp requires the provider override: codemux reads the requests " +
  "the model receives between Goose and the override endpoint (set CODEMUX_GOOSE_PROVIDER_BASE_URL, _API_KEY and _MODEL)";

/** Goose's platform extensions whose tools a default run declares: the
 * prefixes of the live requests (`apps`, `extensionmanager`, `todo`), the
 * skills extension of the `--no-web` layer, and the three whose tools carry
 * no prefix (developer: shell, edit, write, tree, read_image; analyze;
 * summon: load, delegate). */
export const GOOSE_PLATFORM_EXTENSIONS: readonly string[] = ["developer", "analyze", "summon", "todo", "apps", "extensionmanager", "skills"];

/** The key Goose files an extension under and prefixes its tools with.
 * The run plants the entry under a name that is already in that form
 * (lowercase letters, digits and `_`), so Goose's own normalization has
 * nothing to change and the model-bound tool names are known in advance. */
export function gooseExtensionKey(name: string): string {
  const key = name.toLowerCase().replace(/[^a-z0-9_]/g, "");
  if (key === "" || GOOSE_PLATFORM_EXTENSIONS.includes(key)) {
    throw new UsageRefusalError(`goose --experiment-mcp: the spec name ${JSON.stringify(name)} gives no usable Goose extension name; ` +
      "use letters and digits, and not the name of a Goose platform extension");
  }
  return key;
}

export function gooseExperimentToolName(server: string, tool: string): string {
  return `${gooseExtensionKey(server)}__${tool}`;
}

export const GOOSE_EXPERIMENT_PROFILE: ChatExperimentProfile = {
  harness: "goose",
  toolName: gooseExperimentToolName,
  parameters: (inputSchema) => inputSchema,
  // No tool of Goose's own may stay in a request: the run is `--tools none`.
  harnessTools: new Set<string>(),
  inventory: "all",
  input: (args) => args,
  contents: (_tool, text) => [text],
  assertResult: (result) => assertSingleTextResult("Goose", result),
};

/** The private root's configuration: the relay as the one enabled
 * extension, and each platform extension disabled. */
export function gooseExperimentConfig(relay: Pick<ChatExperimentRelay, "url" | "token" | "spec">): Record<string, unknown> {
  const key = gooseExtensionKey(relay.spec.name);
  const disabled = Object.fromEntries(GOOSE_PLATFORM_EXTENSIONS.map((name) => [name,
    { enabled: false, type: "platform", name, description: "Off for a codemux experiment run", bundled: true, available_tools: [] }]));
  return {
    extensions: {
      ...disabled,
      [key]: {
        enabled: true,
        type: "streamable_http",
        name: key,
        description: "codemux experiment server",
        uri: relay.url,
        headers: { Authorization: `Bearer ${relay.token}` },
        timeout: experimentToolTimeoutSeconds(relay.spec as ExperimentSpec),
      },
    },
  };
}

/** Where Goose reads `config.yaml` under the private root. With
 * GOOSE_PATH_ROOT set, Goose keeps its directories directly under the
 * root (`config/`, `data/sessions/sessions.db`, `state/logs/`), with no
 * `goose` level. Live on 2026-12-11: a run with the file here alone
 * loaded the relay; a run with it at `config/goose/config.yaml` alone
 * never contacted the relay. */
export function gooseExperimentConfigPath(home: string): string {
  return join(home, "config", "config.yaml");
}

/** Where a check's control reads it. The control is not hermetic: its
 * XDG_CONFIG_HOME is the check's scratch home (hermetic-check-channels.ts),
 * and without GOOSE_PATH_ROOT Goose's configuration directory is the
 * `goose` directory under it, beside the planted `.goosehints`. */
export function gooseControlConfigPath(checkControlHome: string): string {
  return join(checkControlHome, "goose", "config.yaml");
}

/** Writes the configuration file. `wx`: the directory is freshly made, so
 * an existing file is not this run's and is not replaced. */
export function plantGooseExperimentConfig(path: string, relay: Pick<ChatExperimentRelay, "url" | "token" | "spec">): string {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, yaml.dump(gooseExperimentConfig(relay)), { mode: 0o600, flag: "wx" });
  return path;
}

/** What the adapter lends an experiment run: its environment, its meter
 * route key, and its own override reader. */
export interface GooseExperimentHost {
  environment: NodeJS.ProcessEnv;
  routeKey: object;
  provider(): (ProviderOverride & { baseUrl: string; apiKey: string }) | null;
}

/** Prepares an experiment run whose configuration file is `configPath`.
 * The provider capture opens first: from then on the adapter's override
 * reader gives the capture's address, which is what Goose is launched with. */
export function openGooseExperiment(request: RunRequest, spec: ExperimentSpec, configPath: string, host: GooseExperimentHost,
  relay?: ChatExperimentRelay): Pick<RunContext, "stdoutSink" | "experimentChat" | "experimentRecording"> {
  const upstream = host.provider();
  if (upstream === null) throw new UsageRefusalError(GOOSE_EXPERIMENT_OVERRIDE_REFUSAL);
  gooseExtensionKey(spec.name);
  const capture = new ExperimentProviderCapture("goose", host.routeKey, upstream.baseUrl);
  try {
    capture.start();
    const experiment = new ChatExperimentRun(GOOSE_EXPERIMENT_PROFILE, spec, request.cwd ?? process.cwd(), host.environment, capture, {
      // The same stream fold as every other Goose run; the prompt rides stdin (`-i -`).
      inner: gooseStreamFold(), stdin: request.prompt, finalize: () => {},
      plant: (planted) => { plantGooseExperimentConfig(configPath, planted); },
      ...(relay === undefined ? {} : { relay }),
    });
    return { stdoutSink: experiment, experimentChat: experiment, experimentRecording: experiment.recordingPath };
  } catch (error) {
    void capture.close().catch(() => undefined);
    throw error;
  }
}

/** Reads the planted configuration back, for tests and the launch receipt. */
export function readGooseExperimentConfig(path: string): Record<string, unknown> | null {
  try {
    const parsed = yaml.load(readUtf8FileBounded(path, { maxBytes: 1024 * 1024, label: "Goose experiment config", noFollow: true }));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}
