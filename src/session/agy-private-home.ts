import { linkAccountKeychain } from "../darwin-keychain-home.js";
import { existsSync, lstatSync, mkdirSync, readlinkSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { AGY_SESSION_HOME_PREFIX, markAgyPrivateHome } from "../adapters/agy-homes.js";
import { AGY_FILE_TOKEN, AGY_NATIVE_PATHS, assertNoForeignAgyToken, agyLoginPaths, ensureAgyLinkParent, linkAgyLogin, mirrorAgyUnifiedSessionMarker } from "../agy-auth.js";
import { UsageRefusalError } from "../validation.js";
import { AGY_LOGIN_MARKER, LEGACY_AGY_LOGIN_MARKERS, migrateLegacyAgyHome, readAgyLoginMarker } from "./agy-legacy-home.js";

export interface AgySessionHomeOptions {
  /** The launch's environment; only HOME is read, to find the operator's login. */
  environment: NodeJS.ProcessEnv;
  cwd?: string;
  /** The platform whose native login paths apply; the host's by default. */
  platform?: NodeJS.Platform;
  /** How long a resume waits for another process's migration of its 2.0.3
   * home (agy-legacy-home.ts); ten seconds by default. */
  legacyMigrationWaitMs?: number;
}

/** Every session is on the operator's sign-in. A home made before 2.3.0
 * with a key in the environment carries the marker `api-key`; it is not
 * resumed (verifyAgySessionPrivateHome). */
export type AgySessionLoginArm = "native";
export type AgySessionLoginSource = AgySessionLoginArm;
export type AgySessionResumeLogin = AgySessionLoginArm;
/** agy uses its own live store; no credential snapshot can become stale. */
export function populateAgySessionPrivateHome(
  dir: string, options: AgySessionHomeOptions
): AgySessionLoginSource {
  markAgyPrivateHome(dir);
  mkdirSync(join(dir, ".gemini", "antigravity-cli"), { recursive: true, mode: 0o700 });
  // Always the operator's sign-in, whatever keys the environment holds
  // (sandbox-login-policy.ts usesOperatorLogin).
  linkAgyLogin(dir, options.environment.HOME || homedir(), options.platform);
  // The child's HOME must resolve a default keychain (darwin-keychain-home.ts).
  linkAccountKeychain(dir, { platform: options.platform });
  writeFileSync(join(dir, AGY_LOGIN_MARKER), "native", { flag: "wx", mode: 0o600 });
  return "native";
}

export function settledAgyHarnessHome(privateHomeDir: string, sessionId: string): string {
  return join(dirname(privateHomeDir), `${AGY_SESSION_HOME_PREFIX}${sessionId}`, ".gemini", "antigravity-cli");
}


export const AGY_API_KEY_SESSION_REFUSAL = "this agy session was created by an earlier codemux on an API key (GEMINI_API_KEY or GOOGLE_API_KEY); " +
  "codemux 2.3.0 and later run agy on its sign-in only and cannot resume it; start a new session";

/** agy saves its file token by writing a new file and renaming it, which
 * replaces the link in the private home (agy 1.6.5 on Linux). The link is
 * put back over that file in one step. The file is never read or used: the
 * child can write it, so it could name another account. */
function relinkRewrittenToken(token: string, destination: string): boolean {
  if (lstatSync(destination, { throwIfNoEntry: false })?.isFile() !== true) return false;
  const link = `${destination}.codemux-${process.pid}-${crypto.randomUUID()}`;
  symlinkSync(token, link);
  try { renameSync(link, destination); }
  catch (error) {
    unlinkSync(link);
    // It became a directory since the check above: refused by the caller.
    if ((error as NodeJS.ErrnoException).code === "EISDIR") return false;
    throw error;
  }
  return true;
}

/** Resume checks filesystem links only; native login status remains agy's.
 * A home written by 2.0.3 (marker `token` or `keychain`) carried private
 * login copies, not links: it is moved to the native links first
 * (agy-legacy-home.ts), then verified like any other home. A link the
 * operator's login gained since the last turn is added, and a file token that agy
 * rewrote is linked again. A link that points elsewhere, or anything else
 * in a link's place, refuses. */
export function verifyAgySessionPrivateHome(
  dir: string, options: AgySessionHomeOptions
): AgySessionResumeLogin {
  let marker = readAgyLoginMarker(dir);
  if (marker === null) throw new UsageRefusalError("the resumed agy private home carries no login marker; session state cannot be verified; start a new session");
  const source = options.environment.HOME || homedir();
  const platform = options.platform ?? process.platform;
  if (LEGACY_AGY_LOGIN_MARKERS.has(marker)) {
    if (!migrateLegacyAgyHome(dir, source, platform, { waitMs: options.legacyMigrationWaitMs ?? 10_000 })) {
      throw new UsageRefusalError(`another codemux process is still moving the resumed agy private home ${dir} to the native login; retry the resume`);
    }
    marker = readAgyLoginMarker(dir) ?? "";
  }
  // A home made before 2.3.0 with a key in the environment: no sign-in
  // link, and a layout this version does not build. It is refused, not
  // converted. The marker is a child-writable file, so it can only refuse
  // a resume here, never widen a grant.
  if (marker === "api-key") throw new UsageRefusalError(AGY_API_KEY_SESSION_REFUSAL);
  if (marker !== "native") {
    throw new UsageRefusalError("the resumed agy private home lacks its recorded authentication configuration (an unknown login marker); start a new session");
  }
  const token = join(source, AGY_FILE_TOKEN);
  // Read once: a sign-in between two reads would skip both the link and the
  // leftover-token check below.
  const operatorHasToken = existsSync(token);
  let removedEmpty: string | null = null;
  for (const path of [...agyLoginPaths(source, platform), ...(operatorHasToken ? [token] : [])]) {
    // relative(), not a slice: HOME may end in a separator.
    const rel = relative(source, path);
    const destination = join(dir, rel);
    // An empty Keychains directory left where the link was is replaced, as
    // at the first launch (linkAgyLogin). rmdir removes nothing else.
    if (rel === AGY_NATIVE_PATHS[0] && lstatSync(destination, { throwIfNoEntry: false })?.isDirectory() === true) {
      // The parents are checked first: a `Library` that became a link
      // would make this the removal of a directory outside the home.
      ensureAgyLinkParent(dir, rel);
      try { rmdirSync(destination); removedEmpty = destination; } catch { /* not empty: refused below */ }
    }
    if (lstatSync(destination, { throwIfNoEntry: false }) === undefined) {
      ensureAgyLinkParent(dir, rel);
      try { symlinkSync(path, destination); }
      catch (error) {
        // A refused resume leaves the home as it was: the empty directory
        // removed above is put back when the link cannot be made.
        if (removedEmpty === destination) { try { mkdirSync(destination, { mode: 0o700 }); } catch { /* reported by the throw below */ } }
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        throw new UsageRefusalError(`the resumed agy login link changed while it was being restored: ${destination}; start a new session`);
      }
      continue;
    }
    let target: string;
    try { target = readlinkSync(destination); }
    catch {
      if (rel === AGY_FILE_TOKEN) {
        // A parent that became a link would put the rename outside the home,
        // on the operator's own token.
        ensureAgyLinkParent(dir, rel);
        if (relinkRewrittenToken(path, destination)) continue;
      }
      throw new UsageRefusalError(`the resumed agy login link was replaced: the private home holds its own file or directory at ${destination}, where the link to ${path} belongs; start a new session`);
    }
    if (target !== path) throw new UsageRefusalError(`the resumed agy login link changed: ${destination}; start a new session`);
  }
  // With no operator token the loop above never looked at the token's place.
  if (!operatorHasToken) assertNoForeignAgyToken(dir, source);
  // A home made before 2.3.2 has no sign-in method file; one the operator
  // gained since the last turn is added like a login link.
  mirrorAgyUnifiedSessionMarker(dir, source);
  return "native";
}
