// The derived file changes of a turn, computed by codemux from the session's
// working directory for harnesses whose stream names no changed files
// (overlay.ts). A snapshot is taken when a turn starts; later snapshots are
// compared with it. A snapshot is a bounded walk that records each file's
// kind, size and modification time.
//
// This scan runs as the operator, outside the sandbox, on a directory the
// sandboxed harness writes. It therefore only lists and stats: it starts no
// program and reads no file's content. It does not ask git, because git runs
// commands named by the repository's own configuration (core.fsmonitor,
// filters, hooks), and it honors no ignore file. A repository is walked like
// any other directory. tests/operator-exec-structure.test.ts keeps it so.
import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

export type FileAction = "add" | "edit" | "delete";
export interface DerivedChange { path: string; action: FileAction }

/** The walk's bounds: files recorded, and directories listed. */
export const SCAN_MAX_ENTRIES = 20_000;
export const SCAN_MAX_DIRECTORIES = 20_000;
const SCAN_SKIPPED_DIRS = new Set([".git", "node_modules"]);

export interface WorkdirSnapshot {
  kind: "walk" | "unavailable";
  /** The session's working directory, the base of every path. */
  root: string;
  /** Every file found, with its signature. */
  entries: Map<string, string>;
  /** The walk stopped at a bound; files past it are not compared. */
  truncated: boolean;
}

async function signature(path: string): Promise<string> {
  try {
    const stat = await lstat(path);
    return `${stat.isSymbolicLink() ? "l" : stat.isDirectory() ? "d" : "f"}:${stat.size}:${stat.mtimeMs}`;
  } catch { return "absent"; }
}

async function walkSnapshot(cwd: string): Promise<WorkdirSnapshot> {
  const entries = new Map<string, string>();
  let truncated = false;
  let listed = 0;
  const pending: string[] = [""];
  while (pending.length > 0 && !truncated) {
    const relative = pending.shift() as string;
    if (listed >= SCAN_MAX_DIRECTORIES) { truncated = true; break; }
    listed += 1;
    let names: Dirent[];
    try { names = await readdir(join(cwd, relative), { withFileTypes: true }); } catch { continue; }
    names.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const item of names) {
      const path = relative === "" ? item.name : `${relative}/${item.name}`;
      // A link to a directory is not a directory here: it is recorded, not followed.
      if (item.isDirectory()) {
        if (!SCAN_SKIPPED_DIRS.has(item.name)) pending.push(path);
        continue;
      }
      if (entries.size >= SCAN_MAX_ENTRIES) { truncated = true; break; }
      entries.set(path, await signature(join(cwd, path)));
    }
  }
  return { kind: "walk", root: cwd, entries, truncated };
}

/** The state of the session's working directory now. Never throws. */
export async function snapshotWorkdir(cwd: string): Promise<WorkdirSnapshot> {
  try {
    return await walkSnapshot(cwd);
  } catch {
    return { kind: "unavailable", root: cwd, entries: new Map(), truncated: false };
  }
}

/** The files that differ between two snapshots of one directory, as
 * absolute paths in a stable order. */
export function diffWorkdir(before: WorkdirSnapshot, after: WorkdirSnapshot): DerivedChange[] {
  if (before.kind !== "walk" || after.kind !== "walk" || before.root !== after.root) return [];
  const changes = new Map<string, FileAction>();
  for (const [path, now] of after.entries) {
    const old = before.entries.get(path);
    if (old === undefined) {
      // A file the first walk did not reach is unknown, not added.
      if (!before.truncated) changes.set(path, "add");
    } else if (old !== now) changes.set(path, "edit");
  }
  // A file past the bound is unknown, not deleted.
  if (!after.truncated) for (const path of before.entries.keys()) if (!after.entries.has(path)) changes.set(path, "delete");
  return [...changes].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([path, action]) => ({ path: resolve(after.root, path), action }));
}
