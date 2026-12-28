import { ConfigError } from "./config-error.js";
import { MODEL_DEFAULTS } from "./model-defaults.js";
import {
  AGENT_IDS,
  type AgentId,
  type ModelDefaultRule,
  type ModelDefaultRules,
  type ModelMapping,
} from "./types.js";
import { validateModelName } from "./validation.js";

/** The reserved model name that means "pass no model". */
export const HARNESS_DEFAULT = "harness-default";

const MAX_SKIPPED_VERSIONS = 64;
/** No spaces, so a padded label is refused instead of matching no version,
 * and no control characters, because `doctor` prints unknown labels. */
const VERSION_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Letters, digits, and the punctuation model ids use. Never a leading dash:
 * a name from a repository must not read as an option of the harness. */
const PROJECT_MODEL_PATTERN = /^[A-Za-z0-9@][A-Za-z0-9@._:/+,=[\]-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Text from a file, safe to print: no control characters. */
export function printable(text: string, limit: number): string {
  return text.slice(0, limit).replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "?");
}

const quoted = (value: unknown): string => `'${printable(String(value), 80)}'`;

function own<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

function parseHold(
  agent: AgentId,
  value: unknown,
  models: Readonly<Record<string, ModelMapping>>,
  untrusted: boolean
): ModelDefaultRule {
  let hold: string;
  try {
    hold = validateModelName(value);
  } catch {
    throw new ConfigError(`defaults for ${agent}: 'hold' must be a valid model name`);
  }
  if (untrusted && !PROJECT_MODEL_PATTERN.test(hold)) {
    throw new ConfigError(`defaults for ${agent}: ${quoted(hold)} is not a model name a project file may set`);
  }
  const alias = own(models, hold);
  if (alias !== undefined && alias[agent] === undefined) {
    throw new ConfigError(`defaults for ${agent}: the model alias ${quoted(hold)} has no model for ${agent}`);
  }
  return { hold };
}

function parseSkip(agent: AgentId, value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_SKIPPED_VERSIONS ||
      value.some((entry) => typeof entry !== "string" || !VERSION_LABEL.test(entry))) {
    throw new ConfigError(
      `defaults for ${agent}: 'skip' must be a list of at most ${MAX_SKIPPED_VERSIONS} version labels in quotes, for example ["5.6"]`
    );
  }
  return value as string[];
}

function parseFollow(agent: AgentId, entry: Record<string, unknown>): ModelDefaultRule {
  const { default: shipped, families } = MODEL_DEFAULTS[agent];
  const names = Object.keys(families);
  const known = names.length > 0
    ? `known families: ${names.join(", ")}`
    : `codemux has no tested models for ${agent}; use 'hold'`;
  if (entry.follow !== undefined && typeof entry.follow !== "string") {
    throw new ConfigError(`defaults for ${agent}: 'follow' must be a family name (${known})`);
  }
  const follow = (entry.follow as string | undefined) ?? shipped;
  if (follow === null) {
    throw new ConfigError(
      `defaults for ${agent}: 'skip' needs 'follow', because codemux ships no default for ${agent} (${known})`
    );
  }
  const versions = own(families, follow);
  if (versions === undefined) {
    throw new ConfigError(`defaults for ${agent}: unknown family ${quoted(follow)} (${known})`);
  }
  const skip = parseSkip(agent, entry.skip);
  if (versions.every(({ version }) => skip.includes(version))) {
    throw new ConfigError(
      `defaults for ${agent}: 'skip' leaves no model in the family ${follow} ` +
        `(tested: ${versions.map(({ version }) => version).join(", ")})`
    );
  }
  return { follow, skip };
}

function parseRule(
  agent: AgentId,
  entry: unknown,
  models: Readonly<Record<string, ModelMapping>>,
  untrusted: boolean
): ModelDefaultRule {
  if (typeof entry === "string") return parseHold(agent, entry, models, untrusted);
  if (!isRecord(entry) || Object.keys(entry).length === 0) {
    throw new ConfigError(
      `defaults for ${agent} must be a model name, a mapping with 'follow' and 'skip', or a mapping with 'hold'`
    );
  }
  const unknown = Object.keys(entry).filter((key) => key !== "follow" && key !== "skip" && key !== "hold");
  if (unknown.length > 0) {
    throw new ConfigError(`defaults for ${agent}: unknown setting ${unknown.slice(0, 5).map(quoted).join(", ")}`);
  }
  if (entry.hold === undefined) return parseFollow(agent, entry);
  if (entry.follow !== undefined || entry.skip !== undefined) {
    throw new ConfigError(`defaults for ${agent}: 'hold' cannot be combined with 'follow' or 'skip'`);
  }
  return parseHold(agent, entry.hold, models, untrusted);
}

/** Parses the `defaults` key. `untrusted` is the project file: its model
 * names also have to match PROJECT_MODEL_PATTERN. */
export function parseModelDefaults(
  value: unknown,
  models: Readonly<Record<string, ModelMapping>>,
  untrusted = false
): ModelDefaultRules {
  if (value === undefined) return {};
  if (!isRecord(value)) {
    throw new ConfigError("'defaults' must be a mapping of agents to default models");
  }
  const rules: ModelDefaultRules = {};
  for (const [name, entry] of Object.entries(value)) {
    if (!(AGENT_IDS as readonly string[]).includes(name)) {
      throw new ConfigError(`defaults: unknown agent ${quoted(name)} (agents: ${AGENT_IDS.join(", ")})`);
    }
    rules[name as AgentId] = parseRule(name as AgentId, entry, models, untrusted);
  }
  return rules;
}

/** The name one rule selects: the held name, or the newest tested model of
 * the family that is not skipped (parseFollow made sure there is one). */
export function ruleModel(agent: AgentId, rule: ModelDefaultRule): string {
  if ("hold" in rule) return rule.hold;
  return MODEL_DEFAULTS[agent].families[rule.follow]!.find(({ version }) => !rule.skip.includes(version))!.model;
}

/** Skipped versions the family does not have. They are accepted, because a
 * label can name a future or a retired version; `doctor` prints them. */
export function unknownSkips(agent: AgentId, rule: ModelDefaultRule): string[] {
  if ("hold" in rule) return [];
  const versions = MODEL_DEFAULTS[agent].families[rule.follow]!;
  return rule.skip.filter((label) => !versions.some(({ version }) => version === label));
}
