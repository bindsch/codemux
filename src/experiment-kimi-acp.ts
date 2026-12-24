import { validateProjectSettingsRunRequest } from "./claude-project-settings.js";
import { readExperimentRunSpec } from "./experiment-mcp.js";
import { ExperimentKimiRun } from "./experiment-kimi-run.js";
import { applyKimiPrintDefaults, kimiPrintPolicy } from "./kimi-acp-home.js";
import { KIMI_ACP_SETUP_MS, KimiAcpRun, prepareKimiAcpRun } from "./kimi-acp-run.js";
import { createKimiPolicyHome, type KimiStrictPlan } from "./kimi-run-policy.js";
import type { RunContext } from "./run-context.js";
import type { RunRequest } from "./types.js";
import { UsageRefusalError } from "./validation.js";

/**
 * The run context of a Kimi prompt carried over `kimi acp`, experiment
 * runs included, so a prompt from a file or stdin never rides argv.
 * - `--experiment-project-settings`: the plain hermetic carrier. The
 *   mode's gate runs first, as in print mode; `kimi acp` takes no
 *   `--skills-dir`, so the repository's own channels load, which is what
 *   the mode asks for.
 * - `--experiment-mcp`: the private hermetic home, the relay's MCP entry
 *   and the tool allowlist in that home (ExperimentKimiRun.prepare), and
 *   the experiment sink driving the ACP carrier.
 */
export function prepareKimiAcpCarried(request: RunRequest, brandHome: string, strict: KimiStrictPlan | undefined,
  printOnly: boolean, model: string | undefined, environment: NodeJS.ProcessEnv): RunContext {
  if (request.experimentProjectSettings) validateProjectSettingsRunRequest(request);
  if (!request.experimentMcp) return prepareKimiAcpRun(request, brandHome, strict, printOnly, model, environment);
  if (printOnly) throw new UsageRefusalError("Kimi experiment MCP cannot be prepared for a print-only preview");
  const spec = readExperimentRunSpec(request);
  const home = createKimiPolicyHome(brandHome, request, false, strict);
  try {
    applyKimiPrintDefaults(home.kimiHome);
    const carrier = new KimiAcpRun(request.prompt, model, KIMI_ACP_SETUP_MS,
      { kimiHome: home.kimiHome, policy: kimiPrintPolicy(home.kimiHome, environment) });
    const experiment = new ExperimentKimiRun(spec, request.cwd ?? process.cwd(), home.kimiHome, home.agentFile, environment, carrier);
    return { kimiHermeticHome: home, experimentKimi: experiment, experimentRecording: experiment.recordingPath, stdoutSink: experiment };
  } catch (error) { home.finalize(); throw error; }
}
