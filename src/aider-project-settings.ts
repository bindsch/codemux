/**
 * `--experiment-project-settings` for aider.
 *
 * Aider's project settings are the `.aider.conf.yml` of the working
 * directory. Its keys are aider's command-line options, so the file can
 * also name the model, the API base and the key, and the project's `.env`
 * can set any provider variable. Letting aider load them would send the
 * operator's key to an endpoint the repository names.
 *
 * So aider never reads the project's files in this mode: the run starts
 * through the isolated entry point (aider-launcher.ts). Codemux reads the
 * configuration file itself and passes on only the keys below, as
 * explicit flags:
 *
 * - `read`: the files aider adds to the chat read-only (its conventions
 *   files). Each must be a regular file inside the working directory.
 * - `lint-cmd`, `test-cmd`, `auto-lint`, `auto-test`: the commands aider
 *   runs after an edit. They run inside the sandbox, which this mode
 *   requires, with aider's environment. A command could send the provider
 *   key away as a named API base could, so `lint-cmd` and `test-cmd` are
 *   accepted only on a launch whose commands do not receive the key: a
 *   provider-override run whose key the provider meter holds
 *   (src/project-command-keys.ts). Every other launch refuses them.
 * - `chat-language`.
 *
 * Every other key is left out and named on stderr. The project's `.env`,
 * `.aider.model.settings.yml` and `.aider.model.metadata.json` are not
 * loaded. A `.aider.conf.yml` in a git root above the working directory
 * is refused: aider would merge it, and codemux reads one file.
 */
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { load } from "js-yaml";
import { aiderGitRoot } from "./aider-git-root.js";
import { readUtf8FileBounded } from "./file-io.js";
import type { ProjectSettingsRequest } from "./claude-project-settings.js";
import { UsageRefusalError } from "./validation.js";

export const AIDER_PROJECT_CONFIG = ".aider.conf.yml";
/** The keys codemux passes on, in the order their flags are emitted. */
export const AIDER_PROJECT_KEYS = ["read", "lint-cmd", "test-cmd", "auto-lint", "auto-test", "chat-language"] as const;
/** Project files this mode never loads; each is named on stderr when present. */
const UNLOADED_FILES = [".env", ".aider.model.settings.yml", ".aider.model.metadata.json"] as const;
const MAX_CONFIG_BYTES = 64 * 1024;

export interface AiderProjectSettings {
  /** The flags appended to the aider command. */
  flags: string[];
  applied: string[];
  /** Keys in the file that are not passed on, and project files that are not loaded. */
  ignored: string[];
}

function refuse(reason: string): never {
  throw new UsageRefusalError(`--experiment-project-settings ${reason}`);
}

export function validateAiderProjectSettings(request: ProjectSettingsRequest): void {
  if (!request.hermetic) refuse("requires --hermetic");
  if (!request.sandbox) refuse("requires the scode sandbox");
  if (request.tools === "none") refuse("cannot be combined with --tools none");
  if (request.experimentMcp) refuse("cannot be combined with --experiment-mcp");
  // Aider merges the git root's file with the working directory's.
  for (let directory = request.cwd; ; directory = dirname(directory)) {
    // Only a `.git` entry aider's own search stops at ends the walk (aider-git-root.ts).
    const root = aiderGitRoot(directory) === "root";
    if (directory !== request.cwd && lstatSync(join(directory, AIDER_PROJECT_CONFIG), { throwIfNoEntry: false }) !== undefined) {
      refuse(`refuses a working directory below ${join(directory, AIDER_PROJECT_CONFIG)}: aider merges that file from the git root; use --cwd at the repository root`);
    }
    if (root || dirname(directory) === directory) break;
  }
  readAiderProjectSettings(request.cwd);
}

function strings(key: string, value: unknown, many: boolean): string[] {
  const list = many && Array.isArray(value) ? value : [value];
  if (list.length === 0 || list.some((item) => typeof item !== "string" || item === "" || item.includes("\0"))) {
    refuse(`cannot apply ${AIDER_PROJECT_CONFIG}: ${key} must be ${many ? "a string or a list of strings" : "a string"}`);
  }
  return list as string[];
}

/** One `read` entry as an absolute path of a regular file inside the working directory. */
function readPath(cwd: string, entry: string): string {
  const root = realpathSync(cwd);
  let real: string;
  try { real = realpathSync(isAbsolute(entry) ? entry : resolve(cwd, entry)); }
  catch { return refuse(`cannot apply ${AIDER_PROJECT_CONFIG}: read names a file that does not exist: ${entry}`); }
  if (!real.startsWith(root + sep) || !lstatSync(real).isFile()) {
    refuse(`cannot apply ${AIDER_PROJECT_CONFIG}: read must name a regular file inside the working directory: ${entry}`);
  }
  return real;
}

/** Reads the working directory's configuration and returns the flags of
 * the accepted keys. A missing file yields no flags. */
export function readAiderProjectSettings(cwd: string): AiderProjectSettings {
  const settings: AiderProjectSettings = { flags: [], applied: [], ignored: [] };
  for (const name of UNLOADED_FILES) {
    if (lstatSync(join(cwd, name), { throwIfNoEntry: false }) !== undefined) settings.ignored.push(name);
  }
  const path = join(cwd, AIDER_PROJECT_CONFIG);
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return settings;
  let parsed: unknown;
  try { parsed = load(readUtf8FileBounded(path, { maxBytes: MAX_CONFIG_BYTES, label: "aider project configuration", noFollow: true })); }
  catch (error) { return refuse(`cannot read ${path}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`); }
  if (parsed === null || parsed === undefined) return settings;
  if (typeof parsed !== "object" || Array.isArray(parsed)) refuse(`cannot apply ${path}: the file is not a mapping of options`);
  const config = parsed as Record<string, unknown>;
  for (const key of Object.keys(config)) {
    if (!(AIDER_PROJECT_KEYS as readonly string[]).includes(key)) settings.ignored.push(key);
  }
  for (const key of AIDER_PROJECT_KEYS) {
    const value = config[key];
    if (value === undefined || value === null) continue;
    if (key === "auto-lint" || key === "auto-test") {
      if (typeof value !== "boolean") refuse(`cannot apply ${AIDER_PROJECT_CONFIG}: ${key} must be true or false`);
      settings.flags.push(value ? `--${key}` : `--no-${key}`);
    } else if (key === "read") {
      for (const entry of strings(key, value, true)) settings.flags.push("--read", readPath(cwd, entry));
    } else {
      for (const entry of strings(key, value, key === "lint-cmd")) settings.flags.push(`--${key}`, entry);
    }
    settings.applied.push(key);
  }
  return settings;
}

/** The stderr line that says what the mode applied and what it left out. */
export function aiderProjectSettingsNote(settings: AiderProjectSettings): string {
  const applied = settings.applied.length === 0 ? "nothing" : settings.applied.join(", ");
  const ignored = settings.ignored.length === 0 ? "" : `; not applied (outside the allowlist): ${settings.ignored.join(", ")}`;
  return `codemux: aider project settings from ${AIDER_PROJECT_CONFIG}: applied ${applied}${ignored}`;
}
