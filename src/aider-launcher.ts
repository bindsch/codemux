/**
 * The entry point of a hermetic aider run in a directory that holds
 * aider configuration.
 *
 * Aider 0.86.2 reads four names from the home directory, the git root and
 * the working directory, and no flag stops the search (aider/main.py:
 * default_config_files in main, generate_search_path_list). A private
 * HOME empties the home entries. For the other two roots a hermetic run
 * used to need a clean directory named with --cwd. Hiding the files
 * through scode does not work: configargparse opens every default
 * configuration file it finds and aider ends with PermissionError.
 *
 * Such a run now starts aider's own interpreter on
 * resources/aider-isolated.py, which calls aider's main() with the search
 * functions replaced, so none of the four names is read from the git root
 * or the working directory. The interpreter is the one the installed
 * `aider` console script names in its first line. When that line cannot
 * be read as an interpreter path, the clean-directory rule stays.
 *
 * A run in a directory that is already clean and named with --cwd keeps
 * the plain `aider` command.
 */
import { accessSync, closeSync, constants, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { aiderGitRoot } from "./aider-git-root.js";
import { readAiderProjectSettings, validateAiderProjectSettings } from "./aider-project-settings.js";
import { pathEntersRoot } from "./executable-security.js";
import { assertNoProjectCommandKeys } from "./project-command-keys.js";
import type { RunRequest } from "./types.js";
import { UsageRefusalError, validateWorkingDirectory } from "./validation.js";

export const AIDER_ISOLATED_ENTRY_PATH = fileURLToPath(new URL("../resources/aider-isolated.py", import.meta.url));

/** The names aider loads from the git root and the working directory. */
export const AIDER_PROJECT_CONFIG_NAMES = [".aider.conf.yml", ".aider.model.settings.yml", ".aider.model.metadata.json", ".env"] as const;

/** The first existing configuration file from `start` up to aider's git
 * root, or null. A dangling link counts: aider would resolve it. The walk
 * ends only where aider's own root search ends (aider-git-root.ts): a
 * `.git` entry aider passes, such as an empty file or a directory without
 * `objects`, `refs` and `HEAD`, does not end it. A directory that has the
 * shape of a git directory itself is returned as the path: aider's root is
 * then a path this walk cannot know, so the run must not use plain aider. */
export function aiderProjectConfigPath(start: string): string | null {
  for (let directory = start; ; directory = dirname(directory)) {
    for (const name of AIDER_PROJECT_CONFIG_NAMES) {
      const path = join(directory, name);
      if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) return path;
    }
    const root = aiderGitRoot(directory);
    if (root === "elsewhere") return directory;
    if (root === "root" || dirname(directory) === directory) return null;
  }
}

/** The first executable file of that name in the PATH directories, or null. */
function executableOnPath(name: string, pathEnv: string): string | null {
  for (const directory of pathEnv.split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    const path = join(directory, name);
    try {
      if (!statSync(path).isFile()) continue;
      accessSync(path, constants.X_OK);
      return path;
    } catch { /* not here */ }
  }
  return null;
}

/** The interpreter a console script names: the path after `#!`, or the
 * quoted path of the `'''exec'` line pip and uv write when the path is too
 * long for an interpreter line. Null for anything else. */
export function consoleScriptInterpreter(scriptPath: string): string | null {
  let head: string;
  try {
    const fd = openSync(realpathSync(scriptPath), "r");
    try {
      const buffer = Buffer.alloc(2048);
      head = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8");
    } finally { closeSync(fd); }
  } catch { return null; }
  const lines = head.split("\n");
  const first = lines[0] ?? "";
  if (!first.startsWith("#!")) return null;
  const direct = first.slice(2).trim();
  let interpreter = direct;
  if (direct === "/bin/sh") {
    const quoted = /^'''exec' "([^"]+)" "\$0" "\$@"$/.exec((lines[1] ?? "").trim());
    if (quoted === null) return null;
    interpreter = quoted[1]!;
  }
  if (!isAbsolute(interpreter) || /\s/.test(interpreter) || !/python[0-9.]*$/.test(interpreter)) return null;
  return lstatSync(interpreter, { throwIfNoEntry: false }) === undefined ? null : interpreter;
}

/** The interpreter's own path when it belongs to a virtual environment,
 * else "". The entry point starts itself again through this path when it
 * finds itself outside the environment: a launch that resolves the
 * interpreter's links runs the base interpreter. */
function environmentInterpreter(interpreter: string): string {
  return lstatSync(join(dirname(dirname(interpreter)), "pyvenv.cfg"), { throwIfNoEntry: false }) === undefined ? "" : interpreter;
}

/** The command words that start aider for this hermetic run: `aider`
 * when the directory is named and clean, else the interpreter, the
 * isolated entry point and the environment interpreter argument. Refuses when the entry point is needed and the
 * interpreter cannot be found. */
export function aiderHermeticEntry(cwd: string | undefined, effectiveCwd: string, pathEnv: string | undefined, always = false): string[] {
  const offending = aiderProjectConfigPath(effectiveCwd);
  if (!always && cwd !== undefined && offending === null) return ["aider"];
  const script = executableOnPath("aider", pathEnv ?? "");
  const interpreter = script === null ? null : consoleScriptInterpreter(script);
  // The script names the interpreter, and the interpreter's environment holds
  // the aider package that runs. Neither may come from the working directory,
  // through a link or directly: the entry point exists to load nothing of it.
  for (const path of [script, interpreter]) {
    if (interpreter !== null && path !== null && pathEntersRoot(path, effectiveCwd)) {
      throw new UsageRefusalError(`the aider command on PATH (${path}) is inside the working directory or reached through a link there, ` +
        "so the project would choose the interpreter and the aider package that run; codemux starts only an aider installed outside the working directory");
    }
  }
  if (interpreter !== null) return [interpreter, AIDER_ISOLATED_ENTRY_PATH, environmentInterpreter(interpreter)];
  const cause = `${script === null ? "no aider executable is on PATH" : "the installed aider is not a Python console script whose interpreter codemux can read"}, ` +
    "so codemux cannot start aider without its project configuration search";
  // Under --experiment-project-settings the directory's own files are the
  // point, so the refusal names the entry point, not a clean directory.
  if (always) throw new UsageRefusalError(`aider --experiment-project-settings cannot start aider: ${cause}`);
  if (offending !== null) {
    throw new UsageRefusalError(`aider --hermetic requires a clean working directory owned by this run; offending path: ${offending}; ${cause}`);
  }
  throw new UsageRefusalError(`aider --hermetic requires an explicit --cwd owned by this run; ${cause}`);
}

/** How one run starts aider: the command words, and the flags the
 * project's own configuration adds under --experiment-project-settings
 * (aider-project-settings.ts), where the isolated entry point is always
 * used. With `strict` a request that cannot start refuses: validation and
 * every command that will run pass it, because plain `aider` loads the
 * project's `.aider.conf.yml` and `.env`, which can name the API base the
 * key is sent to. Without it the plain command is returned, only for a
 * print-only preview of a request validation would refuse. `commands`
 * is true for a `run` or `check`, where the launch gate accepts
 * `lint-cmd` and `test-cmd` only when the provider meter holds the key
 * (project-command-keys.ts); every other caller, a session turn above
 * all, refuses them here. */
export function aiderRunStart(request: Pick<RunRequest, "hermetic" | "cwd" | "experimentProjectSettings" | "sandboxed" | "autonomy" | "tools" | "experimentMcp" | "passthroughEnv">,
  pathEnv: string | undefined, strict = false, commands = false): { entry: string[]; flags: string[] } {
  const plain = { entry: ["aider"], flags: [] };
  if (!request.hermetic && !request.experimentProjectSettings) return plain;
  try {
    const cwd = validateWorkingDirectory(request.cwd) ?? process.cwd();
    if (request.experimentProjectSettings) {
      validateAiderProjectSettings({ agent: "aider", hermetic: request.hermetic === true, sandbox: request.sandboxed === true, cwd,
        autonomy: request.autonomy ?? "read-only", tools: request.tools, experimentMcp: request.experimentMcp, passthroughEnv: request.passthroughEnv });
    }
    if (!commands) assertNoProjectCommandKeys({ agent: "aider", cwd: request.cwd, experimentProjectSettings: request.experimentProjectSettings });
    const entry = aiderHermeticEntry(request.cwd, cwd, pathEnv, request.experimentProjectSettings === true);
    return { entry, flags: request.experimentProjectSettings ? readAiderProjectSettings(cwd).flags : [] };
  } catch (error) {
    if (strict) throw error;
    return plain;
  }
}

/** Whether the command words name the isolated entry point. */
export function usesAiderIsolatedEntry(entry: readonly string[]): boolean {
  return entry[1] === AIDER_ISOLATED_ENTRY_PATH;
}
