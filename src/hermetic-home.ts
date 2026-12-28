/**
 * A private HOME for hermetic Codex runs.
 *
 * Codex reads the operator's customizations from two places: `$CODEX_HOME`
 * (config.toml, AGENTS.md, hooks.json, memories, plugins, the deprecated
 * skills directory, execpolicy rules) and `$HOME/.agents/skills`. No flag
 * turns all of that off, so a hermetic run gets a fresh directory as both
 * HOME and CODEX_HOME, holding nothing but the login.
 *
 * The directory lives inside the real CODEX_HOME (`.codemux-hermetic/`),
 * not under the temp root: scode treats `~/.codex` as harness state on
 * every platform, while its Linux sandbox mounts a fresh `/tmp` that would
 * hide a home created there, and a write policy for `~/.codex` then covers
 * the private login too.
 *
 * The login is `auth.json`, and Codex rotates the tokens inside it: a copy
 * would strand the refreshed token in the private home and could leave the
 * real file holding a token the server no longer accepts. So the private
 * home carries a HARD LINK to the real file. Codex writes auth.json in place
 * (truncate and rewrite, never rename), which updates the shared inode, so
 * the real login stays current. Should a future Codex replace the file
 * instead, the link diverges; the run then warns that its token rotation
 * was discarded. Nothing is ever written back over the real file: a
 * lock-free reconciliation cannot tell a rotation of this run from a
 * concurrent login, logout, or another run's refresh.
 */

import { linkAccountKeychain } from "./darwin-keychain-home.js";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { runDirectoryPrefix } from "./run-directory-owner.js";
import { prepareRunDirParent } from "./hermetic-sweep.js";
import { recordTrustedParent, removeUnderTrustedParentOrThrow, reportingHook } from "./safe-remove.js";
import { trackPrivateDir, untrackPrivateDir } from "./private-dir-signals.js";
import { writeOwnedSync } from "./fs-durable.js";
export { assertTrustedDirectory, prepareRunDirParent, MTIME_WALK_ENTRY_CAP } from "./hermetic-sweep.js";

export interface HermeticHome {
  /** The private HOME. */
  home: string;
  /** The private CODEX_HOME beneath it. */
  codexHome: string;
  /** Warns about a discarded rotation, then removes the home. */
  finalize: () => void;
}

/** The two ways a private home can share the real login file. Injectable so
 * tests can fail both kinds deterministically after the home exists. */
export interface LoginLinkOperations {
  hard: (source: string, destination: string) => void;
  symlink: (source: string, destination: string) => void;
}
const realLoginLinks: LoginLinkOperations = { hard: linkSync, symlink: symlinkSync };

// Shared with the Claude project-settings config directory
// (claude-project-config.ts), whose per-run directories live beside these.
export const PARENT_DIR_NAME = ".codemux-hermetic";
export const RUN_PREFIX = "run-";

function inodeOf(path: string): number | null {
  try {
    return statSync(path).ino;
  } catch {
    return null;
  }
}

/** The login file as the check saw it. */
interface LoginIdentity { dev: number; ino: number }

/** `remedy` is what else authenticates the launch: `codex exec` reads
 * CODEX_API_KEY, and the `codex app-server` of a session does not. */
function assertRealLoginFile(path: string, remedy: string): LoginIdentity {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(
      `codex hermetic runs need a file login: ${path} ${code === "ENOENT" || code === "ENOTDIR" ? "does not exist" : "could not be inspected"}. ` +
        "Use an existing file credential with cli_auth_credentials_store = \"file\", or " + remedy + ". " +
        "Native authentication has not been checked."
    );
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`codex login file ${path} must be a regular file`);
  }
  if (
    process.platform !== "win32" &&
    typeof process.getuid === "function" &&
    stat.uid !== process.getuid()
  ) {
    throw new Error(`codex login file ${path} must be owned by the current user`);
  }
  return { dev: stat.dev, ino: stat.ino };
}

/**
 * Refuses unless the link just made shares the file the check saw. The
 * check and the link are two lookups of one name, and a writer to the real
 * CODEX_HOME can put a link to another file there between them: link(2)
 * follows a symbolic link at its source on macOS and links the symbolic
 * link itself on Linux. So the result is compared, not the name: a hard
 * link must be a regular file with the checked device and inode, and for a
 * symbolic link the name it points at must still be that checked file.
 */
function assertLinkedLogin(kind: "hard" | "symlink", sourceAuth: string, authLink: string, checked: LoginIdentity): void {
  const stat = lstatSync(kind === "hard" ? authLink : sourceAuth);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.dev !== checked.dev || stat.ino !== checked.ino) {
    throw new Error(`codex login file ${sourceAuth} changed while the hermetic home was being prepared; nothing is run with it`);
  }
}

/**
 * Creates the private home. `sourceCodexHome` is the real CODEX_HOME whose
 * auth.json the run may use (and refresh). With `apiKeyAuth`, the run
 * authenticates through CODEX_API_KEY in its environment and the home
 * holds no login at all, even when a file login exists: an API-key run
 * stays API-key-only and never touches the account login.
 */
export function createCodexHermeticHome(
  sourceCodexHome: string,
  apiKeyAuth = false,
  loginLinks: LoginLinkOperations = realLoginLinks
): HermeticHome {
  const sourceAuth = join(sourceCodexHome, "auth.json");
  const linkLogin = !apiKeyAuth;
  const checkedLogin = linkLogin ? assertRealLoginFile(sourceAuth, "set CODEX_API_KEY") : null;

  const parent = prepareRunDirParent(sourceCodexHome, PARENT_DIR_NAME);
  // Recorded for the finalizer's revalidation (src/safe-remove.ts).
  const parentRecord = recordTrustedParent(parent);
  // mkdtemp creates the directory mode 0700, which the umask can narrow;
  // the mode is stated so the harness child can write its own home.
  const home = mkdtempSync(join(parent, runDirectoryPrefix()));
  chmodSync(home, 0o700); // the mode is stated whatever the umask is
  const codexHome = join(home, ".codex");
  const authLink = join(codexHome, "auth.json");

  // The finalizer is registered before any operation that can throw
  // (kimi-hermetic's ordering): a home whose login link fails mid-creation
  // must not stay on disk, because the caller never receives a context to
  // clean up.
  let linkKind: "hard" | "symlink" | "none" = "none";
  let finalized = false;
  let inspected = false;
  const inspectLogin = (): void => {
    try {
      const diverged =
        linkKind === "none"
          ? false
          : linkKind === "hard"
            ? inodeOf(authLink) !== inodeOf(sourceAuth)
            : // A rotation that unlinks and re-symlinks leaves a symlink in
              // place, so isSymbolicLink alone sees no divergence; the link
              // must still name the real login file (review round 361).
              !lstatSync(authLink).isSymbolicLink() ||
              readlinkSync(authLink) !== sourceAuth;
      if (diverged) {
        console.error(
          "codex: the hermetic run replaced its login file instead of rewriting " +
            `it, so a token rotation from this run was discarded; ${sourceAuth} ` +
            "is unchanged. Native authentication has not been checked."
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`codex: could not inspect the hermetic login: ${message}`);
    }
  };
  const finalize = (): void => {
    if (finalized) return;
    if (!inspected) {
      inspected = true;
      inspectLogin();
    }
    // rm never follows the link: it unlinks our name, or the symlink
    // itself — and only under the parent recorded above. Thrown when
    // refused or failed, so the adapter's cleanup reports the kept home;
    // it stays retryable, and the hook retries and reports (round 97).
    removeUnderTrustedParentOrThrow(home, parentRecord, `the private hermetic home ${home}`);
    finalized = true;
    process.off("exit", hook);
    untrackPrivateDir(hook);
  };
  const hook = reportingHook(finalize);
  process.once("exit", hook);
  trackPrivateDir(hook);

  try {
    linkAccountKeychain(home); // darwin-keychain-home.ts: the child's HOME is this home
    mkdirSync(codexHome, { mode: 0o700 });
    chmodSync(codexHome, 0o700); // the mode is stated whatever the umask is
    if (linkLogin) {
      try {
        loginLinks.hard(sourceAuth, authLink);
        linkKind = "hard";
      } catch {
        // A filesystem without hard links: a symlink still lets Codex's
        // in-place rewrite reach the real file.
        loginLinks.symlink(sourceAuth, authLink);
        linkKind = "symlink";
      }
      // On a mismatch the catch below removes the home, and the link with it.
      assertLinkedLogin(linkKind, sourceAuth, authLink, checkedLogin as LoginIdentity);
    }
  } catch (error) {
    try { finalize(); }
    catch (cleanupError) {
      if (error instanceof Error) error.message += `; cleanup failed: ${String(cleanupError)}`;
    }
    throw error;
  }

  return { home, codexHome, finalize };
}

/** The config a hermetic SESSION's private CODEX_HOME carries: the file
 * login store alone. `codex app-server` (0.166.0) does accept `-c,
 * --config <key=value>` (its `--help` lists the option; the binary's
 * own strings carry the CliConfigOverrides help text, read 2026-11-09),
 * but the session passes none: the private home's own config.toml
 * already carries `cli_auth_credentials_store` for the whole session.
 * The project-doc keys ride the thread config of HERMETIC threads only
 * (project_doc_max_bytes and project_doc_fallback_filenames,
 * codex-protocol-builders.ts). */
export const CODEX_SESSION_HERMETIC_CONFIG = 'cli_auth_credentials_store = "file"\n';

/**
 * Populates the launcher's per-session private home for a hermetic codex
 * session (the SessionPrivateHome the drivers consume,
 * src/session/private-home-types.ts). Unlike `createCodexHermeticHome`,
 * the directory already exists — the launcher made and owns it — so this
 * writes the content only: the `.codex` CODEX_HOME, its one-line
 * config.toml, and the login link with the run path's own refusal (a
 * Keychain login cannot be shared with the private home). Runs ONCE, at
 * the home's creation; a resumed home is found settled and is never
 * repopulated, so the session's own state and the caller's edits stay
 * untouched. The login-rotation inspection and the removal are the
 * launcher's (`--final` and the stale sweep), not this function's.
 */
export function populateCodexHermeticSessionHome(
  dir: string,
  sourceCodexHome: string,
  apiKeyAuth = false,
  loginLinks: LoginLinkOperations = realLoginLinks
): { codexHome: string } {
  const sourceAuth = join(sourceCodexHome, "auth.json");
  if (!apiKeyAuth) assertRealLoginFile(sourceAuth, "configure a provider override (a session does not read CODEX_API_KEY)");
  const codexHome = join(dir, ".codex");
  linkAccountKeychain(dir); // the session child's HOME is this home
  mkdirSync(codexHome, { mode: 0o700 });
  chmodSync(codexHome, 0o700); // the mode is stated whatever the umask is
  writeOwnedSync(join(codexHome, "config.toml"), CODEX_SESSION_HERMETIC_CONFIG, 0o600);
  if (!apiKeyAuth) {
    try {
      loginLinks.hard(sourceAuth, join(codexHome, "auth.json"));
    } catch {
      // A filesystem without hard links: a symlink still lets Codex's
      // in-place rewrite reach the real file.
      loginLinks.symlink(sourceAuth, join(codexHome, "auth.json"));
    }
  }
  return { codexHome };
}
