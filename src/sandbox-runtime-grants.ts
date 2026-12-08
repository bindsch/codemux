import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { homedir } from "node:os";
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
  if (agentId === "opencode") {
    // The install directory holds the executable: writable only when scode
    // has no read-only grant, where strict then refuses a launch from it.
    // A HOME without that directory yet (a private home) holds no
    // executable there: OpenCode creates it, so it stays writable, and
    // scode refuses a read-only grant of a path that does not exist.
    if (!readOnlyInstall || !isDirectory(join(home, ".opencode"))) paths.push(join(home, ".opencode"));
    paths.push(join(env.XDG_STATE_HOME || join(home, ".local/state"), "opencode"));
    paths.push(join(env.XDG_CACHE_HOME || join(home, ".cache"), "opencode"));
  }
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
  return paths.map((path) => checkedStatePath(path, home));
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
  for (const directory of directories) {
    if (inSystemRoots(directory) || homes.some((protectedHome) => containsPath(directory, protectedHome))) continue;
    if (!paths.includes(directory)) paths.push(directory);
  }
  return paths;
}
