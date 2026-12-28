import { getAdapter } from "./adapters/index.js";
import { unknownSkips } from "./config-defaults.js";
import type { EnvironmentRow } from "./doctor-model.js";
import { selectModel } from "./model-selection.js";
import { PROJECT_FILE, loadProjectDefaults, type ProjectDefaults } from "./project-defaults.js";
import { AGENT_IDS, type AgentId, type CodemuxConfig } from "./types.js";

/** The project defaults of one directory, or why they cannot be read. */
function readProject(config: CodemuxConfig, cwd: string): { project: ProjectDefaults | null; error: string | null } {
  try {
    return { project: loadProjectDefaults(cwd, config.models), error: null };
  } catch (error) {
    return { project: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/** What a plain launch in `cwd` selects, by the launch's own function, so an
 * endpoint or a provider override shows here too. */
function effective(agent: AgentId, config: CodemuxConfig, cwd: string, ignoreProject: boolean, environment: NodeJS.ProcessEnv): string {
  try {
    const { description } = selectModel({ adapter: getAdapter(agent, environment), config, option: undefined, selectable: true,
      cwd, passthroughEnv: [], ignoreProject });
    return `${agent}: ${description!.replace(/^model: /, "")}`;
  } catch (error) {
    // An incomplete provider override, for example: the launch is refused with this text.
    return `${agent}: launches are refused: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}`;
  }
}

const perAgent = (config: CodemuxConfig, cwd: string, ignoreProject: boolean, environment: NodeJS.ProcessEnv): string[] =>
  AGENT_IDS.map((agent) => effective(agent, config, cwd, ignoreProject, environment));

/** One line per harness: the model a launch here gets, and its source. */
export function defaultModelLines(config: CodemuxConfig, cwd = process.cwd(), environment = process.env): string[] {
  const { error } = readProject(config, cwd);
  return [...(error === null ? [] : [`${error} (the lines below leave it out)`]), ...perAgent(config, cwd, error !== null, environment)];
}

function skipNotes(rules: CodemuxConfig["defaults"], source: string): string[] {
  return Object.entries(rules ?? {}).flatMap(([agent, rule]) => {
    const unknown = unknownSkips(agent as AgentId, rule);
    return unknown.length === 0 ? []
      : [`${source} skips ${agent} ${unknown.join(", ")}, which is not a version codemux knows in that family`];
  });
}

/** The `defaults` row of the environment block. */
export function defaultModelsRow(config: CodemuxConfig, cwd = process.cwd(), environment = process.env): EnvironmentRow {
  const { project, error } = readProject(config, cwd);
  if (error !== null) {
    return { state: "invalid", severity: "broken", detail: error,
      remedy: `fix ${PROJECT_FILE}, or pass -m: a launch that needs a default model from this directory is refused` };
  }
  const notes = [...skipNotes(config.defaults, "config.yaml"), ...skipNotes(project?.rules, PROJECT_FILE)];
  return {
    state: "ok", severity: "ok", remedy: null,
    detail: [perAgent(config, cwd, false, environment).join("; "), ...notes.map((note) => `note: ${note}`)].join("; "),
  };
}
