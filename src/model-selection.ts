import type { BaseAdapter } from "./adapters/base.js";
import { HARNESS_DEFAULT, ruleModel } from "./config-defaults.js";
import { resolveModel } from "./config.js";
import { configuredEndpoint } from "./configured-endpoint.js";
import { warnDeprecated } from "./deprecations.js";
import { MODEL_DEFAULTS } from "./model-defaults.js";
import { PROJECT_FILE, loadProjectDefaults, type ProjectDefaults } from "./project-defaults.js";
import type { AgentId, CodemuxConfig } from "./types.js";
import { validateWorkingDirectory } from "./validation.js";

/** The model of one launch and where it comes from. */
export interface ModelSelection {
  /** What codemux puts in the request; undefined passes no model. */
  model: string | undefined;
  /** The typed `-m` value when it was an alias (the ledger's model_alias);
   * a default that is configured as an alias reports only its model. */
  alias: string | undefined;
  /** `model: <name>, <source>` for the launch line, or null when this mode
   * of the harness takes no model. */
  description: string | null;
  /** A stderr line that explains why codemux passes no model. */
  note: string | null;
}

export interface ModelRequest {
  adapter: BaseAdapter;
  config: CodemuxConfig;
  /** The `-m` value; undefined when the option is absent. */
  option: string | undefined;
  /** Whether this mode of the harness takes a model. */
  selectable: boolean;
  /** The launch's working directory; undefined is the current one. */
  cwd: string | undefined;
  passthroughEnv: readonly string[];
  /** A hermetic run, or a probe in a directory codemux makes. */
  ignoreProject: boolean;
  /** The recorded model of the session a launch resumes, null when it has
   * none; absent on a fresh launch. Without `-m` the session keeps it. */
  recorded?: string | null | undefined;
  /** The launch needs a typed `-m` (Codex experiments); the adapter refuses. */
  requireOption?: boolean;
  /** The --harness-home directory, which holds the harness's configuration. */
  harnessHome?: string | undefined;
  /** The harness gets a private configuration without the operator's file
   * (usesPrivateConfig). */
  privateConfig?: boolean;
  /** The launch loads the project's own settings (--experiment-project-settings). */
  projectSettings?: boolean | undefined;
}

const passNone = (source: string, note: string | null = null): ModelSelection =>
  ({ model: undefined, alias: undefined, description: `model: harness default, ${source}`, note });

const configHint = (agent: AgentId): string => `Set defaults.${agent} in the codemux config.yaml, or pass -m.`;

function named(name: string, source: string, agent: AgentId, config: CodemuxConfig): ModelSelection {
  if (name === HARNESS_DEFAULT) return passNone(source);
  const model = resolveModel(name, agent, config);
  return {
    model,
    alias: undefined,
    description: `model: ${model}, ${source}`,
    note: null,
  };
}

/** The default of one harness: the project's, the user's, or the shipped. */
export function defaultModel(
  agent: AgentId,
  config: CodemuxConfig,
  project: ProjectDefaults | null
): ModelSelection {
  const projectRule = project?.rules[agent];
  if (projectRule !== undefined) {
    return named(ruleModel(agent, projectRule), `project default in ${PROJECT_FILE}`, agent, config);
  }
  const userRule = config.defaults?.[agent];
  if (userRule !== undefined) {
    return named(ruleModel(agent, userRule), "user default in config.yaml", agent, config);
  }
  const { default: family, families } = MODEL_DEFAULTS[agent];
  if (family !== null) {
    const model = families[family]![0]!.model;
    return { model, alias: undefined, description: `model: ${model}, codemux default`, note: null };
  }
  return passNone(
    "no codemux default",
    `Note: codemux ships no default model for ${agent}, because the login or the ${agent} settings decide ` +
      `which models are available. ${configHint(agent)}`
  );
}

/**
 * Chooses the model of a launch. Precedence: a model named by `-m`, a
 * provider override (also over `-m harness-default`), the resumed session's model, the project's defaults, the user's defaults, the
 * shipped default. An override never receives a default: it names its model,
 * or the adapter refuses it.
 */
export function selectModel(request: ModelRequest): ModelSelection {
  const { adapter, config, option } = request;
  const agent = adapter.id;
  // `-m ""` is a given option, never "no model": resolveModel's
  // validateModelName refuses it (review round 159).
  if (option !== undefined && option !== HARNESS_DEFAULT) {
    return { ...named(option, "-m", agent, config), alias: config.models[option] === undefined ? undefined : option };
  }
  if (!request.selectable) return { model: undefined, alias: undefined, description: null, note: null };
  const override = adapter.providerOverride();
  if (override !== null) {
    const none = passNone("the provider override names no model");
    return override.model === undefined ? none
      : { ...none, description: `model: ${override.model}, provider override` };
  }
  if (option === HARNESS_DEFAULT) return passNone(`-m ${HARNESS_DEFAULT}`);
  if (request.recorded !== undefined) {
    return request.recorded === null ? passNone("resumed session")
      : { model: request.recorded, alias: undefined, description: `model: ${request.recorded}, resumed session`, note: null };
  }
  if (request.requireOption) return passNone("no -m");
  const project = request.ignoreProject ? null
    : loadProjectDefaults(validateWorkingDirectory(request.cwd) ?? process.cwd(), config.models);
  const configured = project?.rules[agent] !== undefined || config.defaults?.[agent] !== undefined;
  const selected = defaultModel(agent, config, project);
  if (configured || selected.model === undefined) return selected;
  // The variables the child gets, not the caller's: codemux drops some.
  const child = adapter.buildExecutionEnv({}, request.passthroughEnv, { printOnly: true });
  const endpoint = configuredEndpoint(agent, child, {
    ...request, projectDirectory: request.projectSettings ? validateWorkingDirectory(request.cwd) ?? process.cwd() : undefined,
  });
  if (endpoint === null) return selected;
  return passNone(
    `because of ${endpoint}`,
    `Note: ${endpoint} can send ${agent} to another endpoint, so codemux passes no default model. ${configHint(agent)}`
  );
}

/** ` (model: ...)` for a launch line, or nothing. */
export function modelSuffix(selection: ModelSelection): string {
  return selection.description === null ? "" : ` (${selection.description})`;
}

/** The stderr lines of every launch: the deprecation warning, the note about
 * a missing default, and the line with the model and its source. */
export function announceLaunch(
  verb: string,
  agent: AgentId,
  selection: ModelSelection,
  sandboxed: boolean
): void {
  warnDeprecated(agent);
  if (selection.note !== null) console.error(selection.note);
  console.error(`${verb} ${agent}${modelSuffix(selection)}${sandboxed ? " (sandboxed)" : ""}...`);
}
