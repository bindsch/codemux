/**
 * The private Qwen home of a strict sandbox launch.
 *
 * Strict grants nothing beneath HOME to Qwen: `~/.qwen` holds settings
 * the CLI later loads outside a sandbox, so a sandboxed process must not
 * be able to write there. Qwen 0.24.0 cannot start without its home,
 * though: `loadSettings` resolves the account home with realpath
 * (ENOENT on Linux, where an ungranted HOME does not exist in the
 * sandbox), and `initializeLlmOutputLanguage` writes
 * `output-language.md` into the Qwen home (seen live 2026-12-09).
 *
 * Every strict launch therefore runs from a directory codemux owns under
 * `<qwen home>/.codemux-hermetic/`, granted to the sandbox by its own
 * path. `QWEN_HOME` and `QWEN_RUNTIME_DIR` point there (0.24.0
 * `resolveQwenHome` in cli-entry.js reads QWEN_HOME before `~/.qwen`),
 * and the granted directory makes its ancestors, HOME included, exist
 * inside the sandbox. The directory inherits the operator's
 * `settings.json` and, for an OAuth login, the access-token-only login
 * of src/qwen-access-login.ts. A run's directory is removed afterwards;
 * a session's lasts as long as the session's transcripts must.
 */
import { chmodSync, lstatSync, mkdtempSync, unlinkSync } from "node:fs";
import { makePrivateDirectory, tightenOwnDirectory } from "./own-directory.js";
import { join } from "node:path";
import { readFileBytesBounded } from "./file-io.js";
import { PARENT_DIR_NAME, prepareRunDirParent } from "./hermetic-home.js";
import { trackPrivateDir, untrackPrivateDir } from "./private-dir-signals.js";
import { writePrivateFile } from "./private-write.js";
import { QWEN_LOGIN_FILE, qwenLoginPath, writeQwenAccessOnlyLogin } from "./qwen-access-login.js";
import { runDirectoryPrefix } from "./run-directory-owner.js";
import { UsageRefusalError } from "./validation.js";
import { recordTrustedParent, removeUnderTrustedParentOrThrow, reportingHook } from "./safe-remove.js";

export interface QwenStrictHome {
  /** The directory the sandbox is granted and QWEN_HOME names. */
  home: string;
  /** Removes a run's directory; a session's stays. */
  finalize: () => void;
}

/** Session homes: `<qwen home>/.codemux-hermetic/strict-sessions/<id>`. */
export const QWEN_STRICT_SESSIONS_DIR = "strict-sessions";
const MAX_SETTINGS_BYTES = 1024 * 1024;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The child environment that moves Qwen's home into `home`. The two
 * path variables override QWEN_HOME when the ambient environment sets
 * them (0.24.0 chunk-5XK2YELE.js:1855, chunk-DTSG4EHA.js:436), so they
 * are pinned inside the granted directory as well. */
export function qwenStrictEnvironment(home: string): Record<string, string> {
  return {
    QWEN_HOME: home,
    QWEN_RUNTIME_DIR: home,
    QWEN_CODE_TRUSTED_FOLDERS_PATH: join(home, "trusted-folders.json"),
    QWEN_CODE_MCP_APPROVALS_PATH: join(home, "mcp-approvals.json"),
  };
}

function isRegularFile(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

/** Whether the environment carries the complete OpenAI trio Qwen selects
 * API-key authentication from: the key, the base URL, and a model under
 * either name (0.24.0 getAuthTypeFromEnv, chunk-WX4W3FCV.js:122:
 * `OPENAI_API_KEY && (OPENAI_MODEL || QWEN_MODEL) && OPENAI_BASE_URL`).
 * Pass the environment the child receives, never the parent's: codemux
 * drops variables on the way (src/environment.ts), and a parent trio the
 * child does not get leaves the child on the OAuth login. */
export function qwenUsesApiKey(environment: Readonly<Record<string, string | undefined>>): boolean {
  return Boolean(environment.OPENAI_API_KEY && environment.OPENAI_BASE_URL && (environment.OPENAI_MODEL || environment.QWEN_MODEL));
}

/** Copies what a launch inherits from the operator's Qwen home: the user
 * settings file, and the access-only login when the launch authenticates
 * with the OAuth login and one exists. Both are rewritten on every
 * launch, so a session turn sees the operator's current files; a file
 * the launch does not inherit (deleted by the operator since the last
 * turn, or no longer the authentication in use) is removed from the
 * home. A symlinked settings file is not followed. */
export function populateQwenStrictHome(brandHome: string, home: string, apiKeyAuth: boolean, inheritSettings = true): void {
  const settings = join(brandHome, "settings.json");
  if (inheritSettings && isRegularFile(settings)) {
    const bytes = readFileBytesBounded(settings, { maxBytes: MAX_SETTINGS_BYTES, label: "Qwen settings", noFollow: true });
    writePrivateFile(home, "settings.json", new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } else {
    removeInherited(home, "settings.json");
  }
  if (!apiKeyAuth && isRegularFile(qwenLoginPath(brandHome))) {
    writeQwenAccessOnlyLogin(qwenLoginPath(brandHome), home);
  } else {
    removeInherited(home, QWEN_LOGIN_FILE);
  }
}

/** Removes one inherited file from the home, whatever the previous
 * harness child left at that name. Only the name itself is unlinked: a
 * symlink is removed, never followed, and a directory is refused. */
function removeInherited(home: string, name: string): void {
  const path = join(home, name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return;
  if (stat.isDirectory()) throw new Error(`qwen strict home holds a directory at ${path}; the launch is refused`);
  unlinkSync(path);
}

/** The directory a print-only preview names; nothing is created. */
export function previewQwenStrictHome(brandHome: string): QwenStrictHome {
  return { home: join(brandHome, PARENT_DIR_NAME, "preview"), finalize: () => {} };
}

/** One run's private home, removed by `finalize` and at process exit. */
export function createQwenStrictHome(brandHome: string, apiKeyAuth: boolean, inheritSettings = true): QwenStrictHome {
  const parent = prepareRunDirParent(brandHome, PARENT_DIR_NAME);
  const trusted = recordTrustedParent(parent);
  const home = mkdtempSync(join(parent, runDirectoryPrefix()));
  let finalized = false;
  const finalize = (): void => {
    if (finalized) return;
    removeUnderTrustedParentOrThrow(home, trusted, `the private qwen home ${home}`);
    finalized = true;
    process.off("exit", hook);
    untrackPrivateDir(hook);
  };
  const hook = reportingHook(finalize);
  process.once("exit", hook);
  trackPrivateDir(hook);
  try {
    chmodSync(home, 0o700);
    populateQwenStrictHome(brandHome, home, apiKeyAuth, inheritSettings);
  } catch (error) {
    finalize();
    throw error;
  }
  return { home, finalize };
}

/** Creates `path` when absent and returns it only as a real directory this
 * user owns, mode 0700. A symlink, another file type, or another owner is
 * refused. */
function ownedDirectory(path: string): string {
  try { makePrivateDirectory(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (process.getuid !== undefined && stat.uid !== process.getuid())) {
    throw new UsageRefusalError(`qwen strict session home: ${path} is not a directory this user owns (a symlink or a foreign owner is refused)`);
  }
  tightenOwnDirectory(path);
  return path;
}

/** Where a strict session's home sits; nothing is created or checked. */
export function qwenSessionStrictHomePath(brandHome: string, sessionId: string): string {
  return join(brandHome, PARENT_DIR_NAME, QWEN_STRICT_SESSIONS_DIR, sessionId);
}

/** Removes a strict session's home (`--final`). True once the directory is
 * gone, also when it never existed; throws the reason when the removal is
 * refused or fails. Each parent must be a real directory of this user,
 * and the removal revalidates the recorded parent (src/safe-remove.ts):
 * Qwen can write inside its home, so a link planted there must not aim
 * the recursive removal anywhere else. */
export function removeQwenSessionStrictHome(brandHome: string, sessionId: string): boolean {
  if (!SESSION_ID.test(sessionId)) throw new Error("qwen strict session home needs a session id");
  const hermetic = join(brandHome, PARENT_DIR_NAME);
  const parent = join(hermetic, QWEN_STRICT_SESSIONS_DIR);
  const home = join(parent, sessionId);
  for (const path of [hermetic, parent]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat === undefined) return true;
    if (!stat.isDirectory() || (process.getuid !== undefined && stat.uid !== process.getuid())) {
      throw new Error(`${path} is not a directory this user owns`);
    }
  }
  if (lstatSync(home, { throwIfNoEntry: false }) === undefined) return true;
  removeUnderTrustedParentOrThrow(home, recordTrustedParent(parent), `the qwen strict session home ${home}`);
  return true;
}

/** A strict session's home, named by the session id and kept between
 * turns and across a resume: Qwen stores the session's transcript under
 * its runtime directory, which `--resume` reads. Created on the first
 * turn; the inherited files are refreshed on every turn. `--final`
 * removes it (removeQwenSessionStrictHome, the turn driver's end path). */
export function openQwenSessionStrictHome(brandHome: string, sessionId: string, apiKeyAuth: boolean, inheritSettings = true): QwenStrictHome {
  if (!SESSION_ID.test(sessionId)) throw new Error("qwen strict session home needs a session id");
  // Qwen can write inside its own home, so each component is created
  // without following a link and checked on every turn: a symlinked or
  // foreign-owned `strict-sessions` or session directory would move the
  // writable grant and the copied login somewhere else.
  const parent = ownedDirectory(join(prepareRunDirParent(brandHome, PARENT_DIR_NAME), QWEN_STRICT_SESSIONS_DIR));
  const home = ownedDirectory(join(parent, sessionId));
  populateQwenStrictHome(brandHome, home, apiKeyAuth, inheritSettings);
  return { home, finalize: () => {} };
}
