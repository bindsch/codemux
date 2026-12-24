/**
 * The model settings of an OpenHands turn over ACP.
 *
 * A headless turn takes a selected model and a provider override from the
 * environment, through `--override-with-envs` (LLM_MODEL, LLM_BASE_URL,
 * LLM_API_KEY). The ACP server accepts the flag and never applies it:
 * OpenHands CLI 1.16.0 passes it to the headless and terminal entry points
 * only (entrypoint.py), and the ACP agent loads the stored agent without
 * it (acp_impl/agent/local_agent.py `load_agent_specs(...)`, no
 * `env_overrides_enabled`). Without stored settings it answers
 * `session/new` with "Authentication required".
 *
 * So the three values go where the ACP agent does read them, the
 * `agent_settings.json` of the turn's persistence directory:
 *
 * - a hermetic session: the file in the session's private home, which
 *   codemux already writes before every turn (openhands-turn.ts);
 * - every other session: a private persistence directory for the turn,
 *   the one a plain `--effort` turn uses (src/openhands-plain-settings.ts),
 *   linked to the operator's or the caller's directory and removed when
 *   the turn ends. The conversations stay where they were.
 *
 * The file is mode 0600 in a directory of mode 0700. An override's key is
 * in the turn's environment as well, as on every OpenHands launch with an
 * override. A session with neither a selected model nor an override
 * changes nothing: the ACP agent reads the stored agent itself.
 */
import { join } from "node:path";
import type { RunContext } from "../adapters/base.js";
import { loginHome } from "../harness-health.js";
import { openhandsDirs } from "../harness-state-roots.js";
import { readUtf8FileBounded } from "../file-io.js";
import { OPENHANDS_AGENT_SETTINGS, plantOpenhandsAgentSettings } from "../openhands-agent-settings.js";
import { createOpenhandsPlainPersistence, readOpenhandsStoredAgent } from "../openhands-plain-settings.js";
import type { TurnProviderExtras } from "./turn-driver-types.js";

type Json = Record<string, unknown>;
const record = (value: unknown): Json | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : null);

/** The `llm` fields the turn's environment names. */
export function openhandsEnvLlm(env: Readonly<Record<string, string | undefined>>): Json {
  const llm: Json = {};
  if (env["LLM_MODEL"]) llm["model"] = env["LLM_MODEL"];
  if (env["LLM_BASE_URL"]) llm["base_url"] = env["LLM_BASE_URL"];
  if (env["LLM_API_KEY"]) llm["api_key"] = env["LLM_API_KEY"];
  return llm;
}

/** A stored agent with the environment's values in its LLM and its condenser's LLM, as `--override-with-envs` applies them. */
export function openhandsAgentWithLlm(stored: Json | null, patch: Json): string {
  const agent: Json = stored === null ? {} : structuredClone(stored);
  agent["llm"] = { usage_id: "agent", ...(record(agent["llm"]) ?? {}), ...patch };
  const condenser = record(record(agent["condenser"])?.["llm"]);
  if (condenser !== null) Object.assign(condenser, patch);
  return JSON.stringify(agent);
}

function readSettings(directory: string): Json | null {
  try { return record(JSON.parse(readUtf8FileBounded(join(directory, OPENHANDS_AGENT_SETTINGS), { maxBytes: 1024 * 1024, label: OPENHANDS_AGENT_SETTINGS }))); }
  catch { return null; }
}

export interface OpenhandsAcpSettingsInput {
  /** The turn's prepared context: a private persistence directory made here is finalized with it. */
  prepared: RunContext;
  extras: TurnProviderExtras;
  /** The turn's environment. */
  env: Readonly<Record<string, string | undefined>>;
  /** The session's private home, for a hermetic session. */
  privateHome: string | null;
  /** The caller-owned home (`--harness-home`). */
  callerHome: string | null;
  effort?: string | undefined;
}

/** Writes the settings file an ACP turn reads, when the environment names a model or an endpoint. */
export function prepareOpenhandsAcpSettings(input: OpenhandsAcpSettingsInput): void {
  const patch = openhandsEnvLlm(input.env);
  if (Object.keys(patch).length === 0) return;
  if (input.privateHome !== null) {
    const directory = join(input.privateHome, ".openhands");
    plantOpenhandsAgentSettings(directory, openhandsAgentWithLlm(readSettings(directory), patch));
    return;
  }
  let own = input.prepared.openhandsPlainPersistence;
  if (own === undefined) {
    const dirs = input.callerHome === null ? openhandsDirs(process.env, loginHome(process.env))
      : { persistence: join(input.callerHome, ".openhands"), conversations: join(input.callerHome, ".openhands", "conversations") };
    own = createOpenhandsPlainPersistence(dirs.persistence, dirs.conversations, readOpenhandsStoredAgent(dirs.persistence),
      String(patch["model"] ?? "codemux-placeholder"), input.effort === undefined ? {} : { effort: input.effort }, false, patch["api_key"] !== undefined);
    input.prepared.openhandsPlainPersistence = own;
  }
  plantOpenhandsAgentSettings(own.dir, openhandsAgentWithLlm(readSettings(own.dir), patch));
  input.extras.openhandsPersistenceDir = own.dir;
}
