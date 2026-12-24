/**
 * The Playwright MCP carrier for Cursor: a per-run TOML file named by
 * `CURSOR_PRIVATE_INFERENCE_CONFIG`.
 *
 * cursor-agent has no flag that names a server. Besides the account's
 * `mcp.json` and the project's `.cursor/mcp.json` it reads one more
 * source (2026.12.10 index.js offset 5227985, read 2026-12-11): the file
 * `private-inference.toml`, taken from the machine-wide location
 * (`/Library/Application Support/Cursor`, `/etc/cursor`,
 * `C:\ProgramData\Cursor`) when that file exists, and otherwise from the
 * absolute `.toml` path in `CURSOR_PRIVATE_INFERENCE_CONFIG`. Its
 * `[mcp_servers.<name>]` tables take `command`, `args`, `env` for a stdio
 * server (key table at offset 5220182). Servers from this source need an
 * approval, which `--approve-mcps` gives for the run. The servers of the
 * four sources merge by name in the order enterprise, project, user, env,
 * and the first one wins, so a server of the same name in the account's
 * or the project's file replaces this one.
 *
 * `--approve-mcps` approves every server of the process, not this one
 * alone ("Automatically approve all MCP servers", cursor-agent --help,
 * read 2026-12-11), and cursor-agent has no approval for one run and one
 * server. So the launch is refused while the account's `mcp.json` or the
 * project's `.cursor/mcp.json` defines any server: the flag would start
 * servers the operator has not approved, and a project's file is written
 * by whoever wrote the repository.
 *
 * The project's file is the one in Cursor's project root, which is the
 * nearest directory at or above the working directory that holds `.git`,
 * and the working directory when there is none (src/utils/git.ts and
 * src/mcp/project-paths.ts in 2026.12.10 index.js, read 2026-12-12).
 *
 * The file lives in a per-run directory under the real `~/.cursor`,
 * which scode grants as harness state, and is removed when the run ends.
 * A machine-wide file replaces the variable, so the launch is refused
 * when one exists.
 */

import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join, parse } from "node:path";
import { prepareRunDirParent } from "./hermetic-home.js";
import { buildPlaywrightSandboxMcp, PLAYWRIGHT_MCP_SERVER, type PlaywrightSandboxMcp } from "./mcp.js";
import type { AutonomyLevel } from "./types.js";
import { runDirectoryPrefix } from "./run-directory-owner.js";
import { recordTrustedParent, removeUnderTrustedParentOrThrow, reportingHook } from "./safe-remove.js";
import { trackPrivateDir, untrackPrivateDir } from "./private-dir-signals.js";
import { UsageRefusalError } from "./validation.js";

export const CURSOR_MCP_CONFIG_ENV = "CURSOR_PRIVATE_INFERENCE_CONFIG";
export const CURSOR_MCP_PARENT_DIR = ".codemux";
const FILE_NAME = "private-inference.toml";

/** Makes the parent and one run directory in it. The parent is removed
 * when its last run ends, so a run that starts at that moment can find it
 * gone between the two steps: that one case is tried again. */
function createRunDirectory(brandHome: string): { parent: string; parentRecord: ReturnType<typeof recordTrustedParent>; directory: string } {
  for (let attempt = 0; ; attempt += 1) {
    const parent = prepareRunDirParent(brandHome, CURSOR_MCP_PARENT_DIR);
    const parentRecord = recordTrustedParent(parent);
    try {
      return { parent, parentRecord, directory: mkdtempSync(join(parent, runDirectoryPrefix())) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || attempt >= 2) throw error;
    }
  }
}

export interface CursorMcpConfig {
  /** The absolute path of the per-run TOML file. */
  path: string;
  check: PlaywrightSandboxMcp["check"];
  finalize: () => void;
}

/** The machine-wide file that replaces the variable when it exists. */
export function cursorEnterpriseMcpConfigPath(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") return join("/Library", "Application Support", "Cursor", FILE_NAME);
  if (platform === "win32") return `C:\\ProgramData\\Cursor\\${FILE_NAME}`;
  return join("/etc", "cursor", FILE_NAME);
}

/** A TOML basic string. JSON's escapes are a subset of TOML's, except
 * that TOML has no escape for DEL, which is refused. */
function tomlString(value: string): string {
  if (value.includes("\u007f")) throw new Error("a TOML string cannot carry a DEL character");
  return JSON.stringify(value);
}

/** One stdio server table. */
export function cursorMcpToml(name: string, entry: { command: string; args?: readonly string[]; env?: Readonly<Record<string, string>> }): string {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`MCP server name ${JSON.stringify(name)} is not a bare TOML key`);
  const lines = [`[mcp_servers.${name}]`, `command = ${tomlString(entry.command)}`,
    `args = [${(entry.args ?? []).map(tomlString).join(", ")}]`];
  const env = Object.entries(entry.env ?? {});
  if (env.length > 0) {
    lines.push("", `[mcp_servers.${name}.env]`);
    for (const [key, value] of env) lines.push(`${tomlString(key)} = ${tomlString(value)}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Whether the account's or the project's server file defines a server of
 * this name, which would replace the per-run one. */
function definesServer(path: string, name: string): boolean {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { mcpServers?: Record<string, unknown> };
    return typeof parsed.mcpServers === "object" && parsed.mcpServers !== null && Object.hasOwn(parsed.mcpServers, name);
  } catch (error) {
    // A file that cannot be read or parsed cannot be ruled out, except when it is absent.
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/** The names of the servers a server file defines; null when the file
 * exists and cannot be read as one. */
function serverNames(path: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const servers = (parsed as { mcpServers?: unknown }).mcpServers;
    if (servers === undefined) return [];
    return servers !== null && typeof servers === "object" && !Array.isArray(servers) ? Object.keys(servers) : null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? [] : null;
  }
}

/** Cursor's project root for a working directory: the nearest directory
 * at or above it that holds `.git`, and the directory itself when none
 * does. The filesystem root is not examined, as in cursor-agent. */
function cursorProjectRoot(cwd: string): string {
  const root = parse(cwd).root;
  for (let dir = cwd; ; ) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir || parent === root) return cwd;
    dir = parent;
  }
}

/** Every `.cursor/mcp.json` Cursor can read as the project's file for a
 * launch in `cwd`: the one in the working directory and the one in the
 * project root, for the path as given and for its resolved form (the
 * child sees the resolved one). */
export function cursorProjectMcpFiles(cwd: string): string[] {
  const starts = [cwd];
  try { starts.push(realpathSync(cwd)); } catch { /* a missing directory has no resolved form */ }
  const files = starts.flatMap((start) => [start, cursorProjectRoot(start)]).map((dir) => join(dir, ".cursor", "mcp.json"));
  return [...new Set(files)];
}

/**
 * Writes the per-run file with the trust-checked Playwright server.
 * `brandHome` is the real `~/.cursor`; `cwd` is the run's working
 * directory. Throws when the playwright-mcp binary is missing or fails
 * the trust check.
 */
export function writeCursorPlaywrightMcp(
  brandHome: string,
  options: { pathEnv: string; forbiddenRoot: string; cwd: string; printOnly?: boolean; enterprisePath?: string;
    /** The launch's socket directory (src/playwright-sandbox.ts). The server then starts headless,
     * with an in-memory profile, and keeps its sockets and registry there. */
    socketDir?: string;
    /** The launch's level: below medium the server command is codemux's tool filter (playwright-code-filter.ts). */
    autonomy?: AutonomyLevel | undefined }
): CursorMcpConfig {
  const enterprise = options.enterprisePath ?? cursorEnterpriseMcpConfigPath();
  if (lstatSync(enterprise, { throwIfNoEntry: false }) !== undefined) {
    throw new UsageRefusalError(
      `cursor --enable-playwright-mcp cannot attach its server: ${enterprise} exists, and Cursor then ignores ${CURSOR_MCP_CONFIG_ENV}`);
  }
  const account = join(brandHome, "mcp.json");
  const files = [account, ...cursorProjectMcpFiles(options.cwd)];
  for (const path of files) {
    if (existsSync(path) && definesServer(path, PLAYWRIGHT_MCP_SERVER)) {
      throw new UsageRefusalError(
        `cursor --enable-playwright-mcp cannot attach its server: ${path} defines a server named ${PLAYWRIGHT_MCP_SERVER}, which Cursor would start instead`);
    }
  }
  // The same rule for the account's file and the project's: the flag
  // approves every server of either, and neither was approved for this run.
  for (const path of files) {
    const others = serverNames(path);
    if (others === null || others.length > 0) {
      throw new UsageRefusalError(
        `cursor --enable-playwright-mcp cannot attach its server: the run needs --approve-mcps, which approves every MCP server, and ${path} ` +
        (others === null ? "cannot be read" : `defines ${others.map((name) => JSON.stringify(name)).join(", ")}`) +
        "; move that file aside for the run, or run without --enable-playwright-mcp");
    }
  }
  const built = buildPlaywrightSandboxMcp(true, { enabled: true, pathEnv: options.pathEnv, forbiddenRoot: options.forbiddenRoot, autonomy: options.autonomy,
    ...(options.socketDir === undefined ? {} : { launch: { headless: true, socketDir: options.socketDir } }) });
  const config = built.args[built.args.indexOf("--mcp-config") + 1];
  if (typeof config !== "string") throw new Error("playwright MCP config argument is missing");
  const parsed = JSON.parse(config) as { mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }> };
  const entry = parsed.mcpServers[PLAYWRIGHT_MCP_SERVER];
  if (entry === undefined) throw new Error("playwright MCP server entry is missing");
  const text = cursorMcpToml(PLAYWRIGHT_MCP_SERVER, entry);
  if (options.printOnly) {
    return { path: join(brandHome, CURSOR_MCP_PARENT_DIR, "preview", FILE_NAME), check: built.check, finalize: () => {} };
  }
  const { parent, parentRecord, directory } = createRunDirectory(brandHome);
  chmodSync(directory, 0o700); // the mode is stated whatever the umask is
  let finalized = false;
  const finalize = (): void => {
    if (finalized) return;
    removeUnderTrustedParentOrThrow(directory, parentRecord, `the per-run Cursor MCP directory ${directory}`);
    finalized = true;
    process.off("exit", hook);
    untrackPrivateDir(hook);
    // The parent is codemux's own and holds nothing between runs: an
    // empty one is not left in the operator's Cursor home. rmdir removes
    // only an empty directory, so another run's directory keeps it.
    try { rmdirSync(parent); } catch { /* not empty, already gone, or not removable: left as it is */ }
  };
  const hook = reportingHook(finalize);
  process.once("exit", hook);
  trackPrivateDir(hook);
  const path = join(directory, FILE_NAME);
  try {
    writeFileSync(path, text, { mode: 0o600, flag: "wx" });
  } catch (error) {
    finalize();
    throw error;
  }
  return { path, check: built.check, finalize };
}
