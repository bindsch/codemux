import { isAbsolute, join } from "path";
import { USAGE_CLIENTS, isRemovedAgent, removedAgentMessage } from "./removed-agents.js";
import { homedir } from "os";
import yaml from "js-yaml";
import { AGENT_IDS } from "./types.js";
import type {
  AgentId,
  CodemuxConfig,
  ModelMapping,
  QuotaPolicy,
  QuotaTimeoutMap,
} from "./types.js";
import { readUtf8FileBounded, statEntryPresent } from "./file-io.js";
import { MAX_USAGE_TIMEOUT_SECONDS } from "./usage.js";
import { UsageRefusalError, validateModelName } from "./validation.js";

// The quota gate's defaults: an absent key means the gate is on with these
// (installing usagemux turns it on; without it the gate warns and proceeds).
// The timeout is 60 s because the slowest measured client (claude) answered
// in 31 s; at the old 15 s the gate warned and proceeded on every claude
// launch, protecting nothing (audit round 2, B2).
export const DEFAULT_QUOTA_POLICY: QuotaPolicy = {
  minRemainingPercent: 10,
  weeklyWarnUsedPercent: 50,
  timeoutSeconds: 60,
};

const DEFAULT_CONFIG: CodemuxConfig = {
  defaultAgent: "claude",
  models: {
    sonnet: {
      claude: "sonnet",
      zai: "sonnet",
      droid: "claude-sonnet-5",
      copilot: "claude-sonnet-5",
      cursor: "claude-sonnet-5-high",
    },
    opus: {
      claude: "opus",
      zai: "opus",
      droid: "claude-opus-5",
      copilot: "claude-opus-4.8",
      cursor: "claude-opus-5-high",
    },
    haiku: {
      claude: "haiku",
      zai: "haiku",
      droid: "claude-haiku-4-5-20251001",
      copilot: "claude-haiku-4.5",
    },
    "gpt5": {
      droid: "gpt-5.6-sol",
      codex: "gpt-5.6",
      copilot: "gpt-5.6-sol",
      cursor: "gpt-5.6-sol-medium",
    },
    "gpt5-codex": {
      droid: "gpt-5.3-codex",
      codex: "gpt-5.3-codex",
      copilot: "gpt-5.3-codex",
      cursor: "gpt-5.3-codex",
    },
    "gpt53": {
      droid: "gpt-5.3-codex",
      codex: "gpt-5.3-codex",
      copilot: "gpt-5.3-codex",
      cursor: "gpt-5.3-codex",
    },
    "gemini-pro": {
      droid: "gemini-3.1-pro-preview",
      copilot: "gemini-3.1-pro-preview",
      cursor: "gemini-3.1-pro",
    },
    "gemini-flash": {
      // One flash model per alias, 3.6 everywhere (droid's installed
      // catalog serves gemini-3.6-flash; it pinned 3.5 through 0.11
      // while the rest of the table had moved on).
      droid: "gemini-3.6-flash",
      copilot: "gemini-3.6-flash",
      cursor: "gemini-3.6-flash-high",
    },
  },
  quota: DEFAULT_QUOTA_POLICY,
};

const MAX_CONFIG_BYTES = 1024 * 1024;
/** The largest `runSlots` value (src/run-slots.ts). */
export const MAX_RUN_SLOTS = 256;
const ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Per removed agent, the configuration entries that still name it. */
type IgnoredKeys = Map<string, string[]>;

/** Whether an entry names a removed agent (removed-agents.ts). Such an entry
 * is left out and noted: it must not keep the other agents from running. */
function ignoreRemoved(ignored: IgnoredKeys, id: string, entry: string): boolean {
  if (!isRemovedAgent(id)) return false;
  ignored.set(id, [...(ignored.get(id) ?? []), entry]);
  return true;
}

const warned = new Set<string>();

/** One stderr warning per removed agent; the configuration can be loaded
 * more than once in a process, and the warning is printed once. */
function warnIgnored(configPath: string, ignored: IgnoredKeys): void {
  for (const [id, entries] of ignored) {
    const text = `Warning: ${configPath}: ignored ${entries.join(", ")}: ${removedAgentMessage(id)}`;
    if (!warned.has(text)) console.error(text);
    warned.add(text);
  }
}

/** Parses the `quota` key: `false` disables the gate globally; a mapping
 * overrides the defaults per field; anything else is a configuration
 * error. The two percentages are finite numbers from 0 to 100; the timeout
 * is an integer number of seconds from 1 to 300, either one number or a
 * per-agent map ({default: 60, claude: 90}) — the gate passes it to the
 * process runner as milliseconds, and 0 or a fraction would make that
 * runner's own validation fire inside the gate's fail-open catch. */
function parseQuotaConfig(value: unknown, ignored: IgnoredKeys): QuotaPolicy | false {
  if (value === undefined) return { ...DEFAULT_QUOTA_POLICY };
  if (value === false) return false;
  if (!isRecord(value)) {
    throw new ConfigError(
      "'quota' must be false or a mapping of quota gate settings"
    );
  }
  const unknownKeys = Object.keys(value).filter(
    (key) =>
      key !== "minRemainingPercent" &&
      key !== "weeklyWarnUsedPercent" &&
      key !== "timeoutSeconds" &&
      key !== "spendsFrom"
  );
  if (unknownKeys.length > 0) {
    throw new ConfigError(
      `unknown quota setting${unknownKeys.length === 1 ? "" : "s"}: ${unknownKeys.join(", ")}`
    );
  }
  const policy: QuotaPolicy = { ...DEFAULT_QUOTA_POLICY };
  for (const key of ["minRemainingPercent", "weeklyWarnUsedPercent"] as const) {
    const setting = value[key];
    if (setting === undefined) continue;
    if (
      typeof setting !== "number" ||
      !Number.isFinite(setting) ||
      setting < 0 ||
      setting > 100
    ) {
      throw new ConfigError(`quota ${key} must be a number from 0 to 100`);
    }
    policy[key] = setting;
  }
  const timeoutSeconds = parseQuotaTimeoutSeconds(value.timeoutSeconds, ignored);
  if (timeoutSeconds !== undefined) policy.timeoutSeconds = timeoutSeconds;
  const spendsFrom = parseQuotaSpendsFrom(value.spendsFrom, ignored);
  if (spendsFrom !== undefined) policy.spendsFrom = spendsFrom;
  return policy;
}

/** One timeout number, or a per-agent map whose `default` key covers the
 * agents the map does not name. An empty map and a map without a default
 * (when some agent is unnamed) are refused: both would silently fall back
 * mid-gate. */
function parseQuotaTimeoutSeconds(value: unknown, ignored: IgnoredKeys): QuotaPolicy["timeoutSeconds"] | undefined {
  if (value === undefined) return undefined;
  const bounds = `an integer from 1 to ${MAX_USAGE_TIMEOUT_SECONDS}`;
  const checkEntry = (key: string, seconds: unknown): number => {
    if (
      typeof seconds !== "number" ||
      !Number.isInteger(seconds) ||
      seconds < 1 ||
      seconds > MAX_USAGE_TIMEOUT_SECONDS
    ) {
      throw new ConfigError(
        `quota timeoutSeconds${key === "default" ? "" : ` for ${key}`} must be ${bounds}`
      );
    }
    return seconds;
  };
  if (typeof value === "number") return checkEntry("default", value);
  if (!isRecord(value)) {
    throw new ConfigError(
      `quota timeoutSeconds must be ${bounds} or a per-agent mapping of those integers`
    );
  }
  const entries = Object.entries(value);
  if (entries.length === 0 || value.default === undefined) {
    throw new ConfigError(
      "quota timeoutSeconds mapping must name a default (and at least one agent when it maps per agent); set one number instead for a single value"
    );
  }
  const map: QuotaTimeoutMap = {};
  for (const [key, seconds] of entries) {
    if (ignoreRemoved(ignored, key, `quota.timeoutSeconds.${key}`)) continue;
    if (key !== "default" && !(AGENT_IDS as readonly string[]).includes(key)) {
      throw new ConfigError(`unknown quota timeoutSeconds agent '${key}'`);
    }
    map[key] = checkEntry(key, seconds);
  }
  return map;
}

/** `quota.spendsFrom`: agent id to usagemux client (opencode: claude), so
 * the gate measures the account the run spends from when the harness's
 * own client cannot. */
function parseQuotaSpendsFrom(
  value: unknown,
  ignored: IgnoredKeys
): Partial<Record<AgentId, string>> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new ConfigError(
      "quota spendsFrom must be a mapping of agent ids to usagemux client names"
    );
  }
  const mapped: Partial<Record<AgentId, string>> = {};
  for (const [agentId, client] of Object.entries(value)) {
    if (ignoreRemoved(ignored, agentId, `quota.spendsFrom.${agentId}`)) continue;
    if (!(AGENT_IDS as readonly string[]).includes(agentId)) {
      throw new ConfigError(`unknown quota spendsFrom agent '${agentId}'`);
    }
    // An unknown name would reach usagemux, come back unreadable, and let
    // the gate proceed (review 41).
    if (typeof client !== "string" || !USAGE_CLIENTS.includes(client)) {
      throw new ConfigError(
        `quota spendsFrom for ${agentId} must name a usagemux client (one of ${USAGE_CLIENTS.join(", ")})`
      );
    }
    mapped[agentId as AgentId] = client;
  }
  return mapped;
}

export class ConfigError extends Error {}

export function getConfigPath(
  environment: NodeJS.ProcessEnv = process.env,
  fallbackHome = homedir()
): string {
  const configuredHome = environment.HOME || environment.USERPROFILE;
  const safeFallbackHome = isAbsolute(fallbackHome) ? fallbackHome : homedir();
  const home = configuredHome && isAbsolute(configuredHome)
    ? configuredHome
    : safeFallbackHome;
  const xdgConfigHome = environment.XDG_CONFIG_HOME;
  const configHome = xdgConfigHome && isAbsolute(xdgConfigHome)
    ? xdgConfigHome
    : join(home, ".config");
  return join(configHome, "codemux", "config.yaml");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneModels(models: CodemuxConfig["models"]): CodemuxConfig["models"] {
  const cloned: CodemuxConfig["models"] = Object.create(null) as CodemuxConfig["models"];
  for (const [alias, mapping] of Object.entries(models)) {
    cloned[alias] = { ...mapping };
  }
  return cloned;
}

function cloneConfig(config: CodemuxConfig): CodemuxConfig {
  return {
    defaultAgent: config.defaultAgent,
    ...(config.sandboxLoginStore === undefined ? {} : { sandboxLoginStore: config.sandboxLoginStore }),
    ...(config.sandboxNoLoginStore === undefined ? {} : { sandboxNoLoginStore: config.sandboxNoLoginStore }),
    ...(config.sandboxAllowRo === undefined ? {} : { sandboxAllowRo: [...config.sandboxAllowRo] }),
    ...(config.claudeSharedLoginConcurrency === undefined ? {} : { claudeSharedLoginConcurrency: config.claudeSharedLoginConcurrency }),
    models: cloneModels(config.models),
    quota: config.quota === false ? false : { ...config.quota },
    ...(config.runSlots === undefined ? {} : { runSlots: config.runSlots }),
  };
}

function mergeModelMappings(
  defaults: CodemuxConfig["models"],
  userModels: unknown,
  ignored: IgnoredKeys
): CodemuxConfig["models"] {
  const merged = cloneModels(defaults);
  if (userModels === undefined) {
    return merged;
  }
  if (!isRecord(userModels)) {
    throw new ConfigError("'models' must be a mapping of aliases to agent model names");
  }

  for (const [alias, mapping] of Object.entries(userModels)) {
    if (!ALIAS_PATTERN.test(alias)) {
      throw new ConfigError(`invalid model alias '${alias}'`);
    }
    if (!isRecord(mapping)) {
      throw new ConfigError(`model alias '${alias}' must contain an agent mapping`);
    }

    const next: ModelMapping = {
      ...(defaults[alias] ?? {}),
    };
    for (const [agentId, modelName] of Object.entries(mapping)) {
      if (ignoreRemoved(ignored, agentId, `models.${alias}.${agentId}`)) continue;
      if (!(AGENT_IDS as readonly string[]).includes(agentId)) {
        throw new ConfigError(`model alias '${alias}' references unknown agent '${agentId}'`);
      }
      let validatedModelName: string;
      try {
        validatedModelName = validateModelName(modelName);
      } catch {
        throw new ConfigError(
          `model alias '${alias}' has an invalid model name for '${agentId}'`
        );
      }
      next[agentId as AgentId] = validatedModelName;
    }
    merged[alias] = next;
  }

  return merged;
}

export function loadConfig(configPathOverride?: string): CodemuxConfig {
  const configPath = configPathOverride ?? getConfigPath();

  // ENOENT and ENOTDIR mean "no configuration"; any other stat failure
  // refuses instead of silently taking the defaults, because the file
  // carries quota and model settings (review round 169).
  const present = statEntryPresent(configPath, (code) => {
    throw new ConfigError(
      `Could not load config from ${configPath}: the path could not be inspected (${code})`
    );
  });
  if (!present) {
    return cloneConfig(DEFAULT_CONFIG);
  }

  try {
    const content = readUtf8FileBounded(configPath, {
      maxBytes: MAX_CONFIG_BYTES,
      label: "configuration",
    });
    const parsed = yaml.load(content);
    if (parsed !== undefined && !isRecord(parsed)) {
      throw new ConfigError("configuration root must be a mapping");
    }
    const userConfig = parsed ?? {};
    const unknownKeys = Object.keys(userConfig).filter(
      (key) => key !== "defaultAgent" && key !== "models" && key !== "quota" && key !== "runSlots" && key !== "sandboxNoLoginStore" && key !== "sandboxLoginStore" && key !== "sandboxAllowRo" && key !== "claudeSharedLoginConcurrency"
    );
    if (unknownKeys.length > 0) {
      throw new ConfigError(
        `unknown configuration key${unknownKeys.length === 1 ? "" : "s"}: ${unknownKeys.join(", ")}`
      );
    }

    const configuredDefaultAgent = userConfig.defaultAgent;
    let defaultAgent = DEFAULT_CONFIG.defaultAgent;
    const ignored: IgnoredKeys = new Map();
    if (configuredDefaultAgent !== undefined) {
      if (
        typeof configuredDefaultAgent === "string" &&
        (AGENT_IDS as readonly string[]).includes(configuredDefaultAgent)
      ) {
        defaultAgent = configuredDefaultAgent as AgentId;
      } else {
        const removed = typeof configuredDefaultAgent === "string" ? removedAgentMessage(configuredDefaultAgent) : null;
        throw new ConfigError(
          removed === null ? `invalid defaultAgent '${String(configuredDefaultAgent)}'` : `defaultAgent: ${removed}`
        );
      }
    }

    const models = mergeModelMappings(DEFAULT_CONFIG.models, userConfig.models, ignored);
    const quota = parseQuotaConfig(userConfig.quota, ignored);
    const runSlots = userConfig.runSlots;
    if (
      runSlots !== undefined &&
      (typeof runSlots !== "number" || !Number.isInteger(runSlots) || runSlots < 1 || runSlots > MAX_RUN_SLOTS)
    ) {
      throw new ConfigError(`runSlots must be an integer from 1 to ${MAX_RUN_SLOTS}`);
    }
    if (userConfig.sandboxLoginStore !== undefined && typeof userConfig.sandboxLoginStore !== "boolean") {
      throw new ConfigError("sandboxLoginStore must be a boolean");
    }
    if (userConfig.sandboxNoLoginStore !== undefined && typeof userConfig.sandboxNoLoginStore !== "boolean") {
      throw new ConfigError("sandboxNoLoginStore must be a boolean");
    }

    const allowRo = userConfig.sandboxAllowRo;
    if (allowRo !== undefined && (!Array.isArray(allowRo) ||
        allowRo.some((path) => typeof path !== "string" || !isAbsolute(path) || path.includes("\0")))) {
      throw new ConfigError("sandboxAllowRo must be a list of absolute paths");
    }

    // The same bounds as the environment variable (src/claude-shared-login.ts).
    const sharedLogin = userConfig.claudeSharedLoginConcurrency;
    if (sharedLogin !== undefined && (typeof sharedLogin !== "number" || !Number.isInteger(sharedLogin) || sharedLogin < 0 || sharedLogin > 1024)) {
      throw new ConfigError("claudeSharedLoginConcurrency must be a whole number from 0 to 1024 (0 means no limit)");
    }

    warnIgnored(configPath, ignored);
    return {
      defaultAgent,
      models,
      quota,
      ...(runSlots === undefined ? {} : { runSlots: runSlots as number }),
      ...(sharedLogin === undefined ? {} : { claudeSharedLoginConcurrency: sharedLogin as number }),
      ...(allowRo === undefined ? {} : { sandboxAllowRo: [...(allowRo as string[])] }),
      ...(userConfig.sandboxLoginStore === undefined ? {} : { sandboxLoginStore: userConfig.sandboxLoginStore as boolean }),
      ...(userConfig.sandboxNoLoginStore === undefined ? {} : { sandboxNoLoginStore: userConfig.sandboxNoLoginStore as boolean }),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Could not load config from ${configPath}: ${message}`);
  }
}

export function resolveModel(
  model: string,
  agentId: AgentId,
  config: CodemuxConfig
): string {
  validateModelName(model);
  const mapping = config.models[model];
  if (mapping) {
    const resolved = mapping[agentId];
    if (!resolved) {
      // A caller mistake about the request (an alias the chosen agent has no
      // mapping for), not a configuration fault: exit 64 like every other
      // pre-launch refusal (review round 21, contracts-2).
      throw new UsageRefusalError(
        `model alias '${model}' is not configured for agent '${agentId}'`
      );
    }
    return validateModelName(resolved);
  }
  return validateModelName(model);
}

export function getDefaultConfig(): CodemuxConfig {
  return cloneConfig(DEFAULT_CONFIG);
}
