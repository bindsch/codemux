/**
 * The tool carriers of an aider run, behind one seam for the adapter.
 *
 * Aider has no MCP client. An `--experiment-mcp` run and an
 * `--enable-playwright-mcp` run both put codemux's tool loop
 * (tool-loop/chat-loop.ts) in place of the provider-override endpoint:
 * aider is given the loop's URL as OPENAI_API_BASE. The experiment run
 * records what the model received (aider-experiment-run.ts); the
 * Playwright run attaches the trust-checked server (aider-playwright.ts).
 */
import { AiderExperimentRun } from "./aider-experiment-run.js";
import { AiderPlaywrightTools } from "./aider-playwright.js";
import { aiderProjectSettingsNote, readAiderProjectSettings } from "./aider-project-settings.js";
import { readExperimentRunSpec } from "./experiment-mcp.js";
import { placeholderLoopbackUrl } from "./loopback-base-url.js";
import { buildPlaywrightSandboxMcp } from "./mcp.js";
import { attachPlaywrightSocketDir } from "./playwright-sandbox.js";
import type { RunContext } from "./run-context.js";
import { sandboxRestrictsNetwork, type SandboxOptions } from "./sandbox.js";
import { ChatToolLoop } from "./tool-loop/chat-loop.js";
import type { LaunchIntent, RunRequest } from "./types.js";
import { UsageRefusalError } from "./validation.js";
import { finalizeAll, finalizeAllAsync } from "./run-finalizers.js";

export interface AiderToolsContext extends RunContext {
  experimentAider?: AiderExperimentRun;
  aiderPlaywright?: { loop: ChatToolLoop; tools: AiderPlaywrightTools };
  /** The base URL aider is given in place of the override's. */
  aiderToolUrl?: string;
}

/** Both carriers stand in for an OpenAI-compatible endpoint, so both need the override. */
export function assertAiderToolsRequest(request: Pick<RunRequest, "experimentMcp" | "enablePlaywrightMcp">, overrideActive: boolean): void {
  const option = request.experimentMcp !== undefined ? "--experiment-mcp" : request.enablePlaywrightMcp === true ? "--enable-playwright-mcp" : null;
  if (option === null || overrideActive) return;
  throw new UsageRefusalError(`aider ${option} requires a provider override (CODEMUX_AIDER_PROVIDER_BASE_URL, _API_KEY and _MODEL): ` +
    "aider has no MCP client, so codemux runs the tool calls in a loop that stands in for an OpenAI-compatible endpoint");
}

/** Builds the carrier of this run, if it asked for one. `env` is the
 * child environment built without the `--pass-env` names; the Playwright
 * server gets it without the credential names (toolServerEnv). Nothing
 * listens on a print-only launch. */
export function prepareAiderTools(request: RunRequest, upstreamBaseUrl: string | undefined, environment: NodeJS.ProcessEnv,
  env: Record<string, string>, sandbox: SandboxOptions | undefined, launch: LaunchIntent): AiderToolsContext {
  const cwd = request.cwd ?? process.cwd();
  // What the project's configuration contributed, once per launch (aider-project-settings.ts).
  if (request.experimentProjectSettings && !launch.printOnly) console.error(aiderProjectSettingsNote(readAiderProjectSettings(cwd)));
  if (upstreamBaseUrl === undefined) return {};
  if (request.experimentMcp !== undefined) {
    const experimentAider = new AiderExperimentRun(readExperimentRunSpec(request), cwd, environment, upstreamBaseUrl);
    return { experimentAider, experimentRecording: experimentAider.recordingPath, aiderToolUrl: experimentAider.url };
  }
  if (request.enablePlaywrightMcp !== true || request.sandboxed !== true || sandbox === undefined) return {};
  // Aider reaches the loop on loopback, which these policies deny: the
  // provider-only proxy forwards to the override's endpoint and nothing else.
  if (sandboxRestrictsNetwork(sandbox)) {
    throw new UsageRefusalError("aider --enable-playwright-mcp runs the browser calls in codemux's tool loop, a loopback HTTP listener, " +
      "and refuses --sandbox-no-net, --sandbox-provider-net and --sandbox-trust untrusted");
  }
  if (launch.printOnly) return { aiderToolUrl: placeholderLoopbackUrl(upstreamBaseUrl) };
  // The same refusal the other carriers give for a missing or untrusted binary, before anything starts.
  buildPlaywrightSandboxMcp(true, { enabled: true, pathEnv: env.PATH ?? "", forbiddenRoot: cwd, autonomy: request.autonomy });
  const socketDir = attachPlaywrightSocketDir(sandbox);
  socketDir.create();
  try {
    const tools = new AiderPlaywrightTools({ cwd, autonomy: request.autonomy, sandbox, env, socketDir, headless: true });
    const loop = new ChatToolLoop(upstreamBaseUrl, tools);
    return { aiderPlaywright: { loop, tools }, aiderToolUrl: loop.start() };
  } catch (error) { socketDir.finalize(); throw error; }
}

export async function closeAiderTools(context: AiderToolsContext | undefined): Promise<void> {
  await finalizeAllAsync(null, [() => context?.experimentAider?.close(), () => context?.aiderPlaywright?.loop.stop(),
    () => context?.aiderPlaywright?.tools.close()]);
}

export function closeAiderToolsSync(context: AiderToolsContext | undefined): void {
  finalizeAll(null, [() => context?.experimentAider?.closeSync(), () => context?.aiderPlaywright?.loop.stopSync(),
    () => context?.aiderPlaywright?.tools.closeSync()]);
}

/** The result of a Playwright run whose tool loop kept a failure: a
 * request that failed after its tools ran fails the run, whatever Aider
 * did next and whatever it exited with (review 24, tool-loop/chat-loop.ts). */
export function withAiderToolLoopFailure<T extends { success: boolean; exitCode: number; stderr: string }>(result: T, context: AiderToolsContext | undefined): T {
  const failure = context?.aiderPlaywright?.loop.toolsRanFailure ?? null;
  if (failure === null) return result;
  return { ...result, success: false, exitCode: result.exitCode || 1, stderr: `${result.stderr}\nError: codemux tool loop: ${failure.message}\n` };
}
