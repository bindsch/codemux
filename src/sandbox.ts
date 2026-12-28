import { realpathSync } from "node:fs";
import { scodeAccountHome } from "./account-home.js";
import { agyLoginPaths, agyTokenGrantable, AGY_FILE_TOKEN } from "./agy-auth.js";
import { nativeLoginPaths } from "./native-login-paths.js";
import { grantsAgyFileToken, grantsLoginStore } from "./sandbox-login-policy.js";
import { claudeLoginPaths } from "./claude-login.js";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import type { AgentId, AutonomyLevel } from "./types.js";
import { UsageRefusalError } from "./validation.js";
import { isCredentialEnvName } from "./credential-env-names.js";
import { assertStrictExecutables, containsPath, hiddenFromLinuxSandbox, needsWrappedExecutableGrant, strictCommandPaths, StrictSandboxRefusalError } from "./sandbox-command.js";
import { installDirectories, namedResourceFiles } from "./sandbox-runtime-grants.js";
import { strictRuntimeGrantArguments } from "./sandbox-runtime-arguments.js";
import { operatorReadOnlyArguments } from "./sandbox-operator-grants.js";
import { assertInstructionBlocksHold, assertNoCallerBlockOverStateDirs } from "./sandbox-block-conflicts.js";
export { assertNoCallerBlockOverStateDirs };
import { playwrightSandboxGrants } from "./playwright-sandbox.js";
import { toolFilterFiles } from "./playwright-code-filter.js";
import { providerNetEnvironment } from "./provider-net-env.js";
// From the format module, which owns the rule, rather than the registry
// barrel: sandbox.ts sits below the session layer and imports only this
// one helper from it.
import { canonicalSandboxBlockPath } from "./session/registry/format.js";

export type ScodeFsMode = "ro" | "rw";
export const SCODE_TRUST_LEVELS = ["trusted", "standard", "untrusted"] as const;
export type ScodeTrustLevel = (typeof SCODE_TRUST_LEVELS)[number];

export interface SandboxOptions {
  /** Adapter identity, preserved independently of resolved executable paths. */
  agentId?: AgentId;
  /** The launch authenticates with a provider override, so it does not use
   * the operator's login and is granted none (sandbox-login-policy.ts). */
  providerOverride?: boolean;
  /** Deny-default filesystem access while retaining detected and explicit grants. */
  strict?: boolean;
  trust?: ScodeTrustLevel;
  fsMode?: ScodeFsMode;
  noNet?: boolean;
  /** `--sandbox-provider-net`: network off, with one way out through a
   * proxy that reaches the provider hosts only (src/provider-net.ts). The
   * request; `netProxy` is its resolution at spawn time. */
  providerNet?: boolean;
  /** The targets a `providerNet` launch may reach, resolved where the
   * adapter's provider override is known (withProviderNetTargets). */
  providerNetTargets?: readonly { host: string; port: number; plain?: boolean }[];
  /** The running proxy of a `providerNet` launch: the loopback port the
   * child uses, and on Linux the Unix socket scode relays it to. */
  netProxy?: { port: number; socketPath?: string };
  loginStore?: boolean;
  noLoginStore?: boolean;
  scrubEnv?: boolean;
  /**
   * Environment names codemux itself injected into the child (the
   * adapter's standing and per-run variables). When scrubbing is on
   * (--sandbox-scrub-env, or scode's untrusted trust preset, which
   * implies --scrub-env) they ride scode's --keep-env exemption, so
   * the scrub strips the ambient environment without stripping the
   * configuration codemux chose -- a credential above all (a provider
   * override's key, or zai's gateway token).
   */
  keepEnv?: readonly string[];
  /**
   * True when the run cannot proceed without that exemption (a
   * credential codemux injected is the run's only one — a provider
   * override's key with the operator's own omitted on purpose, or zai's
   * gateway token): a scode without --keep-env then refuses the launch
   * instead of running it stripped.
   */
  keepEnvRequired?: boolean;
  /** Request scode's per-run scratch accounting (SCODE_ACCOUNT_FILE). */
  accountFile?: string;
  /** Opaque correlation token recorded in the accounting line (SCODE_ACCOUNT_ID). */
  accountId?: string;
  /** Launcher-owned temporary harness state, outside the read-only project. */
  harnessStateDirs?: readonly string[];
  /**
   * Paths scode must make unreachable, read and write, even though the
   * default profile allows them (an operator's harness config directory).
   * Absolute non-NUL paths, emitted as repeated `--block`. A later
   * harnessStateDirs allow can reopen a child of a blocked path — scode
   * emits the block first and the child allow after it, and its final
   * guards re-assert both, so exactly the allowed child stays reachable.
   * A caller-supplied block that overlaps one of the launcher's
   * harnessStateDirs — equal to it, an ancestor of it, or a path inside
   * it, which scode's recursive allow would drop — is refused before
   * that: see assertNoCallerBlockOverStateDirs.
   */
  blockPaths?: readonly string[];
  /** This launch's Playwright socket directory, set when the launch attaches
   * the Playwright MCP server (src/playwright-sandbox.ts). The scode argv
   * then allows it and the browser install directory. */
  playwrightSocketDir?: string;
  /** The launch attaches the Playwright MCP server (`--enable-playwright-mcp`).
   * Below `medium` the server starts behind codemux's tool filter, whose
   * files the scode argv grants read-only where the sandbox hides them
   * (src/playwright-code-filter.ts). */
  playwrightMcp?: boolean;
  /** The operator's configured read-only paths (`sandboxAllowRo`). */
  allowReadOnlyPaths?: readonly string[];
  /** The launch runs without the operator's customization (`--hermetic`,
   * an experiment, a caller-owned harness home): it takes none of the
   * operator's read-only paths, which could hold instruction files. */
  noOperatorGrants?: boolean;
  /** Caller blocks captured before appending launcher isolation blocks. */
  callerBlockPaths?: readonly string[];
  /** Operator stores blocked by --harness-home, distinct from caller policy. */
  harnessHomeBlockedPaths?: readonly string[];
  /** The project instruction files a hermetic launch hides, each also in
   * `blockPaths` (src/hermetic-shadow.ts); checked against the writable grants. */
  instructionBlockPaths?: readonly string[];
}

/** Whether the sandbox denies files by default: `--sandbox-strict`, or the
 * `untrusted` trust preset, which implies it. A launch that needs a
 * directory in such a sandbox must grant it by path. */
export function sandboxIsStrict(options: Pick<SandboxOptions, "strict" | "trust"> | undefined, trust?: ScodeTrustLevel): boolean {
  return options?.strict === true || options?.trust === "untrusted" || trust === "untrusted";
}

export function mapAutonomyToScodeFsMode(autonomy?: AutonomyLevel): ScodeFsMode {
  return autonomy === undefined || autonomy === "read-only" ? "ro" : "rw";
}

export function mapAutonomyToScodeTrust(_autonomy?: AutonomyLevel): ScodeTrustLevel {
  return "standard";
}

/** Whether a sandbox with these options runs without network: the
 * explicit flag, or scode's untrusted preset, which implies --no-net
 * (withKeepEnvExemption's note below; review round 102). */
export function sandboxRestrictsNetwork(
  options?: { trust?: ScodeTrustLevel; noNet?: boolean; providerNet?: boolean }
): boolean {
  return options?.noNet === true || options?.providerNet === true || options?.trust === "untrusted";
}

/** scode blocks the account home wholesale when HOME names a different
 * directory (scode 0.6.6, "A caller may intentionally use a synthetic HOME").
 * A harness installed in the real home then needs the same exact-file grant
 * as one installed in a blocked operator store. */
export function scodeAccountHomeBlock(environment: NodeJS.ProcessEnv, account = scodeAccountHome()): string[] {
  if (account === null) return [];
  let home: string;
  try {
    home = realpathSync(environment.HOME ?? "");
  } catch {
    return [];
  }
  return account !== home ? [account] : [];
}

export function buildScodeCommand(
  command: string[],
  cwd?: string,
  autonomy?: AutonomyLevel,
  options?: SandboxOptions,
  executable = "scode",
  environment: NodeJS.ProcessEnv = process.env,
  allowReadOnlyExecutables = false,
  allowStagedLogin = false,
  supportsNoLoginStore = false,
  platform: NodeJS.Platform = process.platform,
  supportsNoCredentialSync = true
): string[] {
  if (
    command.length === 0 ||
    typeof command[0] !== "string" ||
    command[0].length === 0 ||
    command.some((argument) => typeof argument !== "string" || argument.includes("\0"))
  ) {
    throw new Error("sandbox command must contain non-NUL string arguments");
  }
  // scode added credential synchronization, and this switch, in 0.4.0.
  // An older scode has neither and refuses the unknown option, so the
  // callers that know the version leave it out there (review round 4).
  const scodeCmd = supportsNoCredentialSync ? [executable, "--no-credential-sync"] : [executable];

  if (cwd) {
    scodeCmd.push("-C", cwd);
  }

  const trust = options?.trust ?? mapAutonomyToScodeTrust(autonomy);
  scodeCmd.push("--trust", trust);
  if (options?.strict) scodeCmd.push("--strict");
  const fsMode = trust === "untrusted"
    ? "ro"
    : options?.fsMode ?? mapAutonomyToScodeFsMode(autonomy);
  scodeCmd.push(fsMode === "ro" ? "--ro" : "--rw");
  if (options?.noNet || options?.providerNet || options?.netProxy) {
    scodeCmd.push("--no-net");
  }
  if (options?.netProxy) {
    scodeCmd.push("--net-proxy-port", String(options.netProxy.port));
    if (options.netProxy.socketPath !== undefined) scodeCmd.push("--net-proxy-socket", options.netProxy.socketPath);
  } else if (options?.providerNet) {
    // A preview (--print-sandbox, verify --show-scode) starts no proxy: it
    // shows the shape. A real spawn always attaches one first; if it ever
    // did not, scode refuses the placeholder port and nothing launches.
    scodeCmd.push("--net-proxy-port", "<proxy-port>");
    if (platform === "linux") scodeCmd.push("--net-proxy-socket", "<proxy-socket>");
  }
  if (options?.scrubEnv) {
    scodeCmd.push("--scrub-env");
  }
  if (options?.keepEnv && options.keepEnv.length > 0) {
    scodeCmd.push("--keep-env", options.keepEnv.join(","));
  }
  const blockedPaths = options?.blockPaths ?? [];
  const loginStore = grantsLoginStore({ ...options, trust }, environment);
  if (supportsNoLoginStore) scodeCmd.push(loginStore ? "--login-store" : "--no-login-store");
  const home = environment.HOME || homedir();
  const nativePaths = !loginStore ? []
    : options?.agentId === "agy" ? agyLoginPaths(home, platform)
      : options?.agentId === "claude" ? nativeLoginPaths(home, platform) : [];
  const stagedPaths: string[] = [];
  // agy's file token is agy's own state file, not the Keychain login store:
  // every agy sandbox on the operator login gets that one existing file,
  // read-write, by exact path. A caller's own block over it wins unless
  // the login store was requested, where the conflict is refused below.
  const token = join(home, AGY_FILE_TOKEN);
  const tokenGranted = grantsAgyFileToken({ ...options, trust }, environment);
  // Only a regular file is granted: the allow is recursive (agy-auth.ts).
  if (tokenGranted && (loginStore || !callerBlockCovers(options?.callerBlockPaths ?? blockedPaths, token)) &&
      agyTokenGrantable(token)) nativePaths.push(token);
  // A withheld token is blocked by exact path: a plain run leaves the real
  // ~/.gemini reachable as harness state, so omitting the grant alone would
  // not withhold it (review round 12).
  const withheldToken = options?.agentId === "agy" && !tokenGranted && existsSync(token) &&
    !callerBlockCovers(blockedPaths, token) ? [token] : [];
  if (platform === "darwin" && loginStore && options?.agentId === "claude") {
    const loginPaths = claudeLoginPaths(environment, cwd);
    nativePaths.push(...loginPaths);
    if (allowStagedLogin) stagedPaths.push(...loginPaths.filter((path) =>
      [".credentials.json", ".oauth_refresh.lock.owner"].includes(basename(path))));
  }
  if (nativePaths.length) assertNoCallerBlockOverStateDirs(options?.callerBlockPaths ?? blockedPaths, nativePaths);
  const readOnlyLoginPaths = nativePaths.filter((path) => path.endsWith("/Library/Preferences/com.apple.security.plist"));
  if (readOnlyLoginPaths.length && !allowReadOnlyExecutables) {
    throw new UsageRefusalError("--sandbox-login-store requires scode 0.6.7 or newer for read-only security preferences");
  }
  // A caller may block one bounded staging name without blocking its base.
  for (const path of stagedPaths) {
    const prefix = `${canonicalSandboxBlockPath(path)}.tmp.`;
    for (const blocked of options?.callerBlockPaths ?? blockedPaths) {
      const canonical = canonicalSandboxBlockPath(blocked);
      if (canonical.toLowerCase().startsWith(prefix.toLowerCase()) && /^[0-9a-fA-F]{8}(?:\/|$)/.test(canonical.slice(prefix.length))) {
        throw new UsageRefusalError(`--sandbox-block ${blocked} conflicts with the staged login grant for ${path}`);
      }
    }
  }
  for (const blocked of [...blockedPaths, ...withheldToken]) {
    if (!blocked.startsWith("/") || blocked.includes("\0")) {
      throw new Error("sandbox block path must be an absolute non-NUL path");
    }
    scodeCmd.push("--block", blocked);
  }
  for (const directory of [...(options?.harnessStateDirs ?? []), ...nativePaths]) {
    if (!directory.startsWith("/") || directory.includes("\0")) {
      throw new Error("sandbox harness state directory must be an absolute non-NUL path");
    }
    scodeCmd.push(readOnlyLoginPaths.includes(directory) ? "--allow-ro" : stagedPaths.includes(directory) ? "--allow-staged" : "--allow", directory);
  }

  const grants = [...(options?.harnessStateDirs ?? []), ...nativePaths.filter((path) => !readOnlyLoginPaths.includes(path))];
  const readOnlyGrants: string[] = [...readOnlyLoginPaths];
  // The attached Playwright server's socket and browser directories; a
  // caller block over either is refused there.
  for (const grant of options?.playwrightSocketDir === undefined ? [] : playwrightSandboxGrants(
    options.playwrightSocketDir, environment, options.callerBlockPaths ?? blockedPaths, allowReadOnlyExecutables, platform,
    [...blockedPaths, ...(options.harnessHomeBlockedPaths ?? []), ...scodeAccountHomeBlock(environment)])) {
    (grant.flag === "--allow-ro" ? readOnlyGrants : grants).push(grant.path);
    scodeCmd.push(grant.flag, grant.path);
  }
  // A harness can be installed inside its own operator store. Reopen only
  // the resolved executable files, never their containing config directory,
  // and only read-only. A scode without read-only grants (before 0.6.7,
  // possible on Linux, whose floor is lower) refuses the launch: a writable
  // grant would let the run replace the harness binary the operator runs
  // next outside the sandbox.
  const strict = sandboxIsStrict({ strict: options?.strict, trust });
  if (options?.harnessHomeBlockedPaths?.length || allowReadOnlyExecutables) {
    const stores = [...(options?.harnessHomeBlockedPaths ?? []), ...scodeAccountHomeBlock(environment)].map(canonicalSandboxBlockPath);
    const blocks = blockedPaths.map(canonicalSandboxBlockPath);
    for (const [index, executable] of strictCommandPaths(command).entries()) {
      if (!executable.startsWith("/")) continue;
      const path = canonicalSandboxBlockPath(executable);
      const blockedStore = stores.some((store) => containsPath(store, path));
      // On Linux scode shows the sandbox only the system roots, HOME and the
      // project, at every trust level, and exempts only the leading
      // command. An env-wrapped harness installed anywhere else (a bun or
      // uv prefix beside HOME) would not exist inside the sandbox.
      const wrapped = allowReadOnlyExecutables && (strict || platform === "linux") && index > 0 &&
        needsWrappedExecutableGrant(path, blocks);
      // The leading command gets no exemption on Linux outside strict: an
      // install beside HOME (a bun or npm prefix on another volume) is
      // absent from the sandbox, with the package directory it loads.
      const hidden = allowReadOnlyExecutables && platform === "linux" && !strict && index === 0 &&
        hiddenFromLinuxSandbox(path, [home, cwd]);
      // The install a harness loads code from needs the same wherever the
      // executable itself is: a Node harness's package directory, a Python
      // harness's environment and base interpreter (a uv-managed Python
      // beside HOME, seen live on 2026-12-09 with OpenHands).
      if (allowReadOnlyExecutables && platform === "linux" && !strict) {
        for (const directory of installDirectories(options?.agentId, path)) {
          // Never HOME, a directory that holds it, or the root, as for the strict grants.
          if (directory === "/" || containsPath(directory, canonicalSandboxBlockPath(home))) continue;
          // Nor a directory inside a blocked operator store: only the executable file is reopened there.
          if (stores.some((store) => containsPath(store, directory) || containsPath(directory, store))) continue;
          if (!hiddenFromLinuxSandbox(directory, [home, cwd]) || readOnlyGrants.includes(directory) ||
              blocks.some((block) => containsPath(block, directory) || containsPath(directory, block))) continue;
          readOnlyGrants.push(directory);
          scodeCmd.push("--allow-ro", directory);
        }
      }
      if (!blockedStore && !wrapped && !hidden) continue;
      // Session turns map only StrictSandboxRefusalError to exit 64.
      try {
        assertNoCallerBlockOverStateDirs(options?.callerBlockPaths ?? blockedPaths, [path]);
      } catch (error) {
        // Outside strict, the Linux grant is a convenience: a caller block
        // over the executable stays the caller's decision, as before.
        if (error instanceof UsageRefusalError && !blockedStore && !strict) continue;
        if (error instanceof UsageRefusalError) throw new StrictSandboxRefusalError(error.message);
        throw error;
      }
      if (!allowReadOnlyExecutables) {
        throw new StrictSandboxRefusalError(`the harness executable ${path} is inside a blocked harness home; ` +
          "the sandbox needs scode 0.6.7 or newer to grant it read-only, and codemux never grants it writable");
      }
      if (readOnlyGrants.includes(path)) continue;
      readOnlyGrants.push(path);
      scodeCmd.push("--allow-ro", path);
    }
  }
  // A codemux install beside HOME is as hidden on Linux as a harness
  // install: the resource files a launch names get the same grant (seen
  // live on 2026-12-09: "aider: error: Unable to open config file").
  if (allowReadOnlyExecutables && platform === "linux" && !strict) {
    for (const file of namedResourceFiles(command)) {
      if (!hiddenFromLinuxSandbox(file, [home, cwd]) || readOnlyGrants.includes(file) ||
          blockedPaths.map(canonicalSandboxBlockPath).some((block) => containsPath(block, file))) continue;
      readOnlyGrants.push(file);
      scodeCmd.push("--allow-ro", file);
    }
  }
  // The Playwright tool filter's own files, where the sandbox hides them:
  // under strict, and on Linux for a codemux or runtime install outside
  // HOME, the project and the system roots (src/playwright-code-filter.ts).
  // Without them the filter cannot start and the launch has no browser.
  for (const file of options?.playwrightMcp && allowReadOnlyExecutables && trust !== "untrusted" ? toolFilterFiles() : []) {
    if (readOnlyGrants.includes(file) || !(strict || (platform === "linux" && hiddenFromLinuxSandbox(file, [home, cwd])))) continue;
    readOnlyGrants.push(file);
    scodeCmd.push("--allow-ro", file);
  }
  // The operator's read-only paths. An untrusted launch takes none: its
  // profile denies the operator's own programs on purpose. A launch
  // without the operator's customization never has the list set
  // (noOperatorGrants); under a private HOME the account home also counts
  // as blocked.
  if (trust !== "untrusted") {
    scodeCmd.push(...operatorReadOnlyArguments(options?.allowReadOnlyPaths ?? [],
      [...blockedPaths, ...(options?.harnessHomeBlockedPaths ?? []), ...scodeAccountHomeBlock(environment)],
      environment, allowReadOnlyExecutables, grants, readOnlyGrants));
  }
  if (options?.strict && trust !== "untrusted") {
    const added = strictRuntimeGrantArguments(options, command, environment, cwd, blockedPaths, allowReadOnlyExecutables, grants, readOnlyGrants);
    scodeCmd.push(...added);
  }
  if (strict) assertStrictExecutables(command, blockedPaths, grants, readOnlyGrants);
  // After every writable grant is known: the Playwright socket directory
  // and the strict runtime grants are added above.
  assertInstructionBlocksHold(options?.instructionBlockPaths ?? [], grants);

  scodeCmd.push("--", ...command);

  return scodeCmd;
}

/** Whether an environment name is a credential codemux itself injected:
 * the claude family's gateway token (`ANTHROPIC_AUTH_TOKEN`, zai's fixed
 * gateway above all — injected with no provider override to name it — and
 * claude's override), any provider key (`*_API_KEY`, the codex, kimi,
 * and other override spellings), or a name in the per-harness table of
 * src/credential-env-names.ts, where the rule lives. Under a scrub (--sandbox-scrub-env, or
 * scode's untrusted trust preset implying it) such a name cannot ride
 * the ambient environment (the scrub strips that too), so the
 * exemption is the only way the child keeps its credential — the
 * run cannot proceed without it (round al11's re-review, edges 1).
 * `CLAUDE_SECURESTORAGE_CONFIG_DIR` is not one: it selects which Keychain
 * item Claude reads and carries no secret, so it never makes the
 * exemption required (review round 5). */
export { isCredentialEnvName };

/** Claude's login selector on macOS. Under untrusted trust the login store
 * is never granted, so the selector has nothing to select: it is neither
 * exempted from the scrub nor left in the child's environment. */
export const CLAUDE_LOGIN_SELECTOR_ENV = "CLAUDE_SECURESTORAGE_CONFIG_DIR";

/** The sandbox options with scode's --keep-env exemption attached for the
 * environment codemux itself injected (the adapter's standing and
 * per-run variables): when scrubbing is on those names ride the
 * exemption, so the scrub strips the ambient environment without
 * stripping the configuration codemux deliberately injected. Scrubbing
 * is on when codemux itself asked for it (`scrubEnv`) OR the trust
 * preset implies it (`trust === "untrusted"` — scode 0.6.0's untrusted
 * preset is --strict + --no-net + --scrub-env + --ro, per its --help),
 * so the exemption rides both spellings. Not on any other launch: scode
 * prints "--keep-env has no effect without --scrub-env" on stderr for
 * every run that carries the flag without a scrub (verified on the
 * installed 0.6.0), so the flag rides only where it can act. A scode
 * config file's `scrub_env: true` is invisible to codemux and stays the
 * operator's responsibility (docs/autonomy-and-sandboxing.md). The
 * exemption is REQUIRED — a scode without --keep-env refuses rather
 * than run it stripped — when the caller passed `keepEnvRequired` (a
 * provider override: its key is the run's only credential, the
 * operator's own having been omitted on purpose) OR the injected
 * environment itself carries a credential-shaped name
 * (isCredentialEnvName — zai's gateway token, injected with no override
 * mechanism to mark it). Options with no scrub possible or no injected
 * environment come back unchanged. One rule serves run (launch.ts),
 * tui (index.ts), and session spawns (session/cli.ts). */
export function withKeepEnvExemption(
  sandboxOptions: SandboxOptions,
  injectedEnv: Record<string, string>,
  keepEnvRequired: boolean
): SandboxOptions {
  const scrubbing =
    sandboxOptions.scrubEnv === true || sandboxOptions.trust === "untrusted";
  const names = Object.keys(injectedEnv).filter((name) =>
    sandboxOptions.trust !== "untrusted" || name !== CLAUDE_LOGIN_SELECTOR_ENV);
  if (!scrubbing || names.length === 0) {
    return sandboxOptions;
  }
  return {
    ...sandboxOptions,
    keepEnv: names,
    keepEnvRequired:
      keepEnvRequired ||
      names.some((name) => isCredentialEnvName(name)),
  };
}

/** Whether a caller's block equals or contains `path` (canonical forms). */
function callerBlockCovers(callerBlockPaths: readonly string[], path: string): boolean {
  const canonical = canonicalSandboxBlockPath(path);
  return callerBlockPaths.some((blocked) => containsPath(canonicalSandboxBlockPath(blocked), canonical));
}

/** The ambient SCODE_* scrub every codemux-side scode spawn applies
 * (review round 162, finding 4): scode consumes SCODE_* names itself —
 * scratch accounting's output sink among them — so an ambient variable
 * must never choose where a spawn writes. Real launches have scrubbed
 * here since buildSandboxEnv existed; the diagnostic spawns (the
 * namespace probes) use this directly on `process.env`. The only
 * SCODE_* names in a codemux spawn are the ones codemux sets itself,
 * after this scrub. */
export function withoutAmbientScodeEnv(
  env: Record<string, string>
): Record<string, string> {
  const sanitized = { ...env };
  for (const name of Object.keys(sanitized)) {
    if (name.toUpperCase().startsWith("SCODE_")) {
      delete sanitized[name];
    }
  }
  return sanitized;
}

export function buildSandboxEnv(
  extraEnv: Record<string, string> = {},
  sandboxOptions?: SandboxOptions
): Record<string, string> {
  const sanitized = withoutAmbientScodeEnv(extraEnv);
  if (sandboxOptions?.trust === "untrusted") delete sanitized[CLAUDE_LOGIN_SELECTOR_ENV];
  // The only SCODE_* names codemux sets itself: scratch-accounting opt-ins
  // requested through --sandbox-account / --sandbox-account-id. scode
  // consumes both into private state and never passes them to the sandboxed
  // child, so setting them here does not leak into the harness environment.
  // That is confidentiality, not integrity (see scode): keep the sink
  // outside the sandbox's writable area.
  if (sandboxOptions?.accountFile) {
    sanitized.SCODE_ACCOUNT_FILE = sandboxOptions.accountFile;
  }
  if (sandboxOptions?.accountId) {
    sanitized.SCODE_ACCOUNT_ID = sandboxOptions.accountId;
  }
  // --sandbox-provider-net: the child's only route out is the proxy.
  if (sandboxOptions?.netProxy) Object.assign(sanitized, providerNetEnvironment(sandboxOptions.netProxy.port));
  return sanitized;
}
