import { pointKimiConfigAtMeter } from "./own-route-kimi.js";
import { lstatSync, readdirSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createKimiHermeticHome, parseKimiConfig, populateKimiHermeticSessionHome, serializeKimiConfig, type KimiHermeticHome } from "./kimi-hermetic.js";
import { readBoundedKimiFile } from "./kimi-wire-log.js";
import { writeOwnedSync } from "./fs-durable.js";
import { buildPlaywrightSandboxMcp, type PlaywrightMcpOptions } from "./mcp.js";
import { deniesPlaywrightCodeTools, PLAYWRIGHT_CODE_TOOL_NAMES } from "./playwright-code-tools.js";
import type { RunContext } from "./adapters/base.js";
import type { RunRequest } from "./types.js";
import { KIMI_OAUTH_DIRECTORY, kimiOperatorOauthDirectory } from "./kimi-oauth-link.js";
import { assertDirectoryUnchanged, assertOwnDirectory } from "./own-directory.js";
import { assertNoCallerBlockOverStateDirs } from "./sandbox-block-conflicts.js";
import type { SandboxOptions, ScodeTrustLevel } from "./sandbox.js";
import { UsageRefusalError } from "./validation.js";

const MAX_CONFIG_BYTES = 1024 * 1024;
const OWNED_ENTRIES = new Set(["config.toml", "mcp.json", "credentials", "oauth", "region", "device_id", ".codemux", ".codemux-hermetic"]);
// Kimi 2.5.2 bin/kimi: webSearchTool.ts and fetchUrlTool.ts name the
// builtin tools WebSearch and FetchURL. moonshot_web_search is a provider.
export const KIMI_WEB_TOOLS = ["WebSearch", "FetchURL"] as const;

function readOptional(path: string): string {
  try { return readBoundedKimiFile(path, MAX_CONFIG_BYTES); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

function table(value: unknown, label: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`private Kimi ${label} must be a table`);
  }
  return value as Record<string, unknown>;
}

/** Native global disabled tools compose with profile/workspace restrictions
 * using AND (agent/toolPolicy/evaluate.ts, Kimi 2.5.2). Keep existing denies. */
export function disableKimiWebTools(brandHome: string): void {
  const path = join(brandHome, "config.toml");
  const config = parseKimiConfig(readOptional(path));
  const tools = table(config.tools, "tools");
  const disabled = tools.disabled ?? [];
  if (!Array.isArray(disabled) || disabled.some((name) => typeof name !== "string")) {
    throw new Error("private Kimi tools.disabled must be a string list");
  }
  config.tools = { ...tools, disabled: [...new Set([...disabled, ...KIMI_WEB_TOOLS])] };
  writeOwnedSync(path, serializeKimiConfig(config), 0o600);
}

/** Plain policy runs relocate only KIMI_CODE_HOME. All operator configuration
 * and discovery entries survive; config and MCP files are private copies.
 * Hermetic runs keep the existing filtered-home behavior. */
export function createKimiPolicyHome(source: string, request: RunRequest, printOnly = false, strict?: KimiStrictPlan, meter?: string): KimiHermeticHome {
  const made = createKimiHermeticHome(source, request.tools === "none", printOnly);
  // On Kimi's own login the launch's meter is named in the private config.toml (src/own-route-kimi.ts).
  const home = meter === undefined ? made : { ...made, routed: true };
  try {
    if (!request.hermetic && !printOnly) {
      copyKimiCustomization(source, home.kimiHome, false, strict !== undefined);
    }
    if (request.web === false && !printOnly) disableKimiWebTools(home.kimiHome);
    if (meter !== undefined && !printOnly) pointKimiConfigAtMeter(home.kimiHome, request.model, meter);
    if (strict === undefined) return home;
    grantKimiStrictHome(strict.sandbox, source, home.home, printOnly, strict.login);
    return { ...home, strict: true };
  } catch (error) { home.finalize(); throw error; }
}

/** Whether a launch runs under the strict sandbox policy; untrusted input
 * selects it too (src/sandbox.ts). */
export function kimiStrictLaunch(options: SandboxOptions | undefined, trust?: ScodeTrustLevel): boolean {
  return options?.strict === true || (options !== undefined && trust === "untrusted");
}

/** A strict launch's sandbox, and whether it is granted the operator's
 * login directories. */
export interface KimiStrictPlan { sandbox: SandboxOptions; login: boolean }

/**
 * The plan of a strict launch; undefined when the launch is not strict.
 * A provider override replaces the login, so such a launch is granted its
 * private home and nothing of the operator's. An untrusted sandbox never
 * receives the operator's harness state (docs/autonomy-and-sandboxing.md),
 * and Kimi's login cannot be copied without its refresh token, so an
 * untrusted launch that needs the login is refused with exit 64
 * (review of 2026-12-11).
 */
export function kimiStrictPlan(options: SandboxOptions | undefined, trust: ScodeTrustLevel | undefined, providerOverride: boolean): KimiStrictPlan | undefined {
  if (options === undefined || !kimiStrictLaunch(options, trust)) return undefined;
  if (providerOverride) return { sandbox: options, login: false };
  if (trust === "untrusted" || options.trust === "untrusted") {
    throw new UsageRefusalError("kimi --sandbox-trust untrusted: the launch needs the operator's Kimi login, and an untrusted sandbox " +
      "is granted nothing in the operator's Kimi home. Configure a provider override (CODEMUX_KIMI_PROVIDER_BASE_URL, " +
      "CODEMUX_KIMI_PROVIDER_API_KEY), or use --sandbox-strict with standard trust");
  }
  return { sandbox: options, login: true };
}

/**
 * Codemux grants nothing writable on the operator's `~/.kimi-code` as a
 * whole: its config.toml names hook commands an unsandboxed Kimi runs
 * later. (Scode opens the directory itself for the native binary it
 * knows by name; the npm package form gets no such grant and stopped
 * with EPERM.) A strict launch therefore runs from a private Kimi home,
 * and codemux grants exactly three directories: that home, the
 * operator's `credentials` directory, and the refresh-lock directory
 * beside it
 * (src/kimi-oauth-link.ts). A launch that does not use the login (a
 * provider override, kimiStrictPlan) is granted the home alone. The two
 * shared directories hold token data
 * and lock files only. Kimi's access token lasts 15 minutes and its
 * refresh token rotates, so an access-token-only copy (the Gemini and
 * Qwen strict homes) would stop a longer run and leave the operator's
 * file with a revoked token; the login stays where Kimi's own lock
 * covers it.
 */
/** A shared login directory as granted: the directory itself, inside the
 * Kimi home. A symlink would move the writable grant to its target (a
 * link to `/` would open the whole filesystem), so a redirected one
 * refuses the strict launch (review of 2026-12-11). */
function ownLoginDirectory(source: string, path: string): string {
  const real = realpathSync(path);
  if (real !== join(realpathSync(source), basename(path)) || !lstatSync(real).isDirectory()) {
    throw new UsageRefusalError(`kimi --sandbox-strict: ${path} is not a directory of its own inside the Kimi home ` +
      "(a symlink or another file type); a strict launch grants only that directory, so it is refused");
  }
  return real;
}

function sharedLoginDirectories(source: string, printOnly: boolean): string[] {
  const credentials = resolve(source, "credentials");
  const shared = lstatSync(credentials, { throwIfNoEntry: false }) === undefined ? [] : [ownLoginDirectory(source, credentials)];
  const oauth = printOnly ? resolve(source, KIMI_OAUTH_DIRECTORY) : kimiOperatorOauthDirectory(source);
  if (lstatSync(oauth, { throwIfNoEntry: false }) !== undefined) ownLoginDirectory(source, oauth);
  return [...shared, oauth];
}

export function grantKimiStrictHome(sandbox: SandboxOptions, source: string, home: string, printOnly = false, login = true): void {
  const directories = [...(sandbox.harnessStateDirs ?? []), home, ...(login ? sharedLoginDirectories(source, printOnly) : [])];
  assertNoCallerBlockOverStateDirs(sandbox.blockPaths ?? [], directories);
  sandbox.harnessStateDirs = directories;
}

/** Operator files a strict home receives as private copies. Everything
 * else in the operator's home stays out of reach of the sandbox. */
const STRICT_COPIES = ["AGENTS.md"] as const;

function copyKimiCustomization(source: string, destination: string, isolateSessions = false, strict = false): void {
  writeOwnedSync(join(destination, "config.toml"), readOptional(join(source, "config.toml")), 0o600);
  const mcp = readOptional(join(source, "mcp.json"));
  if (mcp !== "") writeOwnedSync(join(destination, "mcp.json"), mcp, 0o600);
  if (strict) {
    // A link into the operator's home would name a path the sandbox
    // cannot open, and Kimi stops on the first one it writes through
    // (logs, sessions). Regular instruction files are copied instead.
    for (const name of STRICT_COPIES) {
      if (lstatSync(join(source, name), { throwIfNoEntry: false })?.isFile() !== true) continue;
      writeOwnedSync(join(destination, name), readBoundedKimiFile(join(source, name), MAX_CONFIG_BYTES), 0o600);
    }
    return;
  }
  for (const entry of readdirSync(source)) {
    if (OWNED_ENTRIES.has(entry) || (isolateSessions && (entry === "sessions" || entry === "session_index.jsonl"))) continue;
    symlinkSync(resolve(source, entry), join(destination, entry));
  }
}

/** A session-lifetime config mirror keeps native transcripts in its own store.
 * The shared session home owner settles and retains this directory for resume. */
export function populateKimiPolicySessionHome(dir: string, source: string | null, strict = false): void {
  const { brandHome } = populateKimiHermeticSessionHome(dir, source);
  if (source !== null) copyKimiCustomization(source, brandHome, true, strict);
}

/** A strict session turn: grants the session's home and the shared login
 * directories. A session first opened without strict holds links into
 * the operator's home; a strict resume removes them (the links only,
 * never their targets) so Kimi writes inside the private home.
 * The earlier turn's sandboxed child could write the session home, so
 * `.kimi-code` must still be a real directory of this user: a link put in
 * its place would have codemux remove links in another directory, outside
 * the sandbox (review of 2026-12-11, src/own-directory.ts). */
export function openKimiStrictSessionHome(strict: KimiStrictPlan, source: string, dir: string, printOnly: boolean): void {
  if (!printOnly) {
    const brandHome = join(dir, ".kimi-code");
    const what = "the session's private Kimi home";
    const seen = assertOwnDirectory(brandHome, what);
    for (const entry of readdirSync(brandHome)) {
      if (entry === "credentials" || entry === KIMI_OAUTH_DIRECTORY) continue;
      if (!lstatSync(join(brandHome, entry)).isSymbolicLink()) continue;
      assertDirectoryUnchanged(brandHome, seen, what);
      unlinkSync(join(brandHome, entry));
    }
  }
  grantKimiStrictHome(strict.sandbox, source, dir, printOnly, strict.login);
}

/** mcp/config.ts resolves user servers from <KIMI_CODE_HOME>/mcp.json.
 * The shared resolver supplies the executable identity for launch rechecks. */
export function prepareKimiPlaywright(
  request: RunRequest, context: RunContext | undefined, options: Omit<PlaywrightMcpOptions, "enabled">
): void {
  if (!request.enablePlaywrightMcp) return;
  if (!request.sandboxed) throw new Error("--enable-playwright-mcp requires --sandbox");
  // Below medium the entry's command is codemux's tool filter (playwright-code-filter.ts).
  const built = buildPlaywrightSandboxMcp(request.sandboxed, { ...options, enabled: true, autonomy: request.autonomy });
  if (context === undefined) return;
  if (context.printOnly) { context.playwrightMcpCheck = built.check; return; }
  const brandHome = context.kimiHermeticHome?.kimiHome;
  if (brandHome === undefined) throw new Error("kimi private policy home was not prepared before MCP launch");
  if (context.kimiHermeticHome?.printOnly) { context.playwrightMcpCheck = built.check; return; }
  // A session calls this before every turn, in a home its earlier child could write.
  assertOwnDirectory(brandHome, "the private Kimi home");
  const path = join(brandHome, "mcp.json");
  const source = readOptional(path);
  const config = table(source === "" ? {} : JSON.parse(source), "MCP config");
  const servers = table(config.mcpServers, "MCP servers");
  const injected = JSON.parse(built.args[1]!) as { mcpServers: Record<string, Record<string, unknown>> };
  // Below medium the entry also turns the code-execution tools off by name
  // (`disabledTools` of McpServerStdioConfigSchema, kimi 2.3.2 binary
  // strings, read 2026-12-12; playwright-code-tools.ts). Headless Kimi
  // has no approval step, so nothing else would stop the call.
  if (deniesPlaywrightCodeTools(request.autonomy)) {
    for (const entry of Object.values(injected.mcpServers)) entry.disabledTools = [...PLAYWRIGHT_CODE_TOOL_NAMES];
  }
  // The requested Playwright name owns this one slot, as on Claude. All other
  // operator servers and metadata remain present in the private copy.
  writeOwnedSync(path, JSON.stringify({ ...config, mcpServers: { ...servers, ...injected.mcpServers } }) + "\n", 0o600);
  context.playwrightMcpCheck = built.check;
}
