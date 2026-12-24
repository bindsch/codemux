/**
 * Where aider's own search for the git root ends.
 *
 * Aider 0.86.2 finds its root with GitPython 3.1
 * (`git.Repo(search_parent_directories=True)`, git/repo/base.py and
 * git/repo/fun.py) and loads `.aider.conf.yml`, `.env` and the two model
 * files from it. GitPython does not stop at every `.git` entry. It skips
 * an empty `.git` file, a `.git` directory without `objects`, `refs` and
 * `HEAD`, and a `.git` file that is not a `gitdir:` pointer, and goes on to
 * the parent. A walk that ended at any `.git` entry ended below the root
 * aider used, so the configuration of the repository above was never
 * checked (review 30).
 *
 * The test below ends a walk only where GitPython certainly ends its own.
 * Every other `.git` entry is passed, so a walk that uses it checks more
 * directories than aider reads, never fewer.
 */
import { lstatSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";

const MAX_POINTER_BYTES = 16 * 1024;

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/** GitPython's `is_git_dir`: `objects` and `refs` directories, and a `HEAD`
 * that is a file or a link to a ref. GIT_OBJECT_DIRECTORY, which lets
 * GitPython accept a directory without `objects`, is not consulted: without
 * it this test accepts less, and the walk goes further. */
export function validGitDirectory(path: string): boolean {
  if (!isDirectory(join(path, "objects")) || !isDirectory(join(path, "refs"))) return false;
  const head = join(path, "HEAD");
  try { if (statSync(head).isFile()) return true; } catch { /* a link is judged below */ }
  try { return lstatSync(head).isSymbolicLink() && readlinkSync(head).startsWith("refs"); } catch { return false; }
}

/** A `.git` file GitPython takes for a worktree pointer
 * (`find_worktree_git_dir`): one line, `gitdir: <path>`. GitPython does not
 * check that the path exists. Only printable ASCII is accepted, so that no
 * difference between Python's and JavaScript's line and space rules can
 * make this test accept a file GitPython passes. */
function pointerFile(path: string): boolean {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_POINTER_BYTES) return false;
    const match = /^gitdir: ([\x20-\x7e]+)\n?$/.exec(readFileSync(path, "latin1"));
    return match !== null && match[1]!.trim() !== "" && !match[1]!.includes(": ");
  } catch { return false; }
}

/** What aider's root search does at `directory`:
 * - `root`: it ends here, and this directory is aider's git root.
 * - `elsewhere`: the directory itself has the shape of a git directory.
 *   GitPython then takes the root from the parent, from `core.worktree` of
 *   the directory's `config`, or from GIT_WORK_TREE, so it can be any path.
 * - `no`: it goes on to the parent, or the entry cannot be judged. */
export function aiderGitRoot(directory: string): "root" | "elsewhere" | "no" {
  if (isDirectory(join(directory, "objects")) && isDirectory(join(directory, "refs"))) return "elsewhere";
  const entry = join(directory, ".git");
  return validGitDirectory(entry) || pointerFile(entry) ? "root" : "no";
}
