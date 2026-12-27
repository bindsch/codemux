/**
 * Instruction shadowing for hermetic runs.
 *
 * Some harnesses load instruction, rule, or skill files from the working
 * directory and its ancestors and have no switch that stops it. A
 * hermetic run of such a harness used to need a clean directory named
 * with --cwd. Inside scode the same files can be hidden instead: each
 * one that exists between the working directory and the project root is
 * passed to scode as a block, so the harness cannot read it. The model's
 * own tools cannot read it either, which is the cost of this mechanism,
 * and a file created during the run is not covered; a session with one
 * process per turn computes the blocks again for every turn. A directory
 * on the way that cannot be read refuses the launch, for every harness
 * here. Without scode there is nothing to hide the files with, and the
 * clean-directory rule stays.
 */
import { accessSync, constants, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { CWD_PROJECT_NAMES } from "./cwd-project-settings.js";
import { gitRoot } from "./kimi-project-safety.js";
import type { SandboxOptions } from "./sandbox.js";
import type { AgentId, RunRequest } from "./types.js";
import { UsageRefusalError, validateWorkingDirectory } from "./validation.js";

/** The names each harness loads from a directory, as its adapter's
 * clean-directory rule lists them. `anyCase` names match in any letter
 * case, as the harness matches them. */
export const HERMETIC_SHADOW_NAMES: Partial<Record<AgentId, { names: readonly string[]; anyCase?: readonly string[]; below?: readonly string[] }>> = {
  // Aider is absent on purpose: 0.86.2 opens every configuration file it
  // finds and ends with PermissionError on a hidden one (seen live on
  // 2026-12-09). Its project files are kept out by the isolated entry
  // point instead (aider-launcher.ts).
  codex: { names: [".agents/skills", ".codex/skills"] },
  kimi: { names: ["AGENTS.md", "agents.md", ".kimi-code", ".agents", ".mcp.json"] },
  agy: { names: CWD_PROJECT_NAMES.agy },
  cline: { names: ["AGENTS.md", ".cline", ".clinerules", ".agents", ".claude/skills"] },
  droid: { names: CWD_PROJECT_NAMES.droid },
  // Cursor 2026.12.10 loads rules, skills and agents from these names up
  // to the project root, and nested rule files below the working
  // directory (index.js: the rule classifier matches AGENTS.md, CLAUDE.md,
  // CLAUDE.local.md and .cursor/rules anywhere in the workspace).
  cursor: { names: [".cursor", "AGENTS.md", "CLAUDE.md", "CLAUDE.local.md", ".cursorrules", ".claude", ".codex", ".grok", ".agents", ".mcp.json"],
    below: [".cursor", "AGENTS.md", "CLAUDE.md", "CLAUDE.local.md", ".cursorrules"] },
  // Executable configuration under .gemini is refused by another guard in
  // every mode (assertNoGeminiProjectExecutionConfig); whatever else the
  // directory holds is hidden here.
  // Gemini 0.60.0 also loads the context file of a subdirectory when a
  // tool reads a path in it (loadJitSubdirectoryMemory walks up from the
  // accessed path, chunk-VCAJDPDX.js), so that name is hidden below the
  // working directory too.
  gemini: { names: ["GEMINI.md", ".gemini", ".agents/skills"], below: ["GEMINI.md"] },
  openhands: { names: [".openhands", ".agents"], anyCase: [".cursorrules", "agents.md", "agent.md", "claude.md", "gemini.md"] },
};

/** Whether a hermetic run of this harness hides project instruction files
 * through scode instead of requiring a clean directory. */
export function shadowsHermeticInstructions(request: Pick<RunRequest, "agent" | "hermetic" | "sandboxed" | "experimentProjectSettings">): boolean {
  return request.hermetic === true && request.sandboxed === true && request.experimentProjectSettings !== true &&
    HERMETIC_SHADOW_NAMES[request.agent] !== undefined;
}

/** A directory the walk cannot read refuses the launch. A file that
 * cannot be seen cannot be hidden, and a searchable directory still lets
 * the harness open an instruction file by name. */
function unreadable(agent: AgentId, directory: string): never {
  throw new UsageRefusalError(`${agent} --hermetic cannot read ${directory}, so it cannot rule out or hide project instruction files there; ` +
    "use a working tree this run can read");
}

function present(agent: AgentId, directory: string, name: string): boolean {
  // lstat: a dangling link counts, since the harness would resolve it.
  // Only "no such entry" is an answer; a lookup the directory denies is not.
  try { return lstatSync(join(directory, name)) !== undefined; } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    return unreadable(agent, directory);
  }
}

/** Whether the upward walk ends at `directory`. The rule is the one Kimi's
 * own root search uses (kimi-project-safety.ts gitRoot): a `.git` entry
 * that is neither a directory nor a `gitdir:` pointer file is not a root,
 * so an empty `.git` file in a subdirectory does not end the walk below
 * the root a harness reads instructions from. A `.git` entry that cannot
 * be judged does not end it either: the walk then hides more, never less. */
function projectRoot(agent: AgentId, directory: string): boolean {
  if (!present(agent, directory, ".git")) return false;
  try { return gitRoot(directory); } catch { return false; }
}

/** `directory/name` as the directories list it. On a file system that
 * ignores letter case (the macOS default) a lookup succeeds for every
 * spelling of an entry, so two table names that differ only in case
 * (`AGENTS.md`, `agents.md`) named one file twice, and neither had to be
 * the spelling on disk. Each component that is not listed exactly is
 * replaced by the one entry that equals it without regard to case. A
 * component whose directory cannot be listed, or that has no such single
 * entry, stays as the table spells it, so the path is still blocked. The
 * comparison lowercases both names; a file system's own folding of other
 * characters is not modeled, and such a name also stays as the table
 * spells it. */
function listedSpelling(directory: string, name: string): string {
  let path = directory;
  for (const part of name.split("/")) {
    let entries: string[] = [];
    try { entries = readdirSync(path); } catch { /* kept as spelled */ }
    const matches = entries.includes(part) ? [] : entries.filter((entry) => entry.toLowerCase() === part.toLowerCase());
    path = join(path, matches.length === 1 ? matches[0]! : part);
  }
  return path;
}

/** Every path the harness would load from `start` up to the project root
 * (the first directory that is a Git root, or the filesystem root). */
export function hermeticShadowPaths(agent: AgentId, start: string, maxBelow = HERMETIC_SHADOW_MAX_DIRECTORIES_BELOW): string[] {
  const table = HERMETIC_SHADOW_NAMES[agent];
  if (table === undefined) return [];
  const anyCase = new Set((table.anyCase ?? []).map((name) => name.toLowerCase()));
  const paths: string[] = [];
  let directory = start;
  for (;;) {
    for (const name of table.names) if (present(agent, directory, name)) paths.push(listedSpelling(directory, name));
    if (anyCase.size > 0) {
      // Names matched in any letter case need the listing: without it no
      // spelling can be ruled out, so the launch is refused, as the
      // clean-directory rule this replaced refused it.
      let entries: string[];
      try { entries = readdirSync(directory); } catch { return unreadable(agent, directory); }
      for (const name of entries.sort()) if (anyCase.has(name.toLowerCase())) paths.push(join(directory, name));
    }
    if (projectRoot(agent, directory) || dirname(directory) === directory) break;
    directory = dirname(directory);
  }
  // Joined without a spread into push(): the list below can be longer than the engine's argument limit.
  return [...new Set(table.below === undefined ? paths : paths.concat(shadowPathsBelow(agent, start, table.below, maxBelow)))];
}

/** How many directories the walk below the working directory lists. A
 * tree with more refuses the launch: a file in a directory the walk did
 * not list could not be ruled out or hidden (review 29, docs/isolation.md). */
export const HERMETIC_SHADOW_MAX_DIRECTORIES_BELOW = 5000;

/** Whether a directory that could not be listed can be left out of the
 * walk below the working directory. Only two cases leave nothing the
 * harness could load: the directory is gone, or this user cannot search
 * it, so the harness (the same user) cannot open a file in it by name
 * either. Everything else refuses the launch (`unreadable`): a directory
 * that is searchable but not listable can hold an instruction file the
 * harness opens by its known name. Refusing was chosen over blocking the
 * directory: a block depends on the sandbox accepting a path codemux
 * cannot inspect, and a refusal cannot leave a loadable file. */
function skippableBelow(agent: AgentId, directory: string, error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR") return true;
  if (code !== "EACCES" && code !== "EPERM") return unreadable(agent, directory);
  try { accessSync(directory, constants.X_OK); } catch { return true; }
  return unreadable(agent, directory);
}

/** The entries named in `names`, in any letter case, in the directories
 * under `start`, breadth first, at most HERMETIC_SHADOW_MAX_DIRECTORIES_BELOW
 * directories; a tree with more refuses the launch. A subdirectory that is
 * a link to a directory is listed through the link, once per target: a
 * harness that opens `<link>/GEMINI.md` by the path as written reads the
 * target's file, and scode blocks the link path and its target (review
 * 30). `.git` is not entered. A subdirectory that cannot be listed
 * refuses the launch, unless it is gone or cannot be searched either
 * (skippableBelow). */
function shadowPathsBelow(agent: AgentId, start: string, names: readonly string[], limit: number): string[] {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  const paths: string[] = [];
  const queue = [start];
  const seen = new Set<string>([realDirectory(start) ?? start]);
  for (let index = 0; index < queue.length; index += 1) {
    if (index >= limit) {
      throw new UsageRefusalError(`${agent} --hermetic found more than ${limit} directories below ${start}, so it cannot rule out or hide ` +
        "project instruction files in all of them; run it from a directory with fewer subdirectories (--cwd)");
    }
    const directory = queue[index]!;
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch (error) {
      if (skippableBelow(agent, directory, error)) continue;
      throw error;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (directory !== start && wanted.has(entry.name.toLowerCase())) paths.push(join(directory, entry.name));
      if (entry.name === ".git" || !(entry.isDirectory() || entry.isSymbolicLink())) continue;
      const path = join(directory, entry.name);
      const real = realDirectory(path);
      // A link that leads to no directory holds nothing to load. A directory
      // already listed under another name (a link to an ancestor, two links
      // to one target) is skipped, which also ends a cycle of links.
      if (real === null ? entry.isSymbolicLink() : seen.has(real)) continue;
      if (real !== null) seen.add(real);
      queue.push(path);
    }
  }
  return paths;
}

/** The real path of `path` when it is a directory or a link to one, else null. */
function realDirectory(path: string): string | null {
  try { return statSync(path).isDirectory() ? realpathSync(path) : null; } catch { return null; }
}

/** Adds the blocks for one hermetic launch. The caller's own blocks are
 * recorded first, so the launcher's additions are never mistaken for them. */
export function shadowHermeticInstructions(request: RunRequest, sandbox: SandboxOptions | undefined): void {
  if (sandbox === undefined || !shadowsHermeticInstructions(request)) return;
  const start = validateWorkingDirectory(request.cwd) ?? process.cwd();
  const paths = hermeticShadowPaths(request.agent, start);
  if (paths.length === 0) return;
  sandbox.callerBlockPaths ??= sandbox.blockPaths ?? [];
  sandbox.blockPaths = [...new Set([...(sandbox.blockPaths ?? []), ...paths])];
  // Checked against the writable grants once they are known (src/sandbox.ts).
  sandbox.instructionBlockPaths = [...new Set([...(sandbox.instructionBlockPaths ?? []), ...paths])];
}

/** One turn's sandbox options for a session that starts a process per
 * turn: the session's options with the blocks computed again now. The
 * blocks from the session's start stay, and an instruction file created
 * since (by an earlier turn, or by anyone else) is hidden from this turn.
 * A copy is returned; the session's own options are not changed. */
export function turnShadowedSandboxOptions(sandbox: SandboxOptions, request: RunRequest): SandboxOptions {
  if (!shadowsHermeticInstructions(request)) return sandbox;
  const turn: SandboxOptions = { ...sandbox, blockPaths: [...(sandbox.blockPaths ?? [])],
    ...(sandbox.callerBlockPaths === undefined ? {} : { callerBlockPaths: [...sandbox.callerBlockPaths] }) };
  shadowHermeticInstructions(request, turn);
  return turn;
}
