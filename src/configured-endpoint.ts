import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readUtf8FileBounded } from "./file-io.js";
import type { AgentId } from "./types.js";

/** Variables that send the harness to another endpoint than its vendor's.
 * The shipped default models are the vendor's, so they do not apply there. */
const ENDPOINT_VARIABLES: Readonly<Partial<Record<AgentId, RegExp>>> = {
  claude: /^(?:ANTHROPIC_BASE_URL|CLAUDE_CODE_USE_.+)$/,
  codex: /^OPENAI_BASE_URL$/,
  kimi: /^KIMI_MODEL_BASE_URL$/,
};

/** The provider entry that Kimi's own sign-in writes. */
const KIMI_SIGNED_IN_PROVIDER = "managed:kimi-code";
const MAX_CONFIG_BYTES = 4 * 1024 * 1024;

type Table = Record<string, unknown>;
const table = (value: unknown): Table | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Table : null;

/** The first set variable of `environment` that moves the endpoint. */
function endpointVariable(agent: AgentId, environment: Table): string | null {
  const pattern = ENDPOINT_VARIABLES[agent];
  if (pattern === undefined) return null;
  return Object.keys(environment).find((name) => pattern.test(name) && String(environment[name] ?? "").trim() !== "") ?? null;
}

/** The setting of Codex's config.toml that selects another provider. A
 * selected profile's keys win over the top level, as in Codex. */
function codexSetting(config: Table): string | null {
  const profile = typeof config.profile === "string" ? table(table(config.profiles)?.[config.profile]) : null;
  const provider = profile?.model_provider ?? config.model_provider;
  if (provider !== undefined && provider !== "openai") return "model_provider";
  return (profile?.openai_base_url ?? config.openai_base_url) === undefined ? null : "openai_base_url";
}

/** Whether Kimi's default model is served by a provider other than the one
 * of its own sign-in. */
function kimiSetting(config: Table): string | null {
  if (typeof config.default_model !== "string") return null;
  const provider = table(table(config.models)?.[config.default_model])?.provider ?? config.default_provider;
  return provider === undefined || provider === KIMI_SIGNED_IN_PROVIDER ? null : "default_model";
}

function claudeSetting(settings: Table): string | null {
  const name = endpointVariable("claude", table(settings.env) ?? {});
  return name === null ? null : `env.${name}`;
}

interface ConfigFile {
  /** The variable that names the harness's directory, and its place below HOME. */
  variable: string;
  directory: string;
  file: string;
  parse: (text: string) => unknown;
  setting: (config: Table) => string | null;
  /** The harness's directory below a --harness-home directory. */
  inHarnessHome: string;
  /** A --harness-home without the file gets a copy of the operator's login
   * configuration at launch (src/session/kimi-caller-config.ts). */
  seeded?: boolean;
}

/** How a launch is isolated, as far as it decides which configuration the
 * harness reads. */
export interface ConfigIsolation {
  hermetic: boolean;
  session: boolean;
  projectSettings?: boolean | undefined;
}

/**
 * Whether the launch gives the harness a private configuration directory
 * without the operator's file. Codex: every hermetic launch. Claude: a
 * hermetic session and a project-settings run; a plain hermetic run keeps
 * the operator's directory (`--safe-mode`). Kimi's private homes carry the
 * operator's providers and models (src/kimi-hermetic.ts), so its file counts.
 */
export function usesPrivateConfig(agent: AgentId, { hermetic, session, projectSettings }: ConfigIsolation): boolean {
  if (agent === "codex") return hermetic;
  return agent === "claude" && ((hermetic && session) || projectSettings === true);
}

const CONFIG_FILES: Readonly<Partial<Record<AgentId, ConfigFile>>> = {
  claude: { variable: "CLAUDE_CONFIG_DIR", directory: ".claude", file: "settings.json", parse: JSON.parse, setting: claudeSetting, inHarnessHome: "" },
  codex: { variable: "CODEX_HOME", directory: ".codex", file: "config.toml", parse: Bun.TOML.parse, setting: codexSetting, inHarnessHome: ".codex" },
  kimi: { variable: "KIMI_CODE_HOME", directory: ".kimi-code", file: "config.toml", parse: Bun.TOML.parse, setting: kimiSetting, inHarnessHome: ".kimi-code", seeded: true },
};

/**
 * What sends this harness to another endpoint than its vendor's, for a
 * stderr note: a variable the child gets, or a setting of the harness's own
 * configuration file. Null when nothing does. A file that cannot be read
 * counts too, because codemux then cannot tell. No value is ever returned.
 * With `privateConfig` the harness does not read the operator's file. With
 * `projectDirectory` Claude loads that project's settings (a project-settings run).
 */
export function configuredEndpoint(
  agent: AgentId,
  child: NodeJS.ProcessEnv,
  { harnessHome, privateConfig = false, projectDirectory }:
    { harnessHome?: string | undefined; privateConfig?: boolean | undefined; projectDirectory?: string | undefined } = {}
): string | null {
  const variable = endpointVariable(agent, child);
  if (variable !== null) return variable;
  const source = CONFIG_FILES[agent];
  if (source === undefined) return null;
  if (agent === "claude" && projectDirectory !== undefined) {
    for (const file of ["settings.json", "settings.local.json"]) {
      const found = configuredIn(agent, { ...source, file }, join(projectDirectory, source.directory, file));
      if (found !== null) return `${found} of the project`;
    }
  }
  return privateConfig ? null : configuredIn(agent, source, ...configPaths(source, child, harnessHome));
}

/** Where the harness finds the operator's file; the first that exists counts. */
function configPaths(source: ConfigFile, child: NodeJS.ProcessEnv, harnessHome: string | undefined): string[] {
  const configured = child[source.variable];
  const operator = configured && isAbsolute(configured) ? configured
    : child.HOME && isAbsolute(child.HOME) ? join(child.HOME, source.directory) : null;
  const caller = harnessHome === undefined ? null : join(harnessHome, source.inHarnessHome);
  const directories = caller === null ? [operator] : source.seeded ? [caller, operator] : [caller];
  return directories.flatMap((directory) => directory === null ? [] : [join(directory, source.file)]);
}

/** What in the operator's Claude settings authenticates a launch or moves it
 * to another endpoint: a variable of its `env` that `names` matches, or a
 * key helper. Reported like configuredEndpoint. */
export function configuredClaudeAuth(child: NodeJS.ProcessEnv, names: RegExp, harnessHome?: string): string | null {
  const setting = (settings: Table): string | null => {
    if (typeof settings.apiKeyHelper === "string") return "apiKeyHelper";
    const name = Object.entries(table(settings.env) ?? {}).find(([key, value]) =>
      names.test(key) && !/^(?:|0|false|no|off)$/i.test(String(value ?? "").trim()))?.[0];
    return name === undefined ? null : `env.${name}`;
  };
  const source = CONFIG_FILES.claude!;
  return configuredIn("claude", { ...source, setting }, ...configPaths(source, child, harnessHome));
}

/** The endpoint setting in the first of `paths` that exists. */
function configuredIn(agent: AgentId, source: ConfigFile, ...paths: string[]): string | null {
  try {
    const path = paths.find((candidate) => lstatSync(candidate, { throwIfNoEntry: false }) !== undefined);
    if (path === undefined) return null;
    const config = table(source.parse(readUtf8FileBounded(path, { maxBytes: MAX_CONFIG_BYTES, label: `${agent} configuration` })));
    if (config === null) return `the unreadable ${source.file} of ${agent}`;
    const setting = source.setting(config);
    return setting === null ? null : `${setting} in ${agent}'s ${source.file}`;
  } catch {
    return `the unreadable ${source.file} of ${agent}`;
  }
}
