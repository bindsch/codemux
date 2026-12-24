/**
 * The private home of a strict interactive launch.
 *
 * A strict sandbox is granted nothing under the operator's Gemini, Qwen, or
 * Kimi home, so a strict run, check, and session each start from a private
 * home the adapter's prepareRun creates and grants by path. The TUI takes
 * the same home through the same prepareRun: the home is created once,
 * granted through the launch's own sandbox options, and removed when the
 * TUI exits. The interactive command stays the adapter's TUI command.
 */
import type { BaseAdapter } from "./adapters/base.js";
import { sandboxIsStrict, type SandboxOptions } from "./sandbox.js";
import type { AutonomyLevel, ReasoningEffort, RunRequest } from "./types.js";

export interface StrictTuiInput {
  model?: string; cwd: string; autonomy: AutonomyLevel; effort?: ReasoningEffort;
  passthroughEnv?: readonly string[]; printOnly?: boolean;
}
export interface StrictTuiLaunch { command: string[]; env: Record<string, string>; cleanup: () => void }

/** The harnesses whose strict launch runs from a private home. */
export const STRICT_TUI_HOME_AGENTS: readonly string[] = ["gemini", "qwen", "kimi"];

/** Whether this TUI launch needs the strict private home. */
export function strictTuiHomeApplies(agentId: string, sandbox: SandboxOptions | undefined): sandbox is SandboxOptions {
  return sandbox !== undefined && sandboxIsStrict(sandbox) && STRICT_TUI_HOME_AGENTS.includes(agentId);
}

/** Prepare the strict private home and return the TUI command and
 * environment that select it. The caller runs cleanup on every exit path.
 * `sandbox` receives the home's grant (harnessStateDirs). */
export function prepareStrictTuiLaunch(adapter: BaseAdapter, sandbox: SandboxOptions, input: StrictTuiInput): StrictTuiLaunch {
  const request: RunRequest = { agent: adapter.id as RunRequest["agent"], prompt: "interactive launch", model: input.model,
    cwd: input.cwd, autonomy: input.autonomy, effort: input.effort, passthroughEnv: input.passthroughEnv, sandboxed: true };
  const context = adapter.prepareRun(request, sandbox.trust, sandbox, { printOnly: input.printOnly });
  try {
    const tui = adapter.buildTuiCommand(input.model, input.autonomy, input.effort, true, false, input.cwd);
    // Kimi selects its home through the command, as its strict run does;
    // Gemini and Qwen select theirs through the run environment.
    const kimiHome = context.kimiHermeticHome;
    const command = kimiHome === undefined ? tui : ["env", `KIMI_CODE_HOME=${kimiHome.kimiHome}`, ...tui];
    const geminiHome = (context as { geminiHermeticHome?: { home: string } }).geminiHermeticHome;
    const env = {
      ...adapter.getTuiEnv(input.model, input.autonomy, input.effort, true, input.passthroughEnv),
      ...(adapter.id === "kimi" ? {} : adapter.getRunEnv(request, context)),
      ...(geminiHome === undefined ? {} : { GEMINI_CLI_HOME: geminiHome.home }),
    };
    return { command, env, cleanup: () => adapter.cleanupRunSync(context) };
  } catch (error) { adapter.cleanupRunSync(context); throw error; }
}
