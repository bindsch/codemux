/** `session --resume <id> --rebind-cwd` on Kimi Code. Kimi 2.7.2 keeps a
 * session in `<home>/sessions/<workspace id>/<session id>/` and resumes it
 * only when that workspace id is the current directory's (doResume) and
 * the session's directory equals the process directory (print mode's
 * "was created under a different directory"). `kimi fork` stays inside one
 * workspace and there is no import, so the move is a copy codemux writes,
 * modeled on Kimi's own fork (agent-core-v2 sessionLifecycleService.ts
 * fork, source at 2.4.0; the same code is in the 2.7.2 binary):
 *
 * - a new session id, because Kimi's read model already maps the old id to
 *   the old workspace;
 * - a new directory `sessions/<workspace id of the new directory>/<new id>/`
 *   holding every regular file of the old one except `state.json`, `logs/`
 *   and `upcoming-goals.json`; links are not copied;
 * - a `{"type":"forked"}` record appended to each copied agent wire log,
 *   as Kimi's fork appends;
 * - a new `state.json`: the old one with `id` (the new id), `cwd` (the new
 *   directory), `createdAt` (now), `archived` (false), `forkedFrom` (the
 *   old id) and each `agents.<name>.homedir` (the copy's path) set, and
 *   `workDir`, `environmentCwd`, `environmentId` and `custom.goal` removed.
 *
 * Nothing that exists is written: not the old session, not
 * `session_index.jsonl`, not `projects.json`. Kimi finds a session with no
 * index line by a scan of `sessions/*` and registers the workspace itself.
 * The files carry no checksum. The workspace id is `wd_<name>_<12 hex>`:
 * the directory's last part lowercased with other characters as `-`, and
 * the first 12 hex digits of the SHA-256 of the path (workdir-slug.ts). */
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { readUtf8FileBounded } from "../file-io.js";
import { copyTreeNoFollow, OpenDirectory, type TreeCopyOptions } from "../nofollow-tree.js";
import { KIMI_SESSION_ID_PATTERN } from "./kimi-session.js";
import { updateRegistry } from "./registry/mutations.js";
import { writeNativeSession } from "./registry/native-ids.js";

const MAX_STATE_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 50_000;
/** The largest file of a session that is copied: a wire log can be large. */
const MAX_FILE_BYTES = 1024 * 1024 * 1024;
const MAX_WORKSPACES = 10_000;
/** What Kimi's fork leaves out at the top of a session directory. */
const NOT_COPIED = new Set(["state.json", "logs", "upcoming-goals.json"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isPlainDirectory = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/** Kimi's workspace id of a directory (encodeWorkDirKey). */
export function kimiWorkspaceId(directory: string): string {
  const normalized = directory.replaceAll("\\", "/").replace(/\/+$/, "");
  const trim = (text: string): string => text.replace(/^-+|-+$/g, "");
  const slug = trim(trim(basename(normalized).toLowerCase().replace(/[^a-z0-9._-]+/g, "-")).slice(0, 40));
  const name = slug === "" || slug === "." || slug === ".." ? "workspace" : slug;
  return `wd_${name}_${createHash("sha256").update(normalized).digest("hex").slice(0, 12)}`;
}

function readJson(path: string, label: string): Record<string, unknown> | null {
  let text: string;
  try { text = readUtf8FileBounded(path, { maxBytes: MAX_STATE_BYTES, label, noFollow: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const value: unknown = JSON.parse(text);
  return isRecord(value) ? value : null;
}

/** The workspace directory a session of `directory` belongs in: the id
 * Kimi's catalog already gives that root (an older `wd_` alias), else the
 * computed one. A computed id the catalog gives to another root is refused. */
export function kimiWorkspaceFor(brandHome: string, directory: string): string {
  const computed = kimiWorkspaceId(directory);
  const catalog = readJson(join(brandHome, "projects.json"), "Kimi project catalog")?.["projects"]
    ?? readJson(join(brandHome, "workspaces.json"), "Kimi workspace catalog")?.["workspaces"];
  if (!isRecord(catalog)) return computed;
  const rootOf = (id: string): unknown => isRecord(catalog[id]) ? (catalog[id] as Record<string, unknown>)["root"] : undefined;
  if (Object.hasOwn(catalog, computed)) {
    if (rootOf(computed) !== directory) throw new Error(`Kimi's catalog gives the workspace id ${computed} to another directory`);
    return computed;
  }
  const aliases = Object.keys(catalog).filter((id) => /^wd_[a-zA-Z0-9._-]+$/.test(id) && rootOf(id) === directory);
  return aliases.length === 1 ? aliases[0]! : computed;
}

/** The one directory of session `sessionId` under `brandHome`. */
export function findKimiSessionDir(brandHome: string, sessionId: string): string {
  if (!KIMI_SESSION_ID_PATTERN.test(sessionId)) throw new Error("not a Kimi session id");
  const sessions = join(brandHome, "sessions");
  let workspaces: string[];
  try { workspaces = readdirSync(sessions); } catch { workspaces = []; }
  if (workspaces.length > MAX_WORKSPACES) throw new Error(`the Kimi session store holds more than ${MAX_WORKSPACES} workspaces`);
  const found = workspaces.map((workspace) => join(sessions, workspace, sessionId))
    .filter((path) => isPlainDirectory(join(path, "..")) && isPlainDirectory(path));
  if (found.length !== 1) throw new Error(`${found.length === 0 ? "no" : "more than one"} Kimi session directory names ${sessionId}`);
  return found[0]!;
}

/** Closes each directory that was opened, whatever `use` does. */
function withDirectories<T>(use: (opened: OpenDirectory[]) => T): T {
  const opened: OpenDirectory[] = [];
  try { return use(opened); }
  finally { for (const directory of opened) directory.close(); }
}

/** The state document of the copy (the field list in this file's header). */
export function retargetKimiState(state: Record<string, unknown>, target: { id: string; from: string; cwd: string; sessionDir: string; now: number }): Record<string, unknown> {
  if (state["version"] !== 2 || typeof state["cwd"] !== "string") {
    throw new Error("the session's state.json is not the version 2 document of Kimi 2.x");
  }
  const { workDir: _workDir, environmentCwd: _environmentCwd, environmentId: _environmentId, ...kept } = state;
  const agents = isRecord(state["agents"]) ? state["agents"] : {};
  const custom = isRecord(state["custom"]) ? Object.fromEntries(Object.entries(state["custom"]).filter(([key]) => key !== "goal")) : state["custom"];
  return {
    ...kept, id: target.id, cwd: target.cwd, createdAt: target.now, archived: false, forkedFrom: target.from,
    ...(custom !== undefined ? { custom } : {}),
    agents: Object.fromEntries(Object.entries(agents).map(([name, agent]) =>
      [name, isRecord(agent) ? { ...agent, homedir: join(target.sessionDir, "agents", name) } : agent])),
  };
}

/** Copies session `sessionId` into the workspace of `cwd` under a new id
 * and returns that id. The copy is built in a directory of its own under
 * the Kimi home and renamed into place, so Kimi never sees part of it.
 *
 * A strict session's Kimi home is writable by the sandboxed harness, and a
 * process it left behind can change the session while it is copied. The
 * copy therefore reads and writes through open directories and never
 * through a name it checked earlier (src/nofollow-tree.ts): a file or a
 * directory replaced by a link is not followed, and the copy stops with an
 * error. Without that a link swapped in after the listing had its target,
 * any file of the operator, copied into the home the sandbox can read
 * (review 15). `beforeOpen` is a test seam. */
export function copyKimiSession(options: { brandHome: string; sessionId: string; cwd: string; newId?: string; now?: number;
  beforeOpen?: TreeCopyOptions["beforeOpen"] }): string {
  const { brandHome, sessionId } = options;
  const found = findKimiSessionDir(brandHome, sessionId);
  // Kimi compares the session's directory with the process directory as text.
  const cwd = realpathSync(options.cwd);
  const id = options.newId ?? `session_${randomUUID()}`;
  if (!KIMI_SESSION_ID_PATTERN.test(id)) throw new Error("not a Kimi session id");
  const home = realpathSync(brandHome);
  const workspace = join(home, "sessions", kimiWorkspaceFor(brandHome, cwd));
  const sessionDir = join(workspace, id);
  const buildName = `.codemux-session-move-${randomUUID()}`;
  const building = join(home, buildName);
  try {
    withDirectories((opened) => {
      const open = (directory: OpenDirectory): OpenDirectory => { opened.push(directory); return directory; };
      // Each directory from the Kimi home down to the session is opened from the one above it.
      const homeDirectory = open(OpenDirectory.open(home));
      const source = ["sessions", basename(join(found, "..")), sessionId].reduce((directory, name) => open(directory.child(name)), homeDirectory);
      const text = source.readText("state.json", MAX_STATE_BYTES);
      const state: unknown = text === null ? null : JSON.parse(text);
      if (!isRecord(state)) throw new Error("the session has no readable state.json");
      const target = open(homeDirectory.make(buildName));
      const now = options.now ?? Date.now();
      copyTreeNoFollow(source, target, {
        maxEntries: MAX_ENTRIES, maxFileBytes: MAX_FILE_BYTES, skip: NOT_COPIED, beforeOpen: options.beforeOpen,
        // Kimi's fork appends this record to each agent's wire log.
        append: (parts, endsWithLineFeed) => parts.length === 3 && parts[0] === "agents" && parts[2] === "wire.jsonl"
          ? `${endsWithLineFeed ? "" : "\n"}${JSON.stringify({ type: "forked", agentId: parts[1], time: now })}\n` : null,
      });
      target.writeNew("state.json", `${JSON.stringify(retargetKimiState(state, { id, from: sessionId, cwd, sessionDir, now }), null, 2)}\n`);
      // The workspace is created one component at a time from the open
      // home. A recursive mkdir followed a link planted at `sessions` and
      // created the workspace behind it before the check ran (review 18).
      let made: OpenDirectory | null = null;
      try { made = open(open(homeDirectory.ensure("sessions")).ensure(basename(workspace))); } catch { /* refused below */ }
      if (made?.isAt(workspace) !== true) throw new Error(`${workspace} is not a plain directory under the Kimi home`);
      if (lstatSync(sessionDir, { throwIfNoEntry: false }) !== undefined) throw new Error(`${sessionDir} already exists`);
      // The directory that is moved into place must be the one that was filled.
      if (!target.isAt(building)) throw new Error(`${building} changed while the session was copied`);
      renameSync(building, sessionDir);
    });
  } finally {
    rmSync(building, { recursive: true, force: true });
  }
  return id;
}

/** The move of one resumed session: the copy, then its id and directory
 * in the native-session file beside the registry (registry/native-ids.ts).
 * A copy whose record fails stays in Kimi's store as a session nothing
 * names; the next resume copies again. */
export function moveKimiSession(options: { brandHome: string; nativeId: string; sessionId: string; cwd: string; registryPath: string | null }): string {
  try {
    const id = copyKimiSession({ brandHome: options.brandHome, sessionId: options.nativeId, cwd: options.cwd });
    const path = options.registryPath;
    if (path !== null) {
      const outcome = updateRegistry(path, (file) => {
        if (!file.sessions.some((candidate) => candidate.id === options.sessionId)) return "the session registry does not contain that session";
        return writeNativeSession(path, options.sessionId, { native_id: id, cwd: options.cwd }, new Set(file.sessions.map((entry) => entry.id))) ?? false;
      }, "fail");
      if (!outcome.ok) throw new Error(`cannot record the moved session in the registry: ${outcome.error}`);
    }
    return id;
  } catch (error) {
    throw new Error(`could not move the kimi session to ${options.cwd} (${error instanceof Error ? error.message : String(error)})`);
  }
}
