/**
 * Where a harness that asks git for its root certainly ends its search.
 *
 * Cline 3.0.77 takes its workspace root from `git -C <cwd> rev-parse
 * --show-toplevel` and falls back to the working directory when git fails.
 * OpenCode 1.19.5 finds the nearest `.git` entry and then asks git the same
 * question from that directory (both read in the installed binaries,
 * 2026-12-24). Git does not stop at every `.git` entry: it passes a `.git`
 * directory that is no repository (an empty one, one without `HEAD`,
 * `objects` or `refs`) and answers with the repository above. A walk that
 * ended at any `.git` entry ended below the root such a harness used, so
 * the configuration of the repository above was never checked (review 30).
 *
 * The test below ends a walk only at an entry git takes for a repository:
 * a `.git` directory with `HEAD`, `objects` and `refs`, or a `gitdir:`
 * pointer file whose target is such a directory or a linked worktree's
 * directory (`HEAD` and `commondir`). `HEAD` is judged as git judges it
 * (gitHeadValid): git passes a directory whose `HEAD` is neither a ref
 * pointer nor an object id, and answers with the repository above.
 * Every other entry is passed, so a
 * walk that uses it checks more directories than the harness reads, never
 * fewer. Where git fails outright (a pointer to nothing), Cline uses the
 * working directory, and the longer walk covers it.
 *
 * Not covered: GIT_DIR, GIT_WORK_TREE and GIT_CEILING_DIRECTORIES in the
 * harness's environment, which move git's answer.
 */
import { lstatSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { validGitDirectory } from "./aider-git-root.js";
import { readFileBytesBounded } from "./file-io.js";

const MAX_POINTER_BYTES = 16 * 1024;

const isFile = (path: string): boolean => { try { return statSync(path).isFile(); } catch { return false; } };

/** The directory a `gitdir:` pointer file names, or null when the file is not one. */
function pointerTarget(path: string): string | null {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_POINTER_BYTES) return null;
    const match = /^gitdir: ([^\n\r\0]+)\r?\n?$/.exec(readFileSync(path, "utf8"));
    return match === null ? null : resolve(dirname(path), match[1]!);
  } catch { return null; }
}

/** Git's own test of a `HEAD` (setup.c, `validate_headref`): a link whose
 * target starts with `refs/`, or a regular file that starts with `ref:`,
 * white space and `refs/`, or with a hex object id (40 or 64 digits). A
 * `HEAD` this test cannot read is not valid: the walk then goes further.
 * The file is read through the bounded reader, whose open does not block
 * on a FIFO. */
export function gitHeadValid(head: string): boolean {
  try {
    if (lstatSync(head).isSymbolicLink()) return readlinkSync(head).startsWith("refs/");
    const text = Buffer.from(readFileBytesBounded(head, { maxBytes: MAX_POINTER_BYTES, label: "git HEAD" })).toString("latin1");
    return /^ref:[ \t\n\v\f\r]*refs\//.test(text) || /^(?:[0-9a-fA-F]{64}|[0-9a-fA-F]{40})(?![0-9a-fA-F])/.test(text);
  } catch { return false; }
}

/** A directory git takes for a repository's git directory. */
const gitDirectory = (path: string): boolean => validGitDirectory(path) && gitHeadValid(join(path, "HEAD"));

/** Whether git, asked from `directory` or below, certainly answers with `directory`. */
export function gitCertainRoot(directory: string): boolean {
  const entry = join(directory, ".git");
  if (gitDirectory(entry)) return true;
  const target = pointerTarget(entry);
  if (target === null) return false;
  return gitDirectory(target) || (gitHeadValid(join(target, "HEAD")) && isFile(join(target, "commondir")));
}
