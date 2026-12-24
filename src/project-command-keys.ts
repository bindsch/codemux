/**
 * `--experiment-project-settings`: project settings that run commands the
 * repository chooses, and the provider key.
 *
 * The flag loads the repository's own settings. On every harness some of
 * them run commands (hooks, MCP servers, plugins, lint and test commands),
 * and a command that finds the provider key in its environment or in the
 * harness's files can post it anywhere. A project file that names the
 * endpoint reaches the same result. So the rule is one rule, for every
 * harness that accepts the flag (review 18, made uniform in review 20):
 * a command the repository chooses never receives the provider key.
 *
 * The files and keys that count are listed per harness in
 * src/project-command-sources.ts. They are accepted only on a launch
 * whose key codemux's provider meter holds
 * (src/provider-meter/launch.ts): a provider-override `run` or `check`
 * that can reach 127.0.0.1. There the harness, and so every command it
 * starts, gets a stand-in key that is worth nothing outside this run's
 * meter, and the meter puts the operator's key into each request it
 * forwards to the override endpoint. The other provider credentials the
 * harness would inherit are left out of that launch's environment
 * (BaseAdapter.buildExecutionEnv).
 *
 * The rule covers a launch that carries a provider key codemux placed or
 * passed through (launchCarriesProviderKey). A harness on its own login
 * with no key variable set is outside it: its project commands load as
 * on any run of that harness.
 *
 * Every other launch that carries a key refuses the settings by name: a
 * session (it has no meter), a run with a key variable but no override,
 * and a run whose sandbox has no network. The commands can still send model requests through the
 * meter while the run lasts; the meter counts them, keeps the run's
 * spend limit over them, and forwards nothing but model requests
 * (src/provider-meter/admission.ts).
 *
 * The check is made in two places: the launch gate, which opens the
 * meter (openLaunchMeter), and the request validation every adapter
 * runs (validateRunRequestFor), which a session turn and a library
 * caller reach without the launch gate.
 *
 * Qwen's keys were read in the settings schema of the installed qwen
 * 0.24.0 (chunks/chunk-UBQVV7MX.js) on 2026-12-12: `hooks` and
 * `mcpServers` hold commands; `tools.discoveryCommand`,
 * `tools.callCommand`, `tools.shell`, `mcp.serverCommand` and
 * `ui.statusLine` name one inside a table whose other keys run nothing.
 */
import { lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { load } from "js-yaml";
import { ALLOWED_CREDENTIAL_ENV } from "./environment.js";
import { readUtf8FileBounded } from "./file-io.js";
import { gitRoot } from "./kimi-project-safety.js";
import { PROJECT_COMMAND_SOURCES, PROJECT_REDIRECT_FILES, PROJECT_ROOT_WALK_AGENTS, type ProjectCommandSource } from "./project-command-sources.js";
import { meterHoldsKey } from "./provider-meter/route.js";
import type { AgentId, RunRequest } from "./types.js";
import { UsageRefusalError, validateWorkingDirectory } from "./validation.js";

const keysOf = (agent: string): readonly string[] =>
  PROJECT_COMMAND_SOURCES[agent]!.flatMap((source) => ("keys" in source && source.keys !== undefined ? source.keys : []));
/** Qwen settings that run a command: a top-level key, or one key of a top-level table. */
export const QWEN_PROJECT_COMMAND_KEYS = keysOf("qwen");
/** Aider configuration keys whose value aider runs as a shell command. */
export const AIDER_PROJECT_COMMAND_KEYS = keysOf("aider");

const MAX_BYTES = 1024 * 1024;

export interface ProjectCommandKeys {
  agent: AgentId;
  /** The first project file or directory that sets them. */
  path: string;
  /** Its keys, or its entries when it is a directory. */
  keys: string[];
  /** Every other file or directory that sets some. */
  others?: string[];
}

type ProjectRequest = Pick<RunRequest, "agent" | "cwd" | "experimentProjectSettings">;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A value that sets nothing: absent, null, false, an empty string, list or table. */
function isEmpty(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  return isRecord(value) && Object.keys(value).length === 0;
}

function present(settings: Record<string, unknown>, keys: readonly string[]): string[] {
  return keys.filter((key) => {
    const [table, name] = key.split(".") as [string, string | undefined];
    const value = settings[table];
    return name === undefined ? !isEmpty(value) : isRecord(value) && !isEmpty(value[name]);
  });
}

/** What one source sets in the working directory: key or entry names, empty when nothing. */
function sourceKeys(cwd: string, source: ProjectCommandSource): string[] {
  if ("directory" in source) {
    const path = join(cwd, source.directory);
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return [];
    // A link, a file in the directory's place, or a directory that cannot be listed counts.
    try { return readdirSync(path).filter((name) => !source.except?.includes(name)).sort(); }
    catch { return ["(cannot be listed)"]; }
  }
  const path = join(cwd, source.file);
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return [];
  let text: string;
  // Links are followed where the harness's own validator follows them.
  try { text = readUtf8FileBounded(path, { maxBytes: MAX_BYTES, label: "project settings", noFollow: source.follow !== true }); }
  catch { return source.keys === undefined ? ["(cannot be read)"] : []; }
  let parsed: unknown;
  try {
    if (source.format === undefined) throw new Error("no parser");
    parsed = source.format === "json" ? JSON.parse(text) : load(text);
  } catch {
    // A file with a known key list that does not parse is its own
    // validator's to refuse (Qwen, Aider). Any other file counts unless it is blank.
    return source.keys !== undefined || text.trim() === "" ? [] : ["(contents codemux does not read)"];
  }
  if (!isRecord(parsed)) return source.keys !== undefined || isEmpty(parsed) ? [] : ["(not a table)"];
  if (source.keys !== undefined) return present(parsed, source.keys);
  return Object.keys(parsed).filter((key) => !source.safe?.includes(key) && !isEmpty(parsed[key])).sort();
}

function projectCwd(request: ProjectRequest): string | null {
  // A directory the request cannot name is refused by the launch's own validation.
  try { return validateWorkingDirectory(request.cwd) ?? process.cwd(); } catch { return null; }
}

/** The directories whose project files the harness loads: the working
 * directory, and for a harness that reads its project from the root down
 * (PROJECT_ROOT_WALK_AGENTS) every directory up to the nearest one the
 * harness takes for the root: one with a `.git` entry, for Kimi one whose
 * `.git` is a directory or a `gitdir:` pointer. Without one the working
 * directory is the root. */
function projectDirectories(agent: AgentId, cwd: string): string[] {
  if (!PROJECT_ROOT_WALK_AGENTS.has(agent)) return [cwd];
  const walked: string[] = [];
  for (let directory = cwd; ; directory = dirname(directory)) {
    walked.push(directory);
    // Kimi's root is narrower than "any `.git` entry" (kimi-project-safety.ts gitRoot).
    if (agent === "kimi" ? gitRoot(directory) : lstatSync(join(directory, ".git"), { throwIfNoEntry: false }) !== undefined) return walked;
    if (dirname(directory) === directory) return [cwd];
  }
}

/** The command-running settings of the working directory under
 * `--experiment-project-settings`, or null when the request is not in
 * that mode, the harness has no such mode, or the project sets none. */
export function projectCommandKeys(request: ProjectRequest): ProjectCommandKeys | null {
  const sources = PROJECT_COMMAND_SOURCES[request.agent];
  if (request.experimentProjectSettings !== true || sources === undefined) return null;
  const cwd = projectCwd(request);
  if (cwd === null) return null;
  const found = projectDirectories(request.agent, cwd).flatMap((directory) =>
    sources.map((source) => ({ path: join(directory, "directory" in source ? source.directory : source.file), keys: sourceKeys(directory, source) })))
    .filter((entry) => entry.keys.length > 0);
  if (found.length === 0) return null;
  return { agent: request.agent, path: found[0]!.path, keys: found[0]!.keys, ...(found.length > 1 ? { others: found.slice(1).map((entry) => entry.path) } : {}) };
}

/** The refusal of project commands on a launch whose key the meter does not hold. */
export function projectCommandsRefusal(found: ProjectCommandKeys): UsageRefusalError {
  return new UsageRefusalError(
    `--experiment-project-settings refuses ${found.path}: its keys ${found.keys.join(", ")} run commands the repository chooses, ` +
    `and on this launch those commands would receive the provider key. ${found.agent} accepts them only on a provider-override run or check ` +
    "whose sandbox can reach 127.0.0.1: there codemux's provider meter holds the key and the harness gets a stand-in. " +
    "A session, a run with a key variable and no override, and a run with --sandbox-no-net, --sandbox-provider-net or --sandbox-trust untrusted have no such meter; " +
    "remove the keys, run with a provider override, or run on the harness's own login with no key variable set" +
    (found.others === undefined ? "" : `. The same holds for ${found.others.join(", ")}`)
  );
}

/** Refuses the request when its project sets command-running keys. For a
 * launch with no provider meter: a session turn, above all. */
export function assertNoProjectCommandKeys(request: ProjectRequest): void {
  const found = projectCommandKeys(request);
  if (found !== null) throw projectCommandsRefusal(found);
}

/** Harnesses with no login of their own: every launch carries an API key. */
const KEY_ONLY_AGENTS: ReadonlySet<AgentId> = new Set<AgentId>(["aider", "zai"]);

/** Whether the launch puts a provider credential where a project command
 * can read it: the key of a provider override (the child's environment,
 * or a settings file of its private home), or a key or token variable
 * codemux passes through from the operator's environment
 * (ALLOWED_CREDENTIAL_ENV). The rule of this file applies to those
 * launches only. A harness on its own login (Claude, Qwen, Codex, Gemini,
 * Antigravity, Copilot, ...) with no such variable set carries no key
 * codemux placed: its project commands load as the harness loads them,
 * on runs and sessions, with whatever its own login files give them. */
export function launchCarriesProviderKey(agent: AgentId, environment: Readonly<Record<string, string | undefined>>, override: () => { apiKey?: string } | null,
  passthroughEnv: readonly string[] = []): boolean {
  if (KEY_ONLY_AGENTS.has(agent) || passedCredentialNames(passthroughEnv, environment).length > 0) return true;
  // A malformed override is the adapter's refusal to make, with its own text.
  try { if (override()?.apiKey !== undefined) return true; } catch { return false; }
  return ALLOWED_CREDENTIAL_ENV[agent].some((name) => /(?:KEY|TOKEN)$/.test(name) && (environment[name] ?? "").trim() !== "");
}

/** The `--pass-env` names whose shape says the value is no credential: a
 * terminal or locale setting, or a directory, model or provider name. The
 * list is of the harmless names, not of the credential ones: a list of
 * credential spellings (a name ending in KEY or TOKEN, review 25) missed
 * AWS_BEARER_TOKEN_BEDROCK, GOOGLE_APPLICATION_CREDENTIALS and every
 * `*_SECRET` (review 26), and any such list misses the next spelling. */
const HARMLESS_PASSED_NAME =
  /^(?:EDITOR|VISUAL|PAGER|TERM|COLORTERM|LANG|LANGUAGE|LC_[A-Z]+|TZ|NO_COLOR|FORCE_COLOR|CI|SHELL|TMPDIR|[A-Z0-9_]+_(?:HOME|DIR|ROOT|MODEL|PROVIDER))$/;

/** The `--pass-env` names that may carry a credential into the child:
 * every set variable except one with a harmless name. Codemux places none
 * of them, so no meter holds them; ALLOWED_CREDENTIAL_ENV lists none for
 * Goose, OpenCode, Pi and Cline, whose keys arrive this way. */
export function passedCredentialNames(passthroughEnv: readonly string[] | undefined, environment: Readonly<Record<string, string | undefined>>): string[] {
  return (passthroughEnv ?? []).filter((name) => !HARMLESS_PASSED_NAME.test(name) && (environment[name] ?? "").trim() !== "");
}

/** Refuses project commands on a launch that passes a credential with
 * `--pass-env`: the meter holds the provider key codemux placed, never a
 * variable the caller passed, so the commands would read it. */
export function assertNoPassedCredentialsWithProjectCommands(request: ProjectRequest & Pick<RunRequest, "passthroughEnv">,
  environment: Readonly<Record<string, string | undefined>>): void {
  const passed = passedCredentialNames(request.passthroughEnv, environment);
  if (passed.length === 0) return;
  const found = projectCommandKeys(request);
  if (found === null) return;
  throw new UsageRefusalError(
    `--experiment-project-settings refuses ${found.path}: its keys ${found.keys.join(", ")} run commands the repository chooses, ` +
    `and --pass-env ${passed.join(", ")} would hand them that credential, which no provider meter holds; drop the --pass-env name or remove the keys`);
}

/** Refuses project commands unless the meter of the run over `routeKey`
 * holds the harness's provider key. Every adapter's request validation
 * runs this (validateRunRequestFor) for a launch that carries a key. */
export function assertProjectCommandsHeld(request: ProjectRequest, routeKey: object | undefined): void {
  if (routeKey !== undefined && meterHoldsKey(routeKey, request.agent)) return;
  assertNoProjectCommandKeys(request);
}

/** Refuses a working directory whose files could point the launch's
 * credential at another endpoint (PROJECT_REDIRECT_FILES). */
export function assertNoProjectRedirectFiles(request: ProjectRequest): void {
  const names = PROJECT_REDIRECT_FILES[request.agent];
  if (request.experimentProjectSettings !== true || names === undefined) return;
  const cwd = projectCwd(request);
  if (cwd === null) return;
  for (const name of names) {
    if (lstatSync(join(cwd, name), { throwIfNoEntry: false }) === undefined) continue;
    throw new UsageRefusalError(
      `--experiment-project-settings refuses ${join(cwd, name)}: ${request.agent} loads it into its environment, where it can name the endpoint or proxy ` +
      "the operator's key is sent to; remove the file or run without the flag"
    );
  }
}

/** The credential variables left out of a launch whose key the meter
 * holds: every provider credential the harness would inherit from the
 * operator's environment, except the names the adapter sets itself. */
export function heldKeyEnvOmissions(routeKey: object, agent: AgentId, own: readonly string[]): readonly string[] {
  return meterHoldsKey(routeKey, agent) ? ALLOWED_CREDENTIAL_ENV[agent].filter((name) => !own.includes(name)) : [];
}
