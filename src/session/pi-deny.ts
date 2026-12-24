/**
 * `--permission-policy deny` on pi sessions.
 *
 * Pi 0.85.1 has no permission prompt and no deny-rule setting, but an
 * extension can refuse a tool call before it runs: a `tool_call` handler
 * that returns `{ block: true, reason }` (the extensions guide in the pi package, "Can
 * block"; dist/core/extensions/types.d.ts). An extension named with
 * `--extension` loads even beside `--no-extensions`. Codemux writes one
 * small extension file that blocks every tool call and names it on every
 * turn of a deny session, plain or hermetic. The model receives the
 * reason as the tool's result, as it would a declined prompt.
 *
 * The file lives in a directory of the session's own, beside the session
 * registry (openPiDenyDirectory). Pi's agent directory is granted to every
 * sandboxed pi run, so a file there could be replaced by a concurrent run
 * between this write and pi's load, and two deny sessions would share it.
 */
import { lstatSync, mkdirSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeDirectoryIfAbsent } from "../own-directory.js";

/** The text other harnesses give the model when a prompt is declined. */
export const PI_DENY_REASON = "The user doesn't want to proceed with this tool use. The tool use was rejected.";

export const PI_DENY_EXTENSION_NAME = "codemux-deny.js";

/** The extension source: plain JavaScript, no imports. */
export const PI_DENY_EXTENSION = `// Written by codemux for --permission-policy deny. Blocks every tool call.
export default function (pi) {
  pi.on("tool_call", async () => ({ block: true, reason: ${JSON.stringify(PI_DENY_REASON)} }));
}
`;

function assertRealOwnDirectory(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`the pi deny extension needs a real directory at ${path}`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) throw new Error(`the pi deny extension directory ${path} belongs to another user`);
}

/**
 * Writes the extension into `<directory>/.codemux/` and returns its path.
 * An existing entry is unlinked first and never written through, so a
 * link left there cannot redirect the write; a directory in its place
 * refuses.
 */
export function writePiDenyExtension(directory: string, file: PiExtensionFile = DENY_FILE): string {
  // The session home is writable from inside the sandbox: the home and
  // the holder must each be a real directory of this user, never a link,
  // or the unlink and the write below could land outside the home
  // (review of 2026-12-10).
  if (lstatSync(directory, { throwIfNoEntry: false }) === undefined) mkdirSync(directory, { recursive: true, mode: 0o700 });
  assertRealOwnDirectory(directory);
  const holder = join(directory, ".codemux");
  makeDirectoryIfAbsent(holder);
  assertRealOwnDirectory(holder);
  const path = join(holder, file.name);
  const old = lstatSync(path, { throwIfNoEntry: false });
  if (old?.isDirectory()) throw new Error(`the pi deny extension cannot replace the directory ${path}`);
  if (old) unlinkSync(path);
  writeFileSync(path, file.source, { mode: 0o600, flag: "wx" });
  return path;
}

/** One extension file codemux writes into a session's directory. */
export interface PiExtensionFile { name: string; source: string }
const DENY_FILE: PiExtensionFile = { name: PI_DENY_EXTENSION_NAME, source: PI_DENY_EXTENSION };

export interface PiDenyDirectory {
  /** The directory the session's sandbox is granted. */
  directory: string;
  /** Writes the extension again and returns its path; called before every turn. */
  write: () => string;
  /** Removes the file and the directory. A failure is ignored: only this
   * session's own harness could have changed them. */
  remove: () => void;
}

/** One deny session's extension directory: `<registry directory>/pi-deny/session-<random>`,
 * created here with mode 0700. The registry's directory is outside every
 * working directory and harness home a session may run in
 * (cli-resume.ts, registryInside), so no other sandboxed run has a grant
 * that reaches it. The removal is registered for process exit. */
export function openPiDenyDirectory(registryPath: string, file: PiExtensionFile = DENY_FILE): PiDenyDirectory {
  const parent = join(dirname(registryPath), "pi-deny");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  assertRealOwnDirectory(parent);
  const directory = mkdtempSync(join(parent, "session-"));
  let removed = false;
  const remove = (): void => {
    if (removed) return;
    removed = true;
    process.off("exit", remove);
    for (const step of [
      // The session's child could write this directory: a `.codemux` link
      // put in place of the holder must not aim the unlink elsewhere.
      () => { assertRealOwnDirectory(join(directory, ".codemux")); unlinkSync(join(directory, ".codemux", file.name)); },
      () => rmdirSync(join(directory, ".codemux")),
      () => rmdirSync(directory),
    ]) {
      try { step(); } catch { /* left for the operator */ }
    }
  };
  process.once("exit", remove);
  return { directory, write: () => writePiDenyExtension(directory, file), remove };
}
