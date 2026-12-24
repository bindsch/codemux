import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { containsPath, effectiveSandboxCommand, inSystemRoots, StrictSandboxRefusalError } from "./sandbox-command.js";
import { canonicalSandboxBlockPath } from "./session/registry/format.js";
import type { AgentId } from "./types.js";

function canonicalRuntimePath(path: string): string {
  try { return canonicalSandboxBlockPath(path); }
  catch (error) {
    throw new StrictSandboxRefusalError(error instanceof Error ? error.message : String(error));
  }
}

function isDirectory(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** Agents whose strict state grants are derived from HOME. */
const HOME_STATE_AGENTS: ReadonlySet<AgentId | undefined> = new Set(["opencode", "goose"]);

/** Canonical form of one application-state directory, or a refusal when the
 * path could widen the grant beyond that directory. */
function checkedStatePath(path: string, home: string): string {
  if (!isAbsolute(path)) throw new StrictSandboxRefusalError("strict runtime state requires an absolute path");
  if (canonicalRuntimePath(dirname(path)) === "/") {
    throw new StrictSandboxRefusalError("strict runtime state must not use the filesystem root as its parent");
  }
  const canonical = canonicalRuntimePath(path);
  for (const protectedHome of [home, homedir()]) {
    const canonicalHome = canonicalRuntimePath(protectedHome);
    if (containsPath(canonical, canonicalHome)) {
      throw new StrictSandboxRefusalError("strict runtime state must not grant HOME or its ancestors");
    }
  }
  // An application-state symlink must not turn a narrow default into a
  // grant of its parent, HOME, or an unrelated credential directory.
  const expected = join(canonicalRuntimePath(dirname(path)), basename(path));
  if (canonical !== expected) {
    throw new StrictSandboxRefusalError(`strict runtime state path is redirected by a symlink: ${path}`);
  }
  return canonical;
}

/** OpenCode's writable strict grants, beside the configuration and data
 * directories that scode's own detection grants read-write and codemux
 * does not narrow (docs/isolation.md). Nothing else in the operator's own
 * home is granted: OpenCode imports the packages in its cache directory
 * without reinstalling them and runs the executable in `~/.opencode/bin`,
 * so a sandboxed run that could write either would plant code that the
 * operator's next unsandboxed OpenCode runs (review of 2026-12-12). The
 * cache and state directories are granted only where the command's own
 * env(1) assignments moved them away from the operator's: a private or
 * caller-owned home, or the strict directory of
 * src/opencode-strict-runtime.ts. `launch` is the environment before
 * those assignments, `env` the one after. */
function openCodeStateGrants(executable: string, env: NodeJS.ProcessEnv, launch: NodeJS.ProcessEnv, home: string, readOnlyInstall: boolean): string[] {
  const operatorHomes = [launch.HOME ?? homedir(), homedir()].filter((path) => isAbsolute(path));
  const paths: string[] = [];
  // The install directory, in a home the command moved: OpenCode creates
  // it there, and scode refuses a read-only grant of a path that does not
  // exist. An existing one is read-only where scode can grant that
  // (strictReadOnlyRuntimeGrants). In the operator's home it is never
  // writable, and never granted while it does not exist.
  const movedHome = !operatorHomes.map(canonicalRuntimePath).includes(canonicalRuntimePath(home));
  if (movedHome && (!readOnlyInstall || !isDirectory(join(home, ".opencode")))) paths.push(checkedStatePath(join(home, ".opencode"), home));
  for (const [name, fallback] of [["XDG_STATE_HOME", ".local/state"], ["XDG_CACHE_HOME", ".cache"]] as const) {
    const granted = checkedStatePath(join(env[name] || join(home, fallback), "opencode"), home);
    const operator = [launch[name], ...operatorHomes.map((path) => join(path, fallback))]
      .filter((path): path is string => Boolean(path) && isAbsolute(path!))
      .map((path) => canonicalRuntimePath(join(path, "opencode")));
    // Also when a link leads back to the operator's directory.
    if (!operator.includes(granted)) paths.push(granted);
  }
  // On the operator's home the install directory can only be opened
  // read-only, which scode has from 0.6.7: a launch of the executable
  // inside it is refused on an older scode. After the path checks, so a
  // refused path is reported as such.
  if (!movedHome && !readOnlyInstall && containsPath(canonicalRuntimePath(join(home, ".opencode")), canonicalRuntimePath(executable))) {
    throw new StrictSandboxRefusalError("opencode --sandbox-strict from ~/.opencode requires scode 0.6.7 or newer: " +
      "codemux grants OpenCode's install directory read-only and never writable");
  }
  return paths;
}

/** Writable runtime state omitted by scode's strict harness detection.
 * The adapter identity selects grants, never an executable path or argument.
 * Environment wrappers may relocate state; inspect their assignments too.
 * `readOnlyInstall` moves OpenCode's install directory to
 * strictReadOnlyRuntimeGrants (scode 0.6.7 or newer).
 */
export function strictRuntimeGrants(
  agentId: AgentId | undefined,
  command: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
  uid = process.getuid?.(),
  readOnlyInstall = false
): string[] {
  const { executable, env } = effectiveSandboxCommand(command, environment);
  if (!executable || !isAbsolute(executable)) return [];
  const paths: string[] = [];
  // Claude ignores TMPDIR for this per-user scratch root. Scode's private
  // TMPDIR grant therefore does not cover it. Never allow the /tmp parent.
  if ((agentId === "claude" || agentId === "zai") && platform === "darwin" && uid !== undefined) {
    paths.push(`/private/tmp/claude-${uid}`);
  }
  const home = env.HOME ?? homedir();
  if (paths.length > 0 || HOME_STATE_AGENTS.has(agentId)) {
    if (!isAbsolute(home)) throw new StrictSandboxRefusalError("strict runtime HOME requires an absolute path");
  }
  if (agentId === "opencode") paths.push(...openCodeStateGrants(executable, env, environment, home, readOnlyInstall));
  // Default locations under the launch's HOME only. A variable that moves
  // a harness's state elsewhere (QWEN_HOME, QWEN_RUNTIME_DIR, CLINE_DIR,
  // GOOSE_PATH_ROOT, ...) is not followed: a preview reads the ambient
  // environment and a launch a sanitized one, so following it would make
  // the two differ, and such a directory can be anywhere.
  // Gemini's, Qwen's and Cline's settings directories are not granted,
  // wherever they are: each holds settings its CLI later loads outside a
  // sandbox (and ~/.gemini also Antigravity's login token), and a writable
  // grant would override a block the operator configured beneath it.
  // With such a variable set the default directory is not the one in use,
  // so nothing is granted: the launch that relocates state grants its own.
  const moved = (...names: string[]): boolean => names.some((name) => Boolean(env[name]));
  if (agentId === "goose" && !moved("GOOSE_PATH_ROOT")) {
    paths.push(join(env.XDG_STATE_HOME || join(home, ".local/state"), "goose"));
    paths.push(join(env.XDG_DATA_HOME || join(home, ".local/share"), "goose"));
  }
  // Kimi's ~/.kimi-code is not granted here. Scode allows it for the
  // native binary on its own policy. The npm package form, which scode does
  // not recognize, stops under strict with "EPERM: operation not permitted,
  // mkdir '~/.kimi-code'" (seen live on 2026-12-09 with 2.9.1): the
  // directory holds config.toml with hook commands that an unsandboxed
  // Kimi runs later, so a writable grant would let a sandboxed run plant
  // code outside the sandbox (review of 2026-12-10). A strict Kimi launch
  // runs from a private home instead (grantKimiStrictHome).
  return [...paths.map((path) => checkedStatePath(path, home)), ...aiderEntryStateGrants(agentId, command, environment, home)];
}

/** Aider started through its isolated entry point (aider-launcher.ts) is a
 * Python interpreter to scode, which then allows none of aider's state.
 * Such a run is hermetic: its HOME is the private home codemux made under
 * `~/.aider/.codemux-hermetic`, and its history file is in
 * `~/.aider/.codemux`. Only the private home and the one history file the
 * command names are granted, and only when they resolve inside the
 * launch's own `~/.aider`. The history directory as a whole is not
 * granted (review 25): it holds the history of every other session,
 * which that session replays on its next turn. */
function aiderEntryStateGrants(agentId: AgentId | undefined, command: readonly string[], environment: NodeJS.ProcessEnv, home: string): string[] {
  if (agentId !== "aider" || !command.includes(join(CODEMUX_RESOURCES, "aider-isolated.py"))) return [];
  const launchHome = environment.HOME ?? homedir();
  if (!isAbsolute(launchHome) || !isAbsolute(home)) throw new StrictSandboxRefusalError("strict runtime HOME requires an absolute path");
  const state = join(canonicalRuntimePath(launchHome), ".aider");
  const privateHome = canonicalRuntimePath(home);
  const grants: string[] = [];
  const history = aiderHistoryFile(command, join(state, ".codemux"));
  if (history !== null) grants.push(history);
  if (dirname(privateHome) === join(state, ".codemux-hermetic") && isRealDirectory(privateHome)) grants.push(privateHome);
  return grants.filter((path) => canonicalRuntimePath(path) === path);
}

/** The file after `--chat-history-file` when it is one of codemux's own:
 * a run's `history-…` file directly in the history directory, or a
 * session's `sessions/<id>/history.md`. A regular file, never a link. */
function aiderHistoryFile(command: readonly string[], directory: string): string | null {
  const at = command.indexOf("--chat-history-file");
  const given = at === -1 ? undefined : command[at + 1];
  if (given === undefined || !isAbsolute(given) || !isRegularFile(given)) return null;
  // The launch names the file under HOME as given; the grant is its canonical path.
  const parent = canonicalRuntimePath(dirname(given));
  const named = join(parent, basename(given));
  const ofRun = parent === directory && basename(named).startsWith("history-");
  const ofSession = dirname(dirname(parent)) === directory && basename(dirname(parent)) === "sessions" && basename(named) === "history.md";
  return ofRun || ofSession ? named : null;
}

function isRegularFile(path: string): boolean {
  try { return lstatSync(path).isFile(); } catch { return false; }
}

function isRealDirectory(path: string): boolean {
  try { return lstatSync(path).isDirectory(); } catch { return false; }
}

/** The manifest Node reads when it resolves the package scope of the project
 * directory: the nearest `package.json` above it. Scode's strict profile
 * allows only metadata on the project's ancestors, so Node fails with
 * ERR_INVALID_PACKAGE_CONFIG. A project with its own manifest needs none. */
function parentPackageManifest(cwd: string): string | null {
  let directory = canonicalRuntimePath(cwd);
  // node_modules ends a package scope: Node looks neither in it nor above it.
  if (basename(directory) === "node_modules") return null;
  // Any entry of that name in the project is where Node stops, a symlink included.
  if (lstatSync(join(directory, "package.json"), { throwIfNoEntry: false })) return null;
  while (directory !== "/") {
    directory = dirname(directory);
    // node_modules ends a package scope: Node looks neither in it nor above
    // it. A package inside it is found before the walk gets here.
    if (basename(directory) === "node_modules") return null;
    const manifest = join(directory, "package.json");
    let stat;
    try { stat = lstatSync(manifest); } catch { continue; }
    // Node stops at the first manifest. A symlinked one could name any file,
    // so it is never granted; a directory of that name is not a manifest.
    return stat.isFile() ? manifest : null;
  }
  return null;
}

/** Whether `root` is a Python installation prefix, by Python's own landmark
 * (`lib/pythonX.Y/os.py`). A user-site directory such as `~/.local` has
 * `lib/pythonX.Y` without it and must not be granted as an interpreter. */
function isPythonPrefix(root: string): boolean {
  try {
    return readdirSync(join(root, "lib")).some((name) =>
      name.startsWith("python") && isRegularFile(join(root, "lib", name, "os.py")));
  } catch { return false; }
}

/** The virtual environment that holds `executable`, and its base interpreter
 * installation when scode's system roots do not already cover it. */
function pythonEnvironmentRoots(executable: string): string[] {
  const root = dirname(dirname(executable));
  const config = join(root, "pyvenv.cfg");
  if (!isRegularFile(config)) return [];
  const roots = [root];
  let text = "";
  try { text = readFileSync(config, "utf8"); } catch { return roots; }
  const base = /^home\s*=\s*(.+?)\s*$/m.exec(text)?.[1];
  if (base === undefined || !isAbsolute(base) || base.includes("\0")) return roots;
  const bin = canonicalRuntimePath(base);
  const prefix = dirname(bin);
  // A prefix that holds a user data, config, cache or state root (~/.local
  // for a `pip --user` layout) would open other tools' files: not granted.
  const shared = [".local/share", ".local/state", ".config", ".cache"].map((name) => join(homedir(), name));
  if (!inSystemRoots(bin) && isPythonPrefix(prefix) && !shared.some((path) => containsPath(prefix, path))) roots.push(prefix);
  return roots;
}

/** Harnesses distributed as Node packages. */
// Kimi ships as a native binary and, since 2.9, also as the npm package
// @moonshot-ai/kimi-code; which one runs depends on PATH order.
const NODE_PACKAGE_AGENTS: ReadonlySet<AgentId> = new Set(["cline", "copilot", "gemini", "kimi", "pi", "qwen"]);

/** Codemux's static resource directory, as the adapters name its files. */
const CODEMUX_RESOURCES = dirname(fileURLToPath(new URL("../resources/aider-empty.yml", import.meta.url)));

/** The nearest `node_modules` directory above an executable, or null when
 * the executable is not inside one. */
function nodeModulesRoot(executable: string): string | null {
  for (let directory = dirname(executable); directory !== dirname(directory); directory = dirname(directory)) {
    if (basename(directory) === "node_modules") return isDirectory(directory) ? directory : null;
  }
  return null;
}

/** The `node_modules` directory a Node-package harness loads from, or null
 * for another harness or an executable outside any such directory. */
export function nodePackageDirectory(agentId: AgentId | undefined, executable: string): string | null {
  return agentId !== undefined && NODE_PACKAGE_AGENTS.has(agentId) ? nodeModulesRoot(executable) : null;
}

/** Codemux's own static resource files that a launch names (Aider's empty
 * configuration and model tables), which live in the codemux install:
 * each named file, by canonical exact path. */
export function namedResourceFiles(command: readonly string[]): string[] {
  const files: string[] = [];
  for (const argument of command) {
    const value = argument.startsWith("--") && argument.includes("=") ? argument.slice(argument.indexOf("=") + 1) : argument;
    if (!isAbsolute(value) || dirname(value) !== CODEMUX_RESOURCES || !isRegularFile(value)) continue;
    const file = canonicalRuntimePath(value);
    if (!files.includes(file)) files.push(file);
  }
  return files;
}

/** The directories a harness's own install loads code from: the package
 * directory of a Node harness, or the virtual environment and base
 * interpreter of a Python one. `executable` is canonical. */
export function installDirectories(agentId: AgentId | undefined, executable: string): string[] {
  const modules = nodePackageDirectory(agentId, executable);
  if (modules !== null) return [modules];
  return agentId === "aider" || agentId === "openhands" ? pythonEnvironmentRoots(executable) : [];
}

/** Read-only runtime files omitted by scode's strict harness detection, for
 * scode 0.6.7 or newer (`--allow-ro`). Paths are canonical. The caller drops
 * the ones a block covers. A directory that is HOME, an ancestor of HOME, or
 * already a system root is never returned.
 */
export function strictReadOnlyRuntimeGrants(
  agentId: AgentId | undefined,
  command: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
  cwd?: string
): string[] {
  const { executable, env } = effectiveSandboxCommand(command, environment);
  if (!executable || !isAbsolute(executable)) return [];
  const paths: string[] = [];
  if (cwd !== undefined && isAbsolute(cwd)) {
    const manifest = parentPackageManifest(cwd);
    if (manifest !== null) paths.push(manifest);
  }
  const launchHome = environment.HOME ?? homedir();
  const home = env.HOME ?? homedir();
  const homes = [home, launchHome, homedir()].filter((path) => isAbsolute(path)).map(canonicalRuntimePath);
  const directories: string[] = [];
  if (agentId === "opencode") {
    if (!isAbsolute(home)) throw new StrictSandboxRefusalError("strict runtime HOME requires an absolute path");
    if (isDirectory(join(home, ".opencode"))) directories.push(checkedStatePath(join(home, ".opencode"), home));
  }
  // Kimi watches the shared skills directory of the HOME it runs under. A
  // wrapper that relocates HOME points it at a private home granted elsewhere.
  // A symlinked directory could name any tree, so it is not granted.
  if (agentId === "kimi" && isAbsolute(home) && home === launchHome && isRealDirectory(join(home, ".agents"))) {
    directories.push(join(canonicalRuntimePath(home), ".agents"));
  }
  const resolved = canonicalRuntimePath(executable);
  // Cursor's launcher loads the Node runtime and bundle beside itself. Only
  // that install layout is granted: a wrapper in a shared directory such as
  // ~/.local/bin would open every sibling file.
  if (agentId === "cursor" && isRegularFile(join(dirname(resolved), "node")) && isRegularFile(join(dirname(resolved), "index.js"))) {
    directories.push(dirname(resolved));
  }
  // A Python console script's interpreter line names the virtual
  // environment's interpreter, which loads the environment and its base.
  if (agentId === "aider" || agentId === "openhands") directories.push(...pythonEnvironmentRoots(resolved));
  // Aider's isolated entry point (aider-launcher.ts) is started with the
  // base interpreter once the launch has resolved the environment's link.
  // The argument after the entry point names the environment's interpreter.
  const entry = command.indexOf(join(CODEMUX_RESOURCES, "aider-isolated.py"));
  const named = entry === -1 ? undefined : command[entry + 1];
  if (agentId === "aider" && named !== undefined && isAbsolute(named)) directories.push(...pythonEnvironmentRoots(named).map(canonicalRuntimePath));
  // A Node harness installed as a package outside the system roots (a bun
  // or npm prefix under HOME) loads its platform binary and dependencies
  // from the node_modules directory that holds it.
  const modules = nodePackageDirectory(agentId, resolved);
  if (modules !== null) directories.push(modules);
  for (const file of namedResourceFiles(command)) if (!paths.includes(file)) paths.push(file);
  for (const directory of directories) {
    if (inSystemRoots(directory) || homes.some((protectedHome) => containsPath(directory, protectedHome))) continue;
    if (!paths.includes(directory)) paths.push(directory);
  }
  return paths;
}
