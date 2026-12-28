/**
 * The agents codemux no longer supports, in one table.
 *
 * Every place that takes an agent name answers a removed one from here: a
 * flag refuses with the reason and the replacement (exit 64), a configured
 * `defaultAgent` is a configuration error with the same text, and a leftover
 * key in one of the configuration's maps is ignored with a warning
 * (src/config.ts). Sessions and call records that an earlier version wrote
 * for a removed agent stay readable.
 */
import { join, resolve } from "node:path";
import { AGENT_IDS, type AgentId } from "./types.js";

export interface RemovedAgent {
  id: string;
  /** Why, as a clause that follows "because". */
  reason: string;
  replacement: AgentId;
  /** The replacement's product name. */
  replacementName: string;
  /** The first codemux version without the agent. */
  removedIn: string;
  /** usagemux still has a client of this name: the account outlives the agent. */
  usageClient?: boolean;
  /** The login files an earlier version linked into a caller-owned home
   * (`--harness-home`), below `directory` there. The operator's own files
   * are in the same directory of the home, or of the directory that the
   * variable `rootEnv` names. */
  logins?: { rootEnv: string; directory: string; files: readonly string[] };
}

export const REMOVED_AGENTS: readonly RemovedAgent[] = [
  {
    id: "gemini",
    reason: "the vendor ended the Gemini CLI for free, Pro and Ultra accounts on 2026-06-18",
    replacement: "agy",
    replacementName: "Antigravity CLI",
    removedIn: "3.0.0",
    usageClient: true,
    logins: { rootEnv: "GEMINI_CLI_HOME", directory: ".gemini", files: ["oauth_creds.json", "google_accounts.json"] },
  },
];

/** The client names of usagemux: the agent ids, and each removed agent whose
 * account usagemux still measures. Another agent can spend from it. */
export const USAGE_CLIENTS: readonly string[] =
  [...AGENT_IDS, ...REMOVED_AGENTS.filter((agent) => agent.usageClient).map((agent) => agent.id)];

export function isRemovedAgent(id: string): boolean {
  return REMOVED_AGENTS.some((agent) => agent.id === id);
}

/** What a user of a removed agent is told; null for any other name. */
export function removedAgentMessage(id: string): string | null {
  const agent = REMOVED_AGENTS.find((entry) => entry.id === id);
  if (agent === undefined) return null;
  return `agent '${id}' was removed in codemux ${agent.removedIn} because ${agent.reason}; ` +
    `use '${agent.replacement}' (${agent.replacementName}) instead`;
}

/** The refusal of a name that is no agent: the removal message, or the
 * list of agents on a second line. */
export function unknownAgentMessage(id: string): string {
  return removedAgentMessage(id) ?? `Unknown agent '${id}'\nAvailable agents: ${AGENT_IDS.join(", ")}`;
}

/** The places in a caller-owned home where an earlier version linked a
 * removed agent's login, each with the operator's file it led to. A relative
 * directory variable counts from the launch's working directory. */
export function removedAgentLogins(home: string, env: Readonly<Record<string, string | undefined>>, cwd: string): { relative: string; source: string }[] {
  return REMOVED_AGENTS.flatMap(({ logins }) => logins === undefined ? [] : logins.files.map((file) => ({
    relative: join(logins.directory, file),
    source: join(resolve(cwd, env[logins.rootEnv] || home), logins.directory, file),
  })));
}
