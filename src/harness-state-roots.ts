/**
 * Where each turn-driven harness keeps its state, resolved in one place
 * for the adapters (run path) and the session registry (resume guard).
 *
 * Two different directories are resolved here:
 *
 * - The brand root (`brandStateRoot`, `droidBrandHome`, `piAgentDir`):
 *   the directory codemux puts its own private homes and files under.
 *   Every path codemux derives from it is passed to the harness as an
 *   absolute path, so it does not have to follow a redirect.
 * - The session store (`sessionStoreRoot`): the directory the harness
 *   process itself reads and writes its sessions in. The registry records
 *   it as `harness_home` for a plain session, and a resume compares it,
 *   so it must be the directory the child resolves from the environment
 *   it receives. A variable reaches the child only when the launch's
 *   sanitizer keeps it (`sanitizeEnvironment`): the XDG roots always,
 *   every other redirect only through `--pass-env`.
 *
 * A redirect that moves only a part of a store whose layout codemux does
 * not model is refused for a session: the record could not name the store.
 */

import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { sanitizeEnvironment } from "./environment.js";
import { loginHome } from "./harness-health.js";
import { UsageRefusalError } from "./validation.js";

type Environment = Readonly<Record<string, string | undefined>>;

/** The harnesses whose sessions run one process per turn or one ACP
 * process (src/session/turn-driver-core.ts, TurnAgentId). */
export type StateRootAgent =
  | "cline" | "cursor" | "droid" | "pi" | "qwen" | "gemini" | "copilot" | "goose" | "openhands";

const PI_AGENT_DIR = "PI_CODING_AGENT_DIR";

const BRAND_SEGMENTS: Readonly<Record<StateRootAgent, readonly string[]>> = {
  cline: [".cline"],
  cursor: [".cursor"],
  droid: [".factory"],
  pi: [".pi", "agent"],
  qwen: [".qwen"],
  gemini: [".gemini"],
  copilot: [".copilot"],
  goose: [".config", "goose"],
  openhands: [".openhands"],
};

/** The harness's default brand directory under a home directory. */
export function brandStateRoot(agent: StateRootAgent, home: string): string {
  return join(home, ...BRAND_SEGMENTS[agent]);
}

/** The home an adapter resolves for Droid and Pi: the configured home
 * directory, else an absolute HOME, else the account's home. */
function adapterHome(agent: string, homeDirectory: string | undefined, environment: Environment): string {
  if (homeDirectory !== undefined && !isAbsolute(homeDirectory)) {
    throw new Error(`${agent} home directory must be an absolute path`);
  }
  const home = homeDirectory ?? environment.HOME;
  return home && isAbsolute(home) ? home : homedir();
}

/** Droid's brand home for codemux's own files (adapters/droid.ts). */
export function droidBrandHome(homeDirectory: string | undefined, environment: Environment): string {
  return brandStateRoot("droid", adapterHome("Droid", homeDirectory, environment));
}

/**
 * Pi's agent directory: a passed-through PI_CODING_AGENT_DIR, which must
 * be absolute (pi would resolve a relative one against the working
 * directory), else `<home>/.pi/agent`. An unset or empty value means no
 * relocation. The value is used exactly as the child receives it.
 */
export function piAgentDir(
  homeDirectory: string | undefined,
  environment: Environment,
  passthroughEnv: readonly string[]
): string {
  const base = adapterHome("Pi", homeDirectory, environment);
  const configured = environment[PI_AGENT_DIR];
  if (passthroughEnv.includes(PI_AGENT_DIR) && configured) {
    if (!isAbsolute(configured)) {
      // A caller mistake at the flag boundary: exit 64 at validation,
      // before the quota gate or any "Running with" line.
      throw new UsageRefusalError(`passed-through ${PI_AGENT_DIR} must be an absolute path`);
    }
    return configured;
  }
  return brandStateRoot("pi", base);
}

/** OpenHands's persistence and conversations directories as the given
 * environment resolves them (openhands_cli/locations.py, 1.16.0):
 * OPENHANDS_CONVERSATIONS_DIR, else `conversations` under
 * OPENHANDS_PERSISTENCE_DIR, else under `<home>/.openhands`. */
export function openhandsDirs(environment: Environment, home: string): { persistence: string; conversations: string } {
  const persistence = environment.OPENHANDS_PERSISTENCE_DIR || brandStateRoot("openhands", home);
  return { persistence, conversations: environment.OPENHANDS_CONVERSATIONS_DIR || join(persistence, "conversations") };
}

/** Goose's data directory, which holds its session store
 * (`sessions/sessions.db`), as the given environment resolves it
 * (crates/goose/src/config/paths.rs, 1.50.1): `data` directly under
 * GOOSE_PATH_ROOT, else `goose` under an absolute XDG_DATA_HOME, else
 * `<home>/.local/share/goose`. A relative XDG_DATA_HOME is ignored, as
 * the XDG specification requires. */
export function gooseDataDir(environment: Environment, home: string): string {
  if (environment.GOOSE_PATH_ROOT) return join(environment.GOOSE_PATH_ROOT, "data");
  const xdg = environment.XDG_DATA_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(home, ".local", "share"), "goose");
}

/** Redirects that move a part of the store whose resulting layout
 * codemux does not model. A session refuses them when they would reach
 * the child: the recorded directory could not identify the store. */
const UNMODELED_STORE_REDIRECTS: Readonly<Partial<Record<StateRootAgent, readonly string[]>>> = {
  // Cline cli-v3.0.74 shared/src/storage/paths.ts:91-166,431-452: each
  // of these outranks CLINE_DIR for the session data.
  cline: ["CLINE_DATA_DIR", "CLINE_SANDBOX_DATA_DIR", "CLINE_SESSION_DATA_DIR", "CLINE_DB_DATA_DIR", "CLINE_TASKS_DB_PATH"],
  goose: ["GOOSE_DATA_DIR", "GOOSE_STATE_DIR"],
};

/** The whole-store redirect each harness reads, for the refusal text. */
const WHOLE_STORE_REDIRECT: Readonly<Partial<Record<StateRootAgent, string>>> = {
  cline: "CLINE_DIR",
  goose: "GOOSE_PATH_ROOT",
};

function defined(environment: Environment): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(environment)) {
    if (value !== undefined) result[name] = value;
  }
  return result;
}

function absolute(name: string, value: string): string {
  if (!isAbsolute(value) || value.includes("\0")) {
    throw new UsageRefusalError(`passed-through ${name} must be an absolute path without NUL bytes for a session`);
  }
  return value;
}

/**
 * The directory a PLAIN session's harness process keeps its sessions in,
 * as that process resolves it. The registry records this value and every
 * resume compares it (src/session/registry/resume.ts), so two launches
 * get the same value exactly when the child reads the same store.
 *
 * `cwd` is the directory Qwen resolves a relative QWEN_HOME or
 * QWEN_RUNTIME_DIR against.
 */
export function sessionStoreRoot(
  agent: StateRootAgent,
  environment: Environment,
  passthroughEnv: readonly string[],
  cwd: string = process.cwd()
): string {
  // Exactly the names the launch keeps for the child.
  const child = sanitizeEnvironment(agent, defined(environment), passthroughEnv);
  const home = loginHome(environment as NodeJS.ProcessEnv);
  for (const name of UNMODELED_STORE_REDIRECTS[agent] ?? []) {
    if (child[name]) {
      throw new UsageRefusalError(
        `${agent} sessions refuse --pass-env ${name}: it moves a part of the session store that the session record ` +
          `cannot name; move the whole store with ${WHOLE_STORE_REDIRECT[agent]} instead`
      );
    }
  }
  const redirect = (name: string): string | undefined => child[name] ? absolute(name, child[name]) : undefined;
  switch (agent) {
    case "cline":
      return redirect("CLINE_DIR") ?? brandStateRoot(agent, home);
    case "cursor":
      // Cursor 2026.11.05 index.js:414 reads CURSOR_CONFIG_DIR first.
      return redirect("CURSOR_CONFIG_DIR") ?? brandStateRoot(agent, home);
    case "droid": {
      // Droid 0.221.0: FACTORY_HOME_OVERRIDE, else HOME (src/droid-hermetic.ts).
      const base = redirect("FACTORY_HOME_OVERRIDE");
      return brandStateRoot(agent, base ?? home);
    }
    case "pi":
      return piAgentDir(undefined, { ...environment, HOME: home }, passthroughEnv);
    case "qwen": {
      // Qwen 0.24.0 chunk-ZYDMQCQP.js:480-541: the runtime directory holds
      // the sessions; it is QWEN_RUNTIME_DIR, else the Qwen home
      // (QWEN_HOME, else ~/.qwen). A relative value is read against the
      // process directory.
      const moved = child.QWEN_RUNTIME_DIR || child.QWEN_HOME;
      if (moved?.includes("\0")) throw new UsageRefusalError("a passed-through Qwen directory must not contain NUL bytes");
      return moved ? resolve(cwd, moved) : brandStateRoot(agent, home);
    }
    case "gemini": {
      // Gemini 0.60.0: homedir() prefers GEMINI_CLI_HOME (src/gemini-hermetic.ts).
      const base = redirect("GEMINI_CLI_HOME");
      return brandStateRoot(agent, base ?? home);
    }
    case "copilot":
      // COPILOT_HOME never reaches a child: the sanitizer forbids it.
      return brandStateRoot(agent, home);
    case "goose":
      if (child.GOOSE_PATH_ROOT) absolute("GOOSE_PATH_ROOT", child.GOOSE_PATH_ROOT);
      return gooseDataDir(child, home);
    case "openhands": {
      for (const name of ["OPENHANDS_PERSISTENCE_DIR", "OPENHANDS_CONVERSATIONS_DIR"]) redirect(name);
      return openhandsDirs(child, home).conversations;
    }
  }
}
