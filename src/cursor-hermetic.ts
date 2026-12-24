/**
 * A private HOME for hermetic Cursor runs (cursor-agent 2026.12.10).
 *
 * Cursor reads every user-level channel below the home directory: rules,
 * commands, skills, agents, plugins, hooks.json and mcp.json under
 * `~/.cursor`, plus the skills of `~/.claude`, `~/.codex`, `~/.grok` and
 * `~/.agents` (index.js: `homedir(), ".cursor", "mcp.json"`, the skill
 * table `[".cursor","skills"], [".claude","skills"], [".codex","skills"],
 * [".grok","skills"], [".agents","skills"]`). No flag turns them off, so a
 * hermetic run gets a fresh directory as HOME, and `CURSOR_CONFIG_DIR` and
 * `CURSOR_DATA_DIR` name the `.cursor` directory inside it
 * (cursor-config/dist/paths.js reads both before the home directory).
 *
 * The login cannot be linked into that home. On macOS the file store is
 * `homedir()/.cursor/auth.json`, and Cursor replaces the file on every
 * write (utils/dist/private-file.js: a temporary file, then rename), so a
 * hard link or a symbolic link would be replaced by a private copy. The
 * run receives the saved session token in `CURSOR_AUTH_TOKEN` instead,
 * with `AGENT_CLI_CREDENTIAL_STORE=memory`:
 *
 * - The token rides the child's environment only. It is never written to
 *   a file, to argv, or to any output.
 * - A run that was given a token holds it in memory, and Cursor renews a
 *   given token only through an API key (auth-refresh.ts `Y`: the renewal
 *   returns null without one). The saved login is therefore never
 *   rotated by a hermetic run, and the real `auth.json` is never written.
 * - A token that ends within ten minutes is refused before launch, so a
 *   run never starts with a login about to lapse.
 *
 * `CURSOR_API_KEY`, when the operator passes one, replaces the token.
 */

import { linkAccountKeychain } from "./darwin-keychain-home.js";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { prepareRunDirParent } from "./hermetic-home.js";
import { trackPrivateDir, untrackPrivateDir } from "./private-dir-signals.js";
import { runDirectoryPrefix } from "./run-directory-owner.js";
import { registerRunSecret } from "./run-secrets.js";
import { recordTrustedParent, removeUnderTrustedParentOrThrow, reportingHook } from "./safe-remove.js";
import { UsageRefusalError } from "./validation.js";

export interface CursorHermeticHome {
  /** The private HOME; Cursor's state root is `.cursor` inside it. */
  home: string;
  /** A print-only preview: the launch reads no login for it. */
  preview?: boolean;
  finalize: () => void;
}

export const CURSOR_AUTH_TOKEN_ENV = "CURSOR_AUTH_TOKEN";
export const CURSOR_CREDENTIAL_STORE_ENV = "AGENT_CLI_CREDENTIAL_STORE";
const PARENT = ".codemux-hermetic";
/** A saved login this close to its end is refused. */
export const CURSOR_TOKEN_MIN_LIFETIME_MS = 10 * 60 * 1000;

/** The state root inside a private home. */
export function cursorPrivateStateRoot(home: string): string {
  return join(home, ".cursor");
}

/** The placeholder a static preview prints; it names no real directory. */
export function cursorPreviewHome(realCursorDir: string): string {
  return join(realCursorDir, PARENT, "unprepared");
}

/** A fresh private home under the real `~/.cursor`, which scode treats as
 * harness state on every platform, so the sandbox can write it. */
export function createCursorHermeticHome(realCursorDir: string, printOnly = false): CursorHermeticHome {
  if (printOnly) return { home: join(realCursorDir, PARENT, "preview"), preview: true, finalize: () => {} };
  const parent = prepareRunDirParent(realCursorDir, PARENT);
  const parentRecord = recordTrustedParent(parent);
  const home = mkdtempSync(join(parent, runDirectoryPrefix()));
  chmodSync(home, 0o700);
  let finalized = false;
  const finalize = (): void => {
    if (finalized) return;
    removeUnderTrustedParentOrThrow(home, parentRecord, `the private cursor home ${home}`);
    finalized = true;
    process.off("exit", hook);
    untrackPrivateDir(hook);
  };
  const hook = reportingHook(finalize);
  process.once("exit", hook);
  trackPrivateDir(hook);
  try {
    populateCursorPrivateHome(home);
    return { home, finalize };
  } catch (error) {
    finalize();
    throw error;
  }
}

/** What a private home holds before its first launch: the state root, and
 * on macOS the link to the account's keychain directory, as in every
 * private home (darwin-keychain-home.ts; the spawn guard checks it again). */
export function populateCursorPrivateHome(home: string): void {
  mkdirSync(cursorPrivateStateRoot(home), { recursive: true, mode: 0o700 });
  linkAccountKeychain(home);
}

/** A private Cursor home never receives the native login-store grant:
 * the memory store reads no keychain item, so the run needs none. */
export function withholdCursorLoginStore(sandbox: { loginStore?: boolean; noLoginStore?: boolean } | undefined): void {
  if (sandbox === undefined) return;
  sandbox.loginStore = false;
  sandbox.noLoginStore = true;
}

/** The assignments that move Cursor into a private home. They ride the
 * sandboxed command, never the run environment: scode resolves its own
 * state through HOME and must keep the operator's value. */
export function cursorHomeAssignments(home: string): string[] {
  const root = cursorPrivateStateRoot(home);
  return ["env", `HOME=${home}`, `CURSOR_CONFIG_DIR=${root}`, `CURSOR_DATA_DIR=${root}`];
}

const NO_LOGIN = "cursor --hermetic needs a login it can hand to a private home: sign in with the file store " +
  "(AGENT_CLI_CREDENTIAL_STORE=file cursor-agent login), or set CURSOR_API_KEY";

function tokenExpiryMs(token: string): number | null {
  const payload = token.split(".")[1];
  if (payload === undefined) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (typeof claims !== "object" || claims === null) return null;
    const exp = (claims as { exp?: unknown }).exp;
    return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * The saved session token of the file-store login. Refuses a missing
 * file, a file that is not a regular file, a record with no token, and a
 * token about to end. The value is returned to the caller for the child's
 * environment and appears in no message.
 */
export function readCursorSessionToken(authFile: string, now: number = Date.now()): string {
  let stat;
  try { stat = lstatSync(authFile); } catch { throw new UsageRefusalError(NO_LOGIN); }
  if (!stat.isFile()) throw new UsageRefusalError(NO_LOGIN);
  let token: unknown;
  try {
    const record: unknown = JSON.parse(readFileSync(authFile, "utf8"));
    token = typeof record === "object" && record !== null ? (record as { accessToken?: unknown }).accessToken : undefined;
  } catch {
    throw new UsageRefusalError(NO_LOGIN);
  }
  if (typeof token !== "string" || token === "") throw new UsageRefusalError(NO_LOGIN);
  const expiry = tokenExpiryMs(token);
  if (expiry !== null && expiry - now < CURSOR_TOKEN_MIN_LIFETIME_MS) {
    throw new UsageRefusalError("cursor --hermetic: the saved Cursor login has ended or ends within ten minutes; " +
      "renew it with `cursor-agent status` (or sign in again), then retry");
  }
  registerRunSecret(token);
  return token;
}

/**
 * The login variables of a private-home launch. An API key the operator
 * supplies stands alone; otherwise the saved session token is handed over.
 * The memory store keeps Cursor from reading or writing any login file or
 * the macOS Keychain.
 */
export function cursorPrivateLoginEnv(authFile: string, environment: Record<string, string | undefined>): Record<string, string> {
  const store = { [CURSOR_CREDENTIAL_STORE_ENV]: "memory" };
  if ((environment.CURSOR_API_KEY ?? "") !== "") return store;
  return { ...store, [CURSOR_AUTH_TOKEN_ENV]: readCursorSessionToken(authFile) };
}

/** The login variables of one launch into `home`, read at each launch so
 * a session turn carries the current token. A missing home (a static
 * preview) and a print-only preview read no login. */
export function cursorHermeticLoginEnv(home: CursorHermeticHome | undefined, realCursorDir: string,
  environment: Record<string, string | undefined>): Record<string, string> {
  if (home === undefined || home.preview) return {};
  return cursorPrivateLoginEnv(join(realCursorDir, "auth.json"), environment);
}

/** The private home a hermetic session keeps (src/session/private-home.ts names it). */
export function cursorSessionHomePath(realCursorDir: string, sessionId: string): string {
  return join(realCursorDir, PARENT, `session-${sessionId}`);
}
