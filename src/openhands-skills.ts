/**
 * The skill channels of OpenHands 1.16.0 (SDK 1.21.0) that a private HOME
 * does not close, and what a hermetic launch does about each. Read in the
 * installed package on 2026-12-09; the public-skill finding is from a live
 * hermetic run that day, in which the model was offered `invoke_skill`.
 *
 * 1. Public skills. The CLI builds its agent context with
 *    `load_user_skills=True, load_public_skills=True`, hardcoded
 *    (`openhands_cli/stores/agent_store.py` _build_agent_context). Public
 *    skills are a clone of github.com/OpenHands/extensions under
 *    `Path.home()/.openhands/cache/skills/public-skills`, fetched at every
 *    start (`openhands/sdk/skills/skill.py` load_public_skills,
 *    `skills/utils.py` update_skills_repository). A fresh private HOME
 *    therefore downloads instructions from a public repository, and any
 *    skill in AgentSkills format makes the SDK attach `InvokeSkillTool`
 *    (`openhands/sdk/agent/base.py:489-500`), outside the tool filter.
 *    No flag, setting or variable turns the loading off.
 *
 *    The clone logic gives a way to end with no public skill
 *    (`openhands/sdk/git/cached_repo.py` _do_clone_or_update): when the
 *    cache path exists and holds a `.git` entry it is updated, not cloned,
 *    and a failed fetch keeps "the cached version"; load_public_skills
 *    then returns no skill when the path has no `skills` directory. The
 *    planted cache is that state: a `.git` FILE that names a directory
 *    that does not exist. Git stops on such a file with "not a git
 *    repository" and does not search the parent directories, so no fetch
 *    runs anywhere. Checked with the installed SDK: an agent context built
 *    under such a HOME holds no skill (scratch/parity/mcp/oh_skills_check.py).
 *
 * 2. Project skills. `load_project_skills(work_dir)` reads, in the working
 *    directory and the Git root, the instruction files `.cursorrules`,
 *    `agents.md`, `agent.md`, `claude.md` and `gemini.md` in any letter
 *    case (Skill.PATH_TO_THIRD_PARTY_SKILL_NAME, find_third_party_files),
 *    and the directories `.agents/skills`, `.openhands/skills` and
 *    `.openhands/microagents`. No switch stops it, so a hermetic launch
 *    refuses a tree that holds any of them.
 *
 * User skills (`~/.agents/skills`, `~/.openhands/skills`,
 * `~/.openhands/microagents`, installed skills) all resolve under HOME and
 * are absent from a private one.
 */

import { existsSync, lstatSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readUtf8FileBounded } from "./file-io.js";
import { ownDirectoryUnder } from "./openhands-private-dirs.js";
import { UsageRefusalError } from "./validation.js";

/** The public-skill cache path under a HOME. */
export function openhandsPublicSkillsCache(home: string): string {
  return join(home, ".openhands", "cache", "skills", "public-skills");
}

const STUB = "gitdir: ./codemux-no-public-skills\n";

/**
 * Plants the empty public-skill cache in a private HOME, or verifies the
 * one that is there. Called when a home is opened and again before every
 * session turn, because the turn child can write the cache: the directory
 * must still hold exactly the planted `.git` file with the planted content.
 * Anything else refuses. A rewritten file could name a real repository,
 * and a real clone there would be loaded. Every directory on the way is
 * checked to be a real directory of this user (openhands-private-dirs.ts).
 */
export function plantOpenhandsNoPublicSkills(home: string): void {
  const repo = openhandsPublicSkillsCache(home);
  const skills = ownDirectoryUnder(home, [".openhands", "cache", "skills"])!;
  if (lstatSync(repo, { throwIfNoEntry: false }) === undefined) {
    ownDirectoryUnder(skills, ["public-skills"]);
    writeFileSync(join(repo, ".git"), STUB, { mode: 0o600, flag: "wx" });
    return;
  }
  let planted = false;
  try {
    ownDirectoryUnder(skills, ["public-skills"], false);
    const entries = readdirSync(repo);
    planted = entries.length === 1 && entries[0] === ".git" &&
      lstatSync(join(repo, ".git")).isFile() &&
      readUtf8FileBounded(join(repo, ".git"), { maxBytes: 4096, label: "the planted skill cache", noFollow: true }) === STUB;
  } catch { planted = false; }
  if (!planted) throw new Error(`the openhands public skill cache in the private home is not the planted one: ${repo}`);
}

/** Lowercase names OpenHands loads as project instructions from a search root. */
const PROJECT_INSTRUCTION_NAMES = new Set([".cursorrules", "agents.md", "agent.md", "claude.md", "gemini.md"]);
/** Directories that hold project skills, hooks and microagents. */
const PROJECT_DIRECTORIES = new Set([".openhands", ".agents"]);
/** The usual spellings, looked up by name where a directory cannot be listed. */
const KNOWN_SPELLINGS = [".openhands", ".agents", ".cursorrules", "AGENTS.md", "agents.md", "AGENT.md", "agent.md",
  "CLAUDE.md", "claude.md", "GEMINI.md", "gemini.md"];

/**
 * Refuses a hermetic launch from a tree with a project instruction file or
 * skill directory, in any directory from `start` up to the Git root. The
 * instruction names are matched in any letter case, as OpenHands matches
 * them. A dangling link counts: OpenHands resolves it. A directory on the
 * way that cannot be listed refuses too: it may be searchable, so a file in
 * it can still be opened by name, and any letter case cannot be ruled out
 * without the listing.
 */
export function assertNoOpenhandsProjectSkills(start: string): void {
  let directory = start;
  for (;;) {
    const refuse = (path: string): never => {
      throw new UsageRefusalError(`openhands --hermetic requires a clean working directory owned by this run; offending path: ${path}`);
    };
    let entries: string[];
    try { entries = readdirSync(directory); } catch {
      // Name the file when a usual spelling is there; refuse either way.
      for (const name of KNOWN_SPELLINGS) {
        let found = false;
        try { found = lstatSync(join(directory, name), { throwIfNoEntry: false }) !== undefined; } catch { /* not searchable either */ }
        if (found) refuse(join(directory, name));
      }
      throw new UsageRefusalError(`openhands --hermetic cannot list ${directory}, so it cannot rule out project instruction files there; use a working tree this run can read`);
    }
    for (const name of entries.sort()) {
      if (PROJECT_INSTRUCTION_NAMES.has(name.toLowerCase()) || PROJECT_DIRECTORIES.has(name)) refuse(join(directory, name));
    }
    // OpenHands 1.16 ends its search where `(dir / ".git").exists()`, which follows a link: a `.git` link to nothing does not end it.
    if (existsSync(join(directory, ".git")) || dirname(directory) === directory) break;
    directory = dirname(directory);
  }
}
