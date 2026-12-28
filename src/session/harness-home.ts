import { linkAccountKeychain } from "../darwin-keychain-home.js";
import { linkSync, readdirSync, readlinkSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { AGENT_IDS, type AgentId } from "../types.js";
import type { SessionPrivateHome } from "./private-home-types.js";
import { settledPrivateHomePath } from "./private-home-key.js";
import { copyClaudeCredentialMirror, isClaudeCredentialMirror } from "../claude-credential-mirror.js";
import { claudeLoginDirectory, claudeSecureStorageEnv } from "../claude-login.js";
import { isQwenAccessOnlyLogin, qwenLoginPath, writeQwenAccessOnlyLogin } from "../qwen-access-login.js";
import { AGY_FILE_TOKEN, linkAgyLogin, withdrawAgyLogin } from "../agy-auth.js";
import { isLoginEntry, openLoginParents, recordLogin, withdrawLogin, withdrawRecordedLogins, type LoginEntryKind } from "../home-login-withdraw.js";
import { copyKimiAuthState, registerKimiPrivateHome } from "../kimi-auth-state.js";
import { linkKimiOauthDirectory, KIMI_OAUTH_DIRECTORY } from "../kimi-oauth-link.js";
import { seedKimiCallerConfig } from "./kimi-caller-config.js";
import { checkedPath, info, owned, present, privateDirectory, refuse, validateHarnessHome } from "./harness-home-paths.js";
import type { HomeEnvironment } from "./caller-home-key.js";

export { validateHarnessHome } from "./harness-home-paths.js";
export { callerHarnessHomeApiKeyAuth, callerHarnessHomeAuthEnvironment, callerHarnessHomeLogin } from "./caller-home-key.js";

/** No symlink fallback: the sandbox must never reopen the real login path. */
export function linkHarnessLogin(source: string, destination: string, required: boolean): void {
  const original = info(source);
  const linked = info(destination);
  if (original === null) {
    if (required || linked !== null) refuse("needs the real credential file; the missing file cannot be reused");
    return;
  }
  checkedPath(dirname(source));
  privateDirectory(dirname(destination));
  if (!original.isFile() || !owned(original)) refuse("login must be an owned regular file without symlinks");
  if (linked !== null) {
    if (!linked.isFile() || !owned(linked) || linked.dev !== original.dev || linked.ino !== original.ino) {
      refuse("login link changed; remove the stale private login before launching again");
    }
  } else {
    try { linkSync(source, destination); }
    catch { refuse("cannot hard-link the login; use a directory on the login filesystem"); }
  }
  const after = info(source);
  const target = info(destination);
  if (after === null || target === null || !after.isFile() || !target.isFile() || !owned(after) || !owned(target)
      || after.dev !== original.dev || after.ino !== original.ino || target.dev !== original.dev || target.ino !== original.ino) {
    refuse("login changed while linking; retry after restoring the file login");
  }
}

export interface CallerHarnessHome extends SessionPrivateHome {
  readonly callerOwned: true;
  readonly environment: Record<string, string>;
  /** Native file/config redirects removed inside the sandbox's env command. */
  readonly environmentOmissions?: readonly string[];
  /** Revalidate the directory and login immediately before each child launch. */
  verify(): void;
}

export function isCallerHarnessHome(home: object | null | undefined): home is CallerHarnessHome {
  return home != null && "callerOwned" in home && home.callerOwned === true;
}

export function recordedHarnessHome(home: SessionPrivateHome, sessionId: string): string {
  return isCallerHarnessHome(home) ? home.dir : settledPrivateHomePath(home.dir, sessionId);
}

export function callerHarnessHomeEnvAssignments(home: CallerHarnessHome): string[] {
  return [
    ...(home.environmentOmissions ?? []).flatMap((name) => ["-u", name]),
    ...Object.entries(home.environment).map(([name, value]) => `${name}=${value}`),
  ];
}

type HomeAgent = AgentId;
type Login = { source: string; destination: string; required: boolean };
/** An access-token-only login codemux rebuilds from `source` on every launch. */
type Mirror = { source: string; directory: string; write: (source: string, directory: string) => void;
  /** Whether a file's text is one `write` made. */
  wrote: (text: string) => boolean };
type Recipe = {
  environment: Record<string, string>; omissions?: readonly string[]; logins: Login[];
  needsKey?: boolean; flags?: Record<string, string>;
  /** Why the agent requires a provider override; unset when it does not. */
  needsOverride?: string;
  mirrors?: Mirror[];
  /** A dedicated credential directory shared by a directory symlink (kimi). */
  sharedStore?: { source: string; destination: string };
};

const MIXED_STORE = "its native login store also contains settings";

function redirectedRoot(env: HomeEnvironment, name: string, fallback: string, cwd: string): string {
  const value = env[name];
  if (!value) return fallback;
  if (value.includes("\0")) refuse(`${name} must not contain NUL bytes`);
  return resolve(cwd, value);
}

/** Source roots are captured before a child changes HOME. No credential contents are read. */
function homeRecipe(agent: HomeAgent, dir: string, source: string, env: HomeEnvironment, cwd: string, inspectLogin: boolean): Recipe {
  const root = (name: string, fallback: string): string => redirectedRoot(env, name, fallback, cwd);
  const login = (from: string, to: string, required = true): Login => ({ source: from, destination: to, required });
  const same = (base: string, target: string, names: readonly string[]): Login[] =>
    names.map((name, index) => login(join(base, name), join(target, name), index === 0));
  switch (agent) {
    // Configuration stays private; macOS Claude keeps its native login namespace.
    case "claude":
    case "zai":
      return { environment: { CLAUDE_CONFIG_DIR: dir,
        ...(agent === "claude" && process.platform !== "darwin" ? { CLAUDE_SECURESTORAGE_CONFIG_DIR: dir } : {}) }, logins: [],
        mirrors: agent === "zai" || process.platform === "darwin" ? [] : [{ source: join(source, ".credentials.json"), directory: dir,
          write: (from, to) => copyClaudeCredentialMirror(to, from, "--harness-home session"), wrote: isClaudeCredentialMirror }] };
    // Codex 0.166.0 bin/codex: "CODEX_HOME", "auth.json", 'cli_auth_credentials_store = "file"'.
    case "codex":
      return { environment: { CODEX_HOME: join(dir, ".codex") }, logins: same(source, join(dir, ".codex"), ["auth.json"]) };
    // Agy 1.5.3 .local/bin/agy: "os.UserHomeDir", "~/.gemini/antigravity-cli/settings.json",
    // "Added support for GEMINI_API_KEY". No portable OAuth filename is established.
    case "agy": return { environment: {}, logins: [] };
    // Aider 0.86.2 aider/main.py:370,476: 'Path.home() / ".aider" / "oauth-keys.env"', 'Path.home() / conf_fname'.
    case "aider": return { environment: {}, logins: same(join(source, ".aider"), join(dir, ".aider"), ["oauth-keys.env"]) };
    // Copilot 1.0.85 app.js:189,3379,3439: "COPILOT_HOME", "config.json", "COPILOT_GITHUB_TOKEN".
    // config.json also defines hooks; it is not an auth-only store.
    case "copilot": return { environment: { COPILOT_HOME: join(dir, ".copilot") }, logins: [], needsOverride: MIXED_STORE };
    // Cursor 2026.11.05-86047df index.js:414: "CURSOR_CONFIG_DIR", "XDG_CONFIG_HOME", "auth.json".
    // The Darwin credential backend uses HOME independently of CURSOR_CONFIG_DIR.
    case "cursor": {
      const from = process.platform === "darwin" ? join(source, ".cursor")
        : join(root("XDG_CONFIG_HOME", join(source, ".config")), "cursor");
      const to = process.platform === "darwin" ? join(dir, ".cursor") : join(dir, ".config", "cursor");
      return { environment: { CURSOR_CONFIG_DIR: join(dir, ".cursor") }, logins: same(from, to, ["auth.json"]) };
    }
    // Droid 0.221.0 .local/bin/droid: "FACTORY_HOME_OVERRIDE", ".factory", "auth.json", "settings.json".
    case "droid": return { environment: { FACTORY_HOME_OVERRIDE: dir },
      logins: same(join(root("FACTORY_HOME_OVERRIDE", source), ".factory"), join(dir, ".factory"), ["auth.json"]) };
    // Gemini 0.60.0 bundle/chunk-VCAJDPDX.js:251982-251990,253147: "GEMINI_CLI_HOME", "google_accounts.json", "oauth_creds.json".
    case "gemini": return { environment: { GEMINI_CLI_HOME: dir },
      omissions: ["GEMINI_CLI_SYSTEM_SETTINGS_PATH", "GEMINI_CLI_SYSTEM_DEFAULTS_PATH"],
      logins: same(join(root("GEMINI_CLI_HOME", source), ".gemini"), join(dir, ".gemini"), ["oauth_creds.json", "google_accounts.json"]) };
    // Goose 1.50.1 crates/goose/src/config/paths.rs: "GOOSE_PATH_ROOT", "Config"; .local/bin/goose: "secrets.yaml".
    // GOOSE_PATH_ROOT selects root/config directly, without the XDG brand suffix. No login is
    // linked: the installed binary does not establish that secrets.yaml is rewritten in place,
    // so the hermetic run's rule applies (adapters/goose.ts): the provider override is the credential.
    case "goose":
      return { environment: { GOOSE_PATH_ROOT: dir, XDG_CONFIG_HOME: join(dir, "config"),
        XDG_DATA_HOME: join(dir, "share"), XDG_CACHE_HOME: join(dir, "cache") },
        omissions: ["GOOSE_CONFIG_DIR", "GOOSE_CONFIG_FILE", "GOOSE_DATA_DIR", "GOOSE_CACHE_DIR", "GOOSE_STATE_DIR"],
        // Goose 1.50.1 .local/bin/goose: "GOOSE_DISABLE_KEYRING=true" selects "File-based Storage".
        flags: { GOOSE_DISABLE_KEYRING: "true" }, logins: [],
        needsOverride: "the installed binary does not establish that secrets.yaml is rewritten in place" };
    // Cline cli-v3.0.74 shared/src/storage/paths.ts:91-166,431-452: HOME, CLINE_DIR, and the
    // CLINE_*_PATH and CLINE_*_DATA_DIR overrides. Its provider settings file stores API keys
    // beside settings, so it follows the copilot rule: the provider override is the credential.
    case "cline": return { environment: { CLINE_DIR: join(dir, ".cline") },
      omissions: ["CLINE_DATA_DIR", "CLINE_SESSION_DATA_DIR", "CLINE_PROVIDER_SETTINGS_PATH",
        "CLINE_GLOBAL_SETTINGS_PATH", "CLINE_MCP_SETTINGS_PATH"], logins: [],
      needsOverride: "its provider settings file stores API keys beside settings" };
    // Kimi 2.5.2 .kimi-code/bin/kimi:644187-644189: "KIMI_CODE_HOME", "credentials", "FileTokenStorage".
    // Kimi replaces token files by rename, so a hard link would strand a rotated token in the
    // caller home. The hermetic home's mechanism applies instead (kimi-hermetic.ts:351): one
    // directory symlink to the dedicated store, which the sandbox grants by name.
    case "kimi": {
      const from = kimiCredentialStore(source, env, cwd);
      if (inspectLogin) {
        if (info(from) !== null) checkedPath(from);
        if (info(from) === null || readdirSync(from).length === 0) refuse("needs a nonempty dedicated credential store for 'kimi'");
      }
      return { environment: { KIMI_CODE_HOME: join(dir, ".kimi-code") }, logins: [],
        sharedStore: { source: from, destination: join(dir, ".kimi-code", "credentials") } };
    }
    // OpenCode 1.19.5 .opencode/bin/opencode: "OPENCODE_CONFIG_DIR??", "XDG_DATA_HOME", 'join(de.data,"auth.json")'.
    case "opencode": return { environment: { OPENCODE_CONFIG_DIR: join(dir, ".config", "opencode") },
      omissions: ["OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "OPENCODE_AUTH_CONTENT"],
      logins: same(join(root("XDG_DATA_HOME", join(source, ".local", "share")), "opencode"),
        join(dir, ".local", "share", "opencode"), ["auth.json"]) };
    // OpenHands 1.16.0 openhands_cli/locations.py:9-21 and stores/cli_settings.py:61-63:
    // "OPENHANDS_PERSISTENCE_DIR", "OPENHANDS_CONVERSATIONS_DIR", "PERSISTENCE_DIR".
    // stores/agent_store.py:473-475: 'context={"expose_secrets": True}' mixes settings and secrets.
    case "openhands": return { environment: { OPENHANDS_PERSISTENCE_DIR: join(dir, ".openhands"),
      OPENHANDS_CONVERSATIONS_DIR: join(dir, ".openhands", "conversations"), PERSISTENCE_DIR: join(dir, ".openhands") },
      logins: [], needsOverride: MIXED_STORE };
    // Pi 0.85.1 dist/config.js:405,421-442: "PI_CODING_AGENT_DIR", "auth.json", "settings.json".
    case "pi": return { environment: { PI_CODING_AGENT_DIR: join(dir, ".pi", "agent") },
      logins: same(root("PI_CODING_AGENT_DIR", join(source, ".pi", "agent")), join(dir, ".pi", "agent"), ["auth.json"]) };
    // Qwen 0.24.0 chunks/chunk-ZYDMQCQP.js:500-541,820,918-922: "QWEN_HOME", "QWEN_RUNTIME_DIR",
    // "oauth_creds.json"; sibling skills use HOME. google_accounts.json has a path getter and no reader.
    // Qwen renames oauth_creds.json on refresh, so only its access fields ride in (qwen-access-login.ts).
    case "qwen": return { environment: { QWEN_HOME: join(dir, ".qwen"), QWEN_RUNTIME_DIR: join(dir, ".qwen", "runtime") },
      omissions: ["QWEN_CODE_SYSTEM_SETTINGS_PATH", "QWEN_CODE_SYSTEM_DEFAULTS_PATH"], logins: [],
      mirrors: [{ source: qwenLoginPath(root("QWEN_HOME", join(source, ".qwen"))), directory: join(dir, ".qwen"),
        write: (from, to) => writeQwenAccessOnlyLogin(from, to), wrote: isQwenAccessOnlyLogin }] };
  }
}

/** Roots every caller home sets, whatever the agent. */
const CALLER_HOME_ROOTS = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"];

/** Every name a caller home sets or clears in the child's environment:
 * the shared roots, the agent's own redirects, its cleared redirects,
 * and its flags. Paths are placeholders; no file is read or created. */
export function callerHarnessHomeEnvNames(agent: AgentId): readonly string[] {
  const recipe = homeRecipe(agent, "/", "/", {}, "/", false);
  return [...new Set([...CALLER_HOME_ROOTS, ...Object.keys(recipe.environment), ...(recipe.omissions ?? []),
    ...Object.keys(recipe.flags ?? {})])];
}

/** A --pass-env name the caller home sets or clears would be replaced
 * without notice, so it is refused, as `check --session` refuses its own. */
export function assertHarnessHomePassEnv(agent: AgentId, passthroughEnv: readonly string[]): void {
  const owned = callerHarnessHomeEnvNames(agent);
  const conflicts = passthroughEnv.filter((name) => owned.includes(name));
  if (conflicts.length > 0) {
    refuse(`sets or clears ${conflicts.join(", ")} for '${agent}'; remove ${conflicts.length === 1 ? "it" : "them"} from --pass-env`);
  }
}

/** Directories a caller home shares by symlink, which the sandbox must grant
 * by name. With `optionalIn` (the caller home of a launch whose login is
 * optional) they are granted only where that home links them. */
export function callerHarnessHomeSharedLogins(agent: AgentId, sourceHome: string, env: HomeEnvironment,
  cwd: string, apiKeyAuth: boolean, optionalIn?: string): string[] {
  if (agent !== "kimi" || apiKeyAuth) return [];
  const store = kimiCredentialStore(sourceHome, env, cwd);
  if (optionalIn !== undefined && !linksStore(optionalIn, { source: store, destination: join(optionalIn, ".kimi-code", "credentials") })) return [];
  // Kimi's refresh-lock directory rides beside the token store: a home that
  // can rotate the token must be able to take the lock (kimi-oauth-link.ts).
  return [store, join(dirname(store), KIMI_OAUTH_DIRECTORY)];
}

/** The dedicated kimi store a caller home shares; the sandbox grants exactly this path. */
export function kimiCredentialStore(sourceHome: string, env: HomeEnvironment, cwd: string): string {
  return join(redirectedRoot(env, "KIMI_CODE_HOME", join(sourceHome, ".kimi-code"), cwd), "credentials");
}

/** Whether a launch whose login is optional links the store: the store holds
 * a login it can link, and the place is free or codemux linked it before.
 * A store or place that cannot be examined is not linked. */
function linksStore(dir: string, store: NonNullable<Recipe["sharedStore"]>): boolean {
  try {
    if (info(store.source)?.isDirectory() !== true || checkedPath(store.source) === "" || readdirSync(store.source).length === 0) return false;
    return info(store.destination) === null || isLoginEntry(dir, relative(dir, store.destination), store.source);
  } catch { return false; }
}

function verifySharedStore(store: NonNullable<Recipe["sharedStore"]>): void {
  const stat = info(store.source);
  if (stat === null || !stat.isDirectory() || !owned(stat)) refuse("dedicated credential store was removed before launch");
  checkedPath(store.source);
  privateDirectory(dirname(store.destination));
  const linked = info(store.destination);
  if (linked === null) symlinkSync(store.source, store.destination, "dir");
  else if (!linked.isSymbolicLink() || readlinkSync(store.destination) !== store.source) {
    refuse(`credential store link changed; remove ${store.destination} before launching again`);
  }
}

function writeMirror(mirror: Mirror): void {
  if (info(mirror.source) === null) refuse("needs the real credential file; the missing file cannot be reused");
  privateDirectory(mirror.directory);
  mirror.write(mirror.source, mirror.directory);
}

const mirrorPath = (mirror: Mirror): string => join(mirror.directory, basename(mirror.source));

/** Takes one agent's login out of the home (home-login-withdraw.ts). */
function withdrawLogins(agent: AgentId, dir: string, sourceHome: string, recipe: Recipe): void {
  if (agent === "agy") withdrawAgyLogin(dir, sourceHome, "caller");
  if (recipe.sharedStore) {
    const { source, destination } = recipe.sharedStore;
    withdrawLogin(dir, relative(dir, destination), source, "symlink");
    withdrawLogin(dir, relative(dir, join(dirname(destination), KIMI_OAUTH_DIRECTORY)), join(dirname(source), KIMI_OAUTH_DIRECTORY), "symlink");
  }
  for (const mirror of recipe.mirrors ?? []) withdrawLogin(dir, relative(dir, mirrorPath(mirror)), mirror.source, "copy", mirror.wrote);
  for (const login of recipe.logins) withdrawLogin(dir, relative(dir, login.destination), login.source, "hardlink");
}

/** Where the operator's login of `agent` starts: the `sourceHome` of its recipe. */
function operatorSource(agent: AgentId, env: HomeEnvironment, cwd: string): string {
  const home = env.HOME || homedir();
  if (agent === "claude" || agent === "zai") return claudeLoginDirectory({ ...env, HOME: home });
  return agent === "codex" ? redirectedRoot(env, "CODEX_HOME", join(home, ".codex"), cwd) : home;
}

/** A launch that does not use the operator's login, in a home that an
 * earlier launch put one into. The directory is not bound to one agent, so
 * the logins of every agent are taken out: the links and copies that codemux
 * recorded are removed, and the next launch with the login makes them again.
 * Any other entry stays, and refuses the launch when it is, or can be, an
 * operator's login. A key in the environment alone removes nothing: only an
 * override says that the session is to be kept from the login. */
function withdrawEveryLogin(agent: AgentId, dir: string, sourceHome: string, env: HomeEnvironment, cwd: string): void {
  for (const id of [agent, ...AGENT_IDS.filter((other) => other !== agent)]) {
    const source = id === agent ? sourceHome : operatorSource(id, env, cwd);
    withdrawLogins(id, dir, source, homeRecipe(id, dir, source, env, cwd, false));
  }
  withdrawRecordedLogins(dir);
}

/** The environment in which `agent` reads its own configuration when it runs
 * in the caller home `dir`: the home's directories in place of the
 * operator's, and without the variables that name a file outside it. */
export function callerHarnessHomeConfigEnvironment(agent: AgentId, dir: string, env: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
  const recipe = homeRecipe(agent, dir, operatorSource(agent, env, cwd), env, cwd, false);
  return { ...env, HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: join(dir, ".config"), XDG_DATA_HOME: join(dir, ".local", "share"),
    XDG_STATE_HOME: join(dir, ".local", "state"), XDG_CACHE_HOME: join(dir, ".cache"), ...recipe.environment,
    ...Object.fromEntries((recipe.omissions ?? []).map((name) => [name, undefined])) };
}

/** Caller homes never settle to a session key and never belong to cleanup. */
export function openCallerHarnessHome(input: {
  agent: AgentId; dir: string; cwd: string; blockedPaths: readonly string[];
  sourceHome: string; apiKeyAuth: boolean; resumed?: boolean; printOnly?: boolean;
  sourceEnv?: HomeEnvironment;
  providerOverride?: boolean;
  /** A key is set that the harness may or may not use (caller-home-key.ts):
   * the login is linked where there is one and its place is free. The
   * launch is not refused when it is missing or cannot be linked, nor for an
   * entry of the caller's own. */
  loginOptional?: boolean;
}): CallerHarnessHome {
  const dir = validateHarnessHome(input.dir, input.cwd, input.blockedPaths);
  const sourceEnv = { ...(input.sourceEnv ?? process.env) };
  // Z.AI authenticates with its own key and never uses an operator's login.
  const replaced = input.providerOverride === true || input.agent === "zai";
  const optional = input.loginOptional === true;
  const apiKeyAuth = input.apiKeyAuth || replaced;
  const recipe = homeRecipe(input.agent, dir, input.sourceHome, sourceEnv, input.cwd, !apiKeyAuth && !optional && !input.printOnly);
  if (recipe.needsOverride && !input.providerOverride) {
    refuse(`for '${input.agent}' requires a provider override; ${recipe.needsOverride}`);
  }
  if (recipe.needsKey && !apiKeyAuth) {
    refuse(`for '${input.agent}' requires provider/token authentication; no dedicated portable login file is available`);
  }
  const environment: Record<string, string> = {
    HOME: dir,
    USERPROFILE: dir, XDG_CONFIG_HOME: join(dir, ".config"), XDG_DATA_HOME: join(dir, ".local", "share"),
    XDG_STATE_HOME: join(dir, ".local", "state"), XDG_CACHE_HOME: join(dir, ".cache"),
    ...recipe.environment,
  };
  const directories = Object.values(environment);
  if (process.platform === "darwin" && input.agent === "claude") {
    // Claude resolves native storage and the empty override against the real HOME.
    environment.HOME = sourceEnv.HOME || process.env.HOME || dir;
    environment.USERPROFILE = sourceEnv.USERPROFILE || environment.HOME;
    if (!input.providerOverride) Object.assign(environment, claudeSecureStorageEnv(sourceEnv));
  }
  Object.assign(environment, recipe.flags);
  let prepared = false;
  let noticed = false;
  /** Leaves an optional login out: an entry codemux made for it is removed
   * where that is safe, and the session starts either way. */
  const leaveOut = (path: string, source: string, kind: LoginEntryKind, error: unknown, isCopy?: (text: string) => boolean): void => {
    const text = (value: unknown): string => value instanceof Error ? value.message : String(value);
    let stays = "";
    try { withdrawLogin(dir, relative(dir, path), source, kind, isCopy); }
    catch { stays = `; what an earlier launch put at ${path} stays there`; }
    if (!noticed) console.error(`codemux: ${input.agent}'s login was not put into ${dir}, so the session has only the key in the environment${stays}: ${text(error)}`);
    noticed = true;
  };
  /** Puts a login at `path`. An optional one is put there when there is one
   * and the place is free or holds codemux's own entry. One that cannot be
   * examined or put there (no access, another filesystem, an expired token, a
   * login that is gone) is reported once and left out. A hard link whose
   * login the operator has replaced refuses the launch all the same. */
  const place = (path: string, source: string, make: () => void, copy?: Mirror): void => {
    const name = relative(dir, path);
    openLoginParents(dir, name);
    if (!optional) return recordLogin(dir, name, make, copy !== undefined);
    try {
      if (info(path) === null ? info(source) === null : !isLoginEntry(dir, name, source, copy?.wrote)) return;
      recordLogin(dir, name, make, copy !== undefined);
    } catch (error) {
      if (copy === undefined && present(path) && present(source)) throw error;
      leaveOut(path, source, copy === undefined ? "hardlink" : "copy", error, copy?.wrote);
    }
  };
  const verify = (): void => {
    validateHarnessHome(dir, input.cwd, input.blockedPaths);
    if (input.printOnly) return;
    if (prepared && info(dir) === null) refuse("was removed before launch; restore the caller directory");
    privateDirectory(dir);
    for (const path of directories) privateDirectory(path);
    if (!apiKeyAuth) {
      // An API-key session never links the native login: the caller's own
      // files at those paths, and a login an earlier session linked, stay.
      // Under a provider override they are withdrawn (withdrawEveryLogin).
      if (input.agent === "agy") {
        recordLogin(dir, AGY_FILE_TOKEN, () => linkAgyLogin(dir, input.sourceHome, process.platform, "caller"));
      }
      const { sharedStore } = recipe;
      if (sharedStore) openLoginParents(dir, relative(dir, sharedStore.destination));
      if (sharedStore && optional && !linksStore(dir, sharedStore)) {
        // The store is gone or empty: the links an earlier launch made go too.
        const { source, destination } = sharedStore;
        if (isLoginEntry(dir, relative(dir, destination), source)) {
          leaveOut(destination, source, "symlink", "the operator's credential store is missing, empty, or cannot be read");
          leaveOut(join(dirname(destination), KIMI_OAUTH_DIRECTORY), join(dirname(source), KIMI_OAUTH_DIRECTORY), "symlink", "");
        }
      } else if (sharedStore) {
        recordLogin(dir, relative(dir, sharedStore.destination), () => verifySharedStore(sharedStore));
        // The brand home as configured, never the store's resolved parent:
        // `credentials` may itself be a symlink to another directory.
        const operator = dirname(sharedStore.source), brand = dirname(sharedStore.destination);
        recordLogin(dir, relative(dir, join(brand, KIMI_OAUTH_DIRECTORY)), () => linkKimiOauthDirectory(operator, brand));
        // Held for the process lifetime: the exit write-back resolves the
        // operator home through this registration.
        registerKimiPrivateHome(brand, operator);
        copyKimiAuthState(operator, brand);
        // The signed-in provider and its models, when the caller wrote no config.
        seedKimiCallerConfig(operator, brand);
      }
      for (const mirror of recipe.mirrors ?? []) {
        place(mirrorPath(mirror), mirror.source, () => writeMirror(mirror), mirror);
      }
      for (const login of recipe.logins) {
        place(login.destination, login.source, () => linkHarnessLogin(login.source, login.destination, login.required));
      }
    } else if (replaced) withdrawEveryLogin(input.agent, dir, input.sourceHome, sourceEnv, input.cwd);
    // After agy's own link: the child's HOME must resolve a default keychain.
    linkAccountKeychain(environment.HOME!);
    prepared = true;
  };
  verify();
  return {
    dir, callerOwned: true, environment, environmentOmissions: recipe.omissions, resumed: input.resumed === true, settled: true,
    blockedPaths: input.blockedPaths, verify,
    settle: () => {},
    remove: () => false,
  };
}
