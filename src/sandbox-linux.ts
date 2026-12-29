/**
 * What the Linux sandbox needs beyond scode's own mounts.
 *
 * On macOS a sandboxed child reads the whole file system except the blocked
 * paths. On Linux scode mounts only the system folders, HOME, the working
 * directory, and the granted paths. A harness installed anywhere else does
 * not exist inside the sandbox, and scode cannot block a path whose parent
 * folder does not exist.
 */
import { accessSync, closeSync, constants, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { scodeAccountHome } from "./account-home.js";
import { containsPath, effectiveSandboxCommand, StrictSandboxRefusalError } from "./sandbox-command.js";

/** scode's LINUX_SYSTEM_PATHS, which it mounts read-only. */
const SYSTEM_ROOTS = ["/usr", "/opt", "/lib", "/lib64", "/bin", "/sbin", "/etc"];
const NODE_PACKAGE = /^.*\/node_modules\/(?:@[^/]+\/)?[^/@.][^/]*(?=\/|$)/;
const NODE_MODULES = /^.*\/node_modules(?=\/)/;
const INSTALLER_ENTRIES = [".bin", ".package-lock.json", ".yarn-integrity"];
const PACKAGE_NAME = /^(?:@[^/@.][^/]*\/)?[^/@.][^/]*$/;
/** One entry of a pnpm or Bun package store: one package, and links to its dependencies. */
const STORE_ENTRY = /^.*\/node_modules\/\.(?:pnpm|bun)\/[^/]+\/node_modules(?=\/)/;
const CURSOR_VERSION = /^.*\/cursor-agent\/versions\/[^/]+(?=\/)/;

function real(path: string): string | null {
  try { return realpathSync(path); } catch { return null; }
}

function refuse(executable: string, reason: string): never {
  throw new StrictSandboxRefusalError(
    `the Linux sandbox cannot run ${executable}: ${reason}. ` +
      "Install the harness under HOME, /usr, or /opt, or run without the sandbox (--no-sandbox --auto high)."
  );
}

/** The user's scode configuration can grant a path codemux does not know. */
function scodeConfigMayGrant(home: string): boolean {
  try {
    return /^\s*allowed(?:_ro)?\s*:/m.test(
      readFileSync(join(scodeAccountHome() ?? home, ".config/scode/sandbox.yaml"), "utf8"));
  } catch { return false; }
}

interface Manifest {
  bin?: string | Record<string, string>;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

function manifest(directory: string): Manifest | null {
  try { return JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as Manifest | null; }
  catch { return null; }
}

/** Whether every entry of a node_modules folder is one of these packages or a
 * file the package manager itself writes. */
function holdsOnly(modules: string, packages: ReadonlySet<string>): boolean {
  return readdirSync(modules).every((name) => {
    const path = join(modules, name);
    if (name.startsWith("@")) {
      // A stray file or a dangling link is something else, not a scope.
      try { return readdirSync(path).every((scoped) => packages.has(join(path, scoped))); } catch { return false; }
    }
    return packages.has(path) || INSTALLER_ENTRIES.includes(name);
  });
}

/** The harness's package and the installed packages it declares, each by its
 * own folder, found the way Node finds them. A node_modules folder is granted
 * whole only when it holds nothing else: scode needs time for each grant. */
function nodePackageGrants(executable: string, root: string): string[] {
  const seen = new Set([root]);
  const grants = new Set<string>();
  for (const directory of seen) {
    const grant = STORE_ENTRY.exec(`${directory}/`)?.[0] ?? directory;
    grants.add(grant);
    const { dependencies, optionalDependencies, peerDependencies } = manifest(directory) ?? {};
    for (const name of Object.keys({ ...dependencies, ...optionalDependencies, ...peerDependencies })) {
      if (!PACKAGE_NAME.test(name)) continue;
      for (let base = directory; ; base = dirname(base)) {
        const candidate = join(base, "node_modules", name);
        if (basename(base) !== "node_modules" && existsSync(candidate)) {
          const target = realpathSync(candidate);
          // A link works only when the sandbox also has the link itself, and
          // its target must be an installed package, not a source checkout.
          if (target !== candidate && (!containsPath(grant, candidate) || NODE_PACKAGE.exec(target)?.[0] !== target)) {
            refuse(executable, `its package ${name} is a link (${candidate})`);
          }
          seen.add(target);
          break;
        }
        if (base === "/") break;
      }
    }
  }
  for (const modules of new Set([...grants].map((grant) => NODE_MODULES.exec(grant)?.[0]))) {
    if (modules !== undefined && holdsOnly(modules, seen)) grants.add(modules);
  }
  return [...grants];
}

/** The smallest folder that is the harness's own installation, or the
 * program file alone when the layout names no such folder. */
function installationGrants(executable: string): string[] {
  const nodePackage = NODE_PACKAGE.exec(dirname(executable))?.[0];
  if (nodePackage !== undefined) return nodePackageGrants(executable, nodePackage);
  const cursor = CURSOR_VERSION.exec(executable)?.[0];
  if (cursor !== undefined) return [cursor];
  const venv = dirname(dirname(executable));
  if (basename(dirname(executable)) === "bin" && existsSync(join(venv, "pyvenv.cfg"))) return [venv];
  for (let base = dirname(executable); base !== "/"; base = dirname(base)) {
    const bin = manifest(base)?.bin;
    const programs = typeof bin === "string" ? [bin] : Object.values(bin ?? {});
    if (programs.some((program) => typeof program === "string" && join(base, program) === executable)) {
      refuse(executable, `it belongs to the source checkout ${base}, which can hold other files`);
    }
  }
  return [executable];
}

/** The interpreter a script's first line names, or null for a binary. */
function interpreter(executable: string): string | null {
  const buffer = Buffer.alloc(256);
  const fd = openSync(executable, "r");
  let line: string;
  try { line = buffer.toString("utf8", 0, readSync(fd, buffer, 0, buffer.length, 0)).split("\n")[0]!; }
  finally { closeSync(fd); }
  if (!line.startsWith("#!")) return null;
  const words = line.slice(2).trim().split(/\s+/);
  if (basename(words[0]!) !== "env") return words[0]!;
  return words.slice(1).find((word) => !word.startsWith("-") && !word.includes("=")) ?? null;
}

export interface LinuxInstallRequest {
  command: readonly string[];
  /** Absolute program paths of the command, in canonical form. */
  programs: readonly string[];
  cwd: string;
  environment: NodeJS.ProcessEnv;
  /** Strict mode mounts no HOME. */
  strict: boolean;
  /** Paths this launch already grants. */
  granted: readonly string[];
  /** Paths codemux blocks: login stores and other private state. */
  blocked: readonly string[];
}

/** Read-only grants for a harness installed outside scode's own mounts: its
 * installed package and nothing else. A program scode already mounts needs
 * none. Refuses a layout that cannot start, instead of an exit 127. */
export function linuxInstallGrants(request: LinuxInstallRequest): string[] {
  const { environment, strict } = request;
  const outerHome = environment.HOME || homedir();
  const home = real(outerHome) ?? outerHome;
  const account = scodeAccountHome();
  const within = (roots: readonly (string | null)[], path: string): boolean =>
    roots.some((root) => root !== null && containsPath(root, path));
  // scode blocks the account home when HOME names another folder.
  const hidden = account !== home ? account : null;
  const mounted = [...SYSTEM_ROOTS, request.cwd];
  const grants: string[] = [];
  for (const program of request.programs) {
    if (!existsSync(program)) continue;
    if (within(mounted, program) || (!strict && containsPath(home, program) && !within([hidden], program))) continue;
    // A granted folder that holds the program: the launch gives it already,
    // and a read-only grant inside it would take its write access away.
    if (request.granted.some((path) => path !== program && containsPath(path, program))) continue;
    try {
      const found = installationGrants(program);
      const broad = found.find((path) => [home, account, request.cwd].some((root) => root !== null && containsPath(path, root)));
      if (broad !== undefined) refuse(program, `its installation folder ${broad} contains HOME or the working directory`);
      const store = found.find((path) => request.blocked.some((blocked) => containsPath(path, blocked)));
      if (store !== undefined) refuse(program, `its installation folder ${store} also holds a login or other private state`);
      grants.push(...found);
      const name = interpreter(program);
      if (name !== null) {
        const path = effectiveSandboxCommand(request.command, environment).env.PATH ?? "";
        const candidates = isAbsolute(name) ? [name] : path.split(delimiter).filter(isAbsolute).map((entry) => join(entry, name));
        const visible = [...mounted, ...request.granted, ...grants, ...(strict ? [] : [home])];
        const runs = (candidate: string): boolean => {
          const target = real(candidate);
          if (target === null || !within(visible, target) || !within(visible, join(real(dirname(candidate))!, basename(candidate)))) return false;
          try { accessSync(target, constants.X_OK); return true; } catch { return false; }
        };
        if (!candidates.some(runs)) refuse(program, `its interpreter ${name} is not in a folder the sandbox can read`);
      }
    } catch (error) {
      // Strict mode has its own refusals; the program file alone keeps its grant.
      if (!(error instanceof StrictSandboxRefusalError) || !(strict || scodeConfigMayGrant(home))) throw error;
    }
  }
  return [...new Set(grants)].filter((path) => !grants.some((other) => other !== path && containsPath(other, path)));
}

/** scode refuses to block a path whose parent folder is missing, and the
 * child could create both, because HOME is writable. The topmost missing
 * folder is blocked instead: nothing exists in it, and the block keeps the
 * child from creating anything there that the operator would see. */
export function linuxBlockPath(path: string): string {
  let blocked = path;
  if (existsSync(blocked)) return blocked;
  while (dirname(blocked) !== "/" && !existsSync(dirname(blocked))) blocked = dirname(blocked);
  return blocked;
}
