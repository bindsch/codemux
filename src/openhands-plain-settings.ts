/**
 * A private persistence directory for a plain (not hermetic) openhands
 * run that needs agent settings of its own: `--tools none` and `--effort`.
 *
 * OpenHands 1.16.0 (SDK 1.21.0) has no tool flag and no effort flag. Both
 * are fields of the agent it loads from
 * `<persistence dir>/agent_settings.json`: `include_default_tools` and
 * `filter_tools_regex` (src/openhands-agent-settings.ts), and
 * `llm.reasoning_effort`, whose values are low, medium, high, xhigh and
 * none (`openhands/sdk/llm/llm.py:358`). The persistence directory is
 * `OPENHANDS_PERSISTENCE_DIR`, else `~/.openhands`
 * (`openhands_cli/locations.py`).
 *
 * A plain run keeps the operator's configuration. The private directory
 * holds:
 *
 * - a link to every other entry of the operator's directory (MCP servers,
 *   hooks, skills, CLI settings, caches), so the run reads them as before;
 * - an `agent_settings.json` that is the operator's file, API key
 *   included, plus the fields this run asked for, mode 0600 in a
 *   directory of mode 0700.
 *
 * The key stays in a file and never enters the run's environment
 * (review round 9, O1). OpenHands builds the environment of every
 * terminal tool from the CLI process's own and removes only
 * `SESSION_API_KEY` (`sanitized_env`, `openhands/sdk/utils/command.py:18-51`,
 * called by `openhands/tools/terminal/terminal/subprocess_terminal.py:139`
 * and `tmux_terminal.py:69`; SDK 1.21.0, read 2026-12-11). An exported
 * `LLM_API_KEY` would reach every command the model runs and every
 * process those commands start. The private file is no more readable than
 * the operator's own `agent_settings.json`, which stores the same key in
 * plain text (`AgentStore.save`, `expose_secrets`) beside it: a tool that
 * can read one can read the other. The private directory is removed when
 * the run ends, and a directory a killed run left is removed by the next
 * launch's sweep (prepareRunDirParent).
 *
 * With a provider override the environment already carries the override's
 * key (`LLM_API_KEY`, read by `--override-with-envs`, which replaces the
 * key of the agent's LLM and of its condenser's LLM), so the private file
 * then omits the operator's stored secrets: the run does not need them.
 *
 * Conversations stay in the operator's directory
 * (`OPENHANDS_CONVERSATIONS_DIR`), so the transcript outlives the run. A
 * file the harness creates at the top of the private directory is removed
 * with it.
 *
 * `--tools none` needs more than the two agent fields. Any skill in
 * AgentSkills format makes the SDK attach `invoke_skill`, outside the
 * tool filter (`openhands/sdk/agent/base.py:489-500`; seen live on
 * 2026-12-11: a plain run with the two fields alone still declared
 * `invoke_skill`). Skills load from the public repository cache and the
 * user directories, all under HOME, and from the working tree
 * (src/openhands-skills.ts). So a `--tools none` run also gets a private
 * HOME that holds the private persistence directory and the planted empty
 * public-skill cache, links no `cache`, `skills` or `microagents` entry,
 * and is refused from a tree with project skill directories
 * (assertNoOpenhandsProjectSkillDirs).
 */

import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readUtf8FileBounded } from "./file-io.js";
import { prepareRunDirParent } from "./hermetic-home.js";
import { linkAccountKeychain } from "./darwin-keychain-home.js";
import { OPENHANDS_AGENT_SETTINGS, OPENHANDS_NO_TOOLS_REGEX } from "./openhands-agent-settings.js";
import { plantOpenhandsNoPublicSkills } from "./openhands-skills.js";
import { trackPrivateDir, untrackPrivateDir } from "./private-dir-signals.js";
import { runDirectoryPrefix } from "./run-directory-owner.js";
import { recordTrustedParent, removeUnderTrustedParentOrThrow, reportingHook } from "./safe-remove.js";
import { UsageRefusalError } from "./validation.js";

type Json = Record<string, unknown>;

/** The parent of the private directories, inside the operator's directory. */
export const OPENHANDS_RUN_PARENT = ".codemux-run";
const MAX_SETTINGS_BYTES = 1024 * 1024;
/** The secret fields of a stored LLM (`openhands/sdk/llm/llm.py`). */
const LLM_SECRETS = ["api_key", "aws_access_key_id", "aws_secret_access_key", "aws_session_token"];

export interface OpenhandsRunSettings {
  /** Remove every tool from the model request. */
  noTools?: boolean;
  /** The SDK's `reasoning_effort` value. */
  effort?: string;
}

/** Whether a run asks for agent settings of its own. */
export function openhandsNeedsSettings(settings: OpenhandsRunSettings): boolean {
  return settings.noTools === true || settings.effort !== undefined;
}

function record(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : null;
}

/** The operator's stored agent, or null when there is no settings file. */
export function readOpenhandsStoredAgent(persistenceDir: string): Json | null {
  const path = join(persistenceDir, OPENHANDS_AGENT_SETTINGS);
  let text: string;
  try { text = readUtf8FileBounded(path, { maxBytes: MAX_SETTINGS_BYTES, label: path }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new UsageRefusalError(`cannot read the openhands agent settings ${path}`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  const agent = record(parsed);
  if (agent === null) throw new UsageRefusalError(`the openhands agent settings ${path} are not a JSON object`);
  return agent;
}

/**
 * What a `--hermetic` run without a provider override carries into its
 * private home: the `llm` block of the operator's stored agent and nothing
 * else of it (no condenser, tools, MCP servers, hooks or skills). The block
 * holds the provider's model, base URL and key; it goes from the stored
 * file to the private file (mode 0600, removed with the home) and nowhere
 * else, by the rule in this file's header. Null when nothing is stored or
 * the stored agent names no model.
 */
export function openhandsHermeticLlm(persistenceDir: string): Json | null {
  const llm = record(readOpenhandsStoredAgent(persistenceDir)?.["llm"]);
  return llm !== null && typeof llm["model"] === "string" && llm["model"] !== "" ? { llm } : null;
}

function dropSecrets(llm: Json | null): void {
  if (llm !== null) for (const name of LLM_SECRETS) delete llm[name];
}

/** The private file's content: the stored agent (a placeholder agent when
 * nothing is stored) with the run's fields. `dropStoredSecrets` is set when
 * a provider override supplies the key through the environment. */
export function openhandsRunAgentSettings(stored: Json | null, model: string, settings: OpenhandsRunSettings,
  dropStoredSecrets = false): string {
  const agent: Json = stored === null ? { llm: { model, usage_id: "agent" } } : structuredClone(stored);
  const llm = record(agent["llm"]) ?? { model, usage_id: "agent" };
  agent["llm"] = llm;
  const condenser = record(record(agent["condenser"])?.["llm"]);
  if (dropStoredSecrets) { dropSecrets(llm); dropSecrets(condenser); }
  if (settings.effort !== undefined) {
    llm["reasoning_effort"] = settings.effort;
    if (condenser !== null) condenser["reasoning_effort"] = settings.effort;
  }
  if (settings.noTools === true) {
    agent["tools"] = [];
    agent["include_default_tools"] = [];
    agent["filter_tools_regex"] = OPENHANDS_NO_TOOLS_REGEX;
  }
  return JSON.stringify(agent);
}

/** Entries of the operator's directory a run without tools does not link:
 * each can hold skills, and a skill attaches a tool. */
const SKILL_ENTRIES = new Set(["cache", "skills", "microagents"]);
/** Project skill directories, relative to a search root (src/openhands-skills.ts). */
const PROJECT_SKILL_DIRS = [".agents/skills", ".openhands/skills", ".openhands/microagents"];

/** Refuses a plain `--tools none` launch from a tree with a project skill
 * directory, in any directory from `start` up to the Git root. */
export function assertNoOpenhandsProjectSkillDirs(start: string): void {
  for (let directory = start; ; directory = dirname(directory)) {
    for (const name of PROJECT_SKILL_DIRS) {
      let found = true;
      try { found = lstatSync(join(directory, name), { throwIfNoEntry: false }) !== undefined; } catch { /* unreadable: refuse */ }
      if (found) {
        throw new UsageRefusalError(
          `openhands --tools none cannot run from a tree with project skills: a skill attaches the invoke_skill tool; offending path: ${join(directory, name)}`);
      }
    }
    let root = true;
    // `exists()` in OpenHands follows a link, so a `.git` link to nothing does not end its search.
    try { root = existsSync(join(directory, ".git")); } catch { /* stop here */ }
    if (root || dirname(directory) === directory) return;
  }
}

export interface OpenhandsPlainPersistence {
  /** The run's private HOME, set only for a run without tools. */
  home?: string;
  /** The private persistence directory. */
  dir: string;
  /** The operator's conversations directory the run keeps writing to. */
  conversations: string;
  finalize: () => void;
}

/**
 * Creates the private directory under the operator's persistence
 * directory `source` and plants the run's settings file. `stored` is the
 * operator's agent (readOpenhandsStoredAgent). `dropStoredSecrets`: see
 * openhandsRunAgentSettings.
 */
export function createOpenhandsPlainPersistence(source: string, conversations: string, stored: Json | null,
  model: string, settings: OpenhandsRunSettings, printOnly = false, dropStoredSecrets = false): OpenhandsPlainPersistence {
  if (printOnly) {
    const preview = join(source, OPENHANDS_RUN_PARENT, "preview");
    return { ...(settings.noTools ? { home: preview } : {}), dir: join(preview, ".openhands"), conversations, finalize: () => {} };
  }
  const parent = prepareRunDirParent(source, OPENHANDS_RUN_PARENT);
  const parentRecord = recordTrustedParent(parent);
  const home = mkdtempSync(join(parent, runDirectoryPrefix()));
  chmodSync(home, 0o700);
  const dir = join(home, ".openhands");
  let finalized = false;
  const finalize = (): void => {
    if (finalized) return;
    removeUnderTrustedParentOrThrow(home, parentRecord, `the private openhands persistence directory ${home}`);
    finalized = true;
    process.off("exit", hook);
    untrackPrivateDir(hook);
  };
  const hook = reportingHook(finalize);
  process.once("exit", hook);
  trackPrivateDir(hook);
  try {
    mkdirSync(dir, { mode: 0o700 });
    if (settings.noTools) { linkAccountKeychain(home); plantOpenhandsNoPublicSkills(home); }
    if (lstatSync(source, { throwIfNoEntry: false })?.isDirectory()) {
      for (const name of readdirSync(source).sort()) {
        // Codemux's own run directories and the settings file stay out.
        if (name === OPENHANDS_AGENT_SETTINGS || name.startsWith(".codemux")) continue;
        if (settings.noTools && SKILL_ENTRIES.has(name)) continue;
        symlinkSync(join(source, name), join(dir, name));
      }
    }
    writeFileSync(join(dir, OPENHANDS_AGENT_SETTINGS), `${openhandsRunAgentSettings(stored, model, settings, dropStoredSecrets)}\n`, { mode: 0o600, flag: "wx" });
  } catch (error) { finalize(); throw error; }
  return { ...(settings.noTools ? { home } : {}), dir, conversations, finalize };
}
