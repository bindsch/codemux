import { realpathSync } from "node:fs";
import { join } from "node:path";
import { parseKimiConfig } from "../kimi-hermetic.js";
import { KIMI_OAUTH_DIRECTORY } from "../kimi-oauth-link.js";
import { readBoundedKimiFile } from "../kimi-wire-log.js";
import { assertNoCallerBlockOverStateDirs, scodeAccountHomeBlock, type SandboxOptions } from "../sandbox.js";

/**
 * The Kimi login a sandboxed session must reach when scode blocks the
 * account home wholesale.
 *
 * scode 0.6.6 and newer block the whole account home when HOME names another
 * directory (src/sandbox.ts, scodeAccountHomeBlock). Kimi's state under that
 * HOME stays reachable. Its login does not when the brand home's
 * `credentials` is a symlink into the account home's store: the token files
 * and the refresh lock beside them then lie under the blocked directory.
 * The hermetic session check has this shape on every machine (its stand-in
 * operator home links the real credential directory, kimi-isolation-probe.ts),
 * and so does an operator who redirects HOME and links the login.
 *
 * The grants are the credential directory and the refresh-lock directory,
 * each by its resolved path, and only when that path is the blocked account
 * home's own store (`<account home>/.kimi-code/credentials` and the
 * refresh-lock directory beside it). A launch whose HOME is the account home gets none, so its
 * sandbox command is unchanged.
 *
 * Not covered on macOS: a brand home or a private home that itself lies
 * inside the blocked account home. scode 0.7.2 writes no ancestor metadata rules for a
 * read-write `--allow` under a blocked parent, so Kimi's `realpath` and
 * `fs.watch` of such a home fail with EPERM whatever is granted
 * (docs/isolation.md).
 */
export function kimiAccountHomeGrants(
  environment: NodeJS.ProcessEnv,
  brandHome: string,
  blocked: readonly string[] = scodeAccountHomeBlock(environment),
  platform = process.platform
): string[] {
  // The session check's stand-in home. On Linux the sandbox contains only that
  // HOME, so the operator's login is outside it whether it is blocked or not.
  const checked = platform === "linux" ? CHECK_HOME.exec(brandHome)?.[1] : undefined;
  if (blocked.length === 0 && checked === undefined) return [];
  const grants: string[] = [];
  for (const name of ["credentials", KIMI_OAUTH_DIRECTORY]) {
    let path: string;
    // An absent directory needs no grant: nothing can be read through it.
    try { path = realpathSync(join(brandHome, name)); } catch { continue; }
    // Only the account home's own Kimi store is granted. The brand home is
    // writable from inside a sandbox run under this HOME, so a link there
    // can be repointed at any path; a target other than the store (the
    // account home itself, `.ssh`, a keychain directory) gets no grant, and
    // the session then runs without the login.
    if ((blocked.some((home) => path === accountStore(home, name)) || path === checkedStore(checked, name)) && !grants.includes(path)) grants.push(path);
  }
  return grants;
}

/** `<operator brand home>/.codemux-canary/<run>/operator/.kimi-code`, where
 * plantKimiCanary puts the stand-in home on Linux. */
const CHECK_HOME = /^(.+)\/\.codemux-canary\/[^/]+\/operator\/\.kimi-code$/;

/** The store of the brand home the stand-in lies in, only when it is a plain
 * directory there: a sandboxed run under that HOME could have made it a link. */
function checkedStore(brandHome: string | undefined, name: string): string | null {
  // Not a check: realpathSync("") would be the working directory.
  if (brandHome === undefined) return null;
  try {
    const store = join(realpathSync(brandHome), name);
    return realpathSync(store) === store ? store : null;
  } catch { return null; }
}

/** The account home's own store of that name, by its resolved path: an
 * operator may keep `~/.kimi-code/credentials` as a link of their own (a
 * dotfiles directory). Null when the account home has no such store. The
 * account home is blocked from every sandbox, so no sandboxed run can have
 * written this link. */
function accountStore(home: string, name: string): string | null {
  try { return realpathSync(join(home, ".kimi-code", name)); } catch { return null; }
}

/** Whether a Kimi started on this brand home can use the login: its
 * config.toml names an `oauth` credential for a provider, a model or a
 * service. Kimi 2.6.0 authenticates each of these by what config.toml
 * declares for it (`api_key`, `api_key_env` or `oauth`, resolveModelAuthMaterial
 * in its bundle). A `KIMI_API_KEY` or `OPENAI_API_KEY` in the environment
 * counts only where the config names it, and never beside `oauth`, which Kimi
 * refuses as a conflict. So the variable alone does not replace the login:
 * a session on a signed-in home needs the login although it is set. A config
 * that is absent or cannot be read says nothing, and counts as using it. */
export function kimiConfigUsesLogin(brandHome: string): boolean {
  try { return namesOauth(parseKimiConfig(readBoundedKimiFile(join(brandHome, "config.toml"), 1024 * 1024))); }
  catch { return true; }
}

function namesOauth(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(([key, inner]) => key === "oauth" || namesOauth(inner));
}

/** Adds the grants to the options every child of the session inherits;
 * nothing without a sandbox. A caller's own --sandbox-block over one of them
 * is refused, as for every other state directory. */
export function grantKimiSessionLogin(
  options: SandboxOptions | undefined,
  environment: NodeJS.ProcessEnv,
  brandHome: string,
  blocked?: readonly string[]
): void {
  // A launch on a provider override does not use the login.
  if (options === undefined || options.providerOverride === true) return;
  // Nor does a home whose config authenticates by a key alone.
  if (!kimiConfigUsesLogin(brandHome)) return;
  const grants = kimiAccountHomeGrants(environment, brandHome, blocked)
    .filter((path) => !(options.harnessStateDirs ?? []).includes(path));
  if (grants.length === 0) return;
  assertNoCallerBlockOverStateDirs(options.callerBlockPaths ?? options.blockPaths ?? [], grants);
  options.harnessStateDirs = [...(options.harnessStateDirs ?? []), ...grants];
}
