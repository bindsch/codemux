import { join } from "node:path";
import { readUtf8FileBounded, statEntryPresent } from "./file-io.js";
import { writeOwnedSync } from "./fs-durable.js";
import { parseKimiConfig, serializeKimiConfig } from "./kimi-hermetic.js";
import { MAX_KIMI_WIRE_BYTES, readBoundedKimiFile } from "./kimi-wire-log.js";

/**
 * What the Kimi ACP carrier does through the run's private config instead
 * of print-mode flags and print-mode code. `kimi acp` takes no
 * `--agent-file`, so `--tools none` rides the config; print mode's own
 * config defaults are written into it; and a failed turn ends an ACP
 * prompt with `end_turn`, so the failure is read from the wire log.
 */

const MAX_CONFIG_BYTES = 1024 * 1024;
type Table = Record<string, unknown>;

/** The one entry of the global tool allowlist under `--tools none`. Kimi
 * composes the layers with AND (agent/toolPolicy/evaluate.ts
 * isToolActiveComposed): a non-empty `[tools] enabled` admits a built-in
 * tool only by exact name and an MCP tool only by a matching `mcp__`
 * pattern, so one MCP-shaped name no server provides admits nothing,
 * whatever agent profile the session binds. */
export const KIMI_ACP_NO_TOOLS_ENTRY = "mcp__codemux_tools_none__none";

function readConfig(kimiHome: string): Table {
  const path = join(kimiHome, "config.toml");
  // An uninspectable file refuses instead of reading as empty: a write
  // would replace the config it could not read.
  const source = statEntryPresent(path, (code) => { throw new Error(`${path} could not be inspected (${code})`); })
    ? readUtf8FileBounded(path, { maxBytes: MAX_CONFIG_BYTES, label: "private Kimi config" }) : "";
  return parseKimiConfig(source);
}

function section(config: Table, name: string): Table {
  const value = config[name] ?? {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`private Kimi ${name} must be a table`);
  return value as Table;
}

/** Restrict a private Kimi home to no tools. The home is run-owned
 * (kimi-run-policy.ts createKimiPolicyHome), never the operator's. */
export function allowNoKimiTools(kimiHome: string): void {
  const config = readConfig(kimiHome);
  config.tools = { ...section(config, "tools"), enabled: [KIMI_ACP_NO_TOOLS_ENTRY] };
  writeOwnedSync(join(kimiHome, "config.toml"), serializeKimiConfig(config), 0o600);
}

/** Restrict a private Kimi home to the tools the entries admit: an exact
 * built-in name or an `mcp__` pattern each. An experiment run carried over
 * `kimi acp` uses it in place of the agent file's `tools` list. */
export function allowOnlyKimiTools(kimiHome: string, entries: readonly string[]): void {
  if (entries.length === 0) throw new Error("a Kimi tool allowlist needs at least one entry");
  const config = readConfig(kimiHome);
  config.tools = { ...section(config, "tools"), enabled: [...entries] };
  writeOwnedSync(join(kimiHome, "config.toml"), serializeKimiConfig(config), 0o600);
}

/** The four limits print mode lifts when the operator left them unset
 * (kimi-code agent-core-v2 agent/task/printDefaults.ts
 * applyPrintModeConfigDefaults): the shell task timeout, the step count
 * per turn, and the subagent and swarm timeouts, each 0 for unlimited.
 * Print mode sets them in memory; `kimi acp` has no such step, so the
 * same values go into the run's private config.toml, under the same rule:
 * a key the operator's file sets is left alone, and the shell task
 * timeout also yields to the legacy `[background]` table. An environment
 * binding still outranks the file, as it outranks print mode's default. */
export function applyKimiPrintDefaults(kimiHome: string): void {
  const config = readConfig(kimiHome);
  const fill = (name: string, key: string, legacy?: string): void => {
    const table = section(config, name);
    if (table[key] !== undefined || (legacy !== undefined && section(config, legacy)[key] !== undefined)) return;
    config[name] = { ...table, [key]: 0 };
  };
  fill("task", "bash_task_timeout_s", "background");
  fill("loop_control", "max_steps_per_turn");
  fill("subagent", "timeout_ms");
  fill("swarm", "timeout_ms");
  writeOwnedSync(join(kimiHome, "config.toml"), serializeKimiConfig(config), 0o600);
}

/** Print mode's rule for what follows the first turn (kimi-code
 * agent/task/configSection.ts resolvePrintBackgroundMode and
 * printDefaults.ts): `steer` waits while background tasks are pending,
 * `drain` waits for them, `exit` does not wait. */
export interface KimiPrintPolicy {
  mode: "exit" | "drain" | "steer"; ceilingMs: number; maxTurns: number;
  /** KIMI_CRON_NO_JITTER=1: cron tasks fire at their exact minute (kimi-cron.ts). */
  cronNoJitter?: boolean;
  /** The wait past a fire time for its turn; print mode's five seconds unless a test shortens it. */
  cronGraceMs?: number;
}

const MAX_TIMER_MS = 2 ** 31 - 1;

/** The policy from the run's private config and the environment bindings
 * Kimi reads (KIMI_CODE_BACKGROUND_*), which outrank the file. A value
 * Kimi's own schema would reject falls back to the default. */
export function kimiPrintPolicy(kimiHome: string, environment: NodeJS.ProcessEnv): KimiPrintPolicy {
  const config = readConfig(kimiHome);
  const task = { ...section(config, "background"), ...section(config, "task") };
  const positive = (name: string, value: unknown): number | undefined => {
    const text = environment[name]?.trim();
    const chosen = text !== undefined && /^\d+$/.test(text) ? Number(text) : value;
    return typeof chosen === "number" && Number.isSafeInteger(chosen) && chosen > 0 ? chosen : undefined;
  };
  const modes = ["exit", "drain", "steer"] as const;
  const named = [environment.KIMI_CODE_BACKGROUND_PRINT_BACKGROUND_MODE?.trim(), task.print_background_mode]
    .find((value): value is KimiPrintPolicy["mode"] => modes.includes(value as KimiPrintPolicy["mode"]));
  const keepAlive = environment.KIMI_CODE_BACKGROUND_KEEP_ALIVE_ON_EXIT?.trim().toLowerCase();
  const drain = keepAlive === "1" || keepAlive === "true" || (keepAlive === undefined && task.keep_alive_on_exit === true);
  const ceilingS = positive("KIMI_CODE_BACKGROUND_PRINT_WAIT_CEILING_S", task.print_wait_ceiling_s);
  return {
    mode: named ?? (drain ? "drain" : "steer"),
    ceilingMs: Math.min(ceilingS === undefined ? MAX_TIMER_MS : ceilingS * 1000, MAX_TIMER_MS),
    maxTurns: positive("KIMI_CODE_BACKGROUND_PRINT_MAX_TURNS", task.print_max_turns) ?? 100_000,
    cronNoJitter: environment.KIMI_CRON_NO_JITTER === "1",
  };
}

/** The failure of a session's main-agent turn, or null. Kimi's ACP
 * server maps a failed turn to the stop reason `end_turn` and only logs
 * the error (acp-server events-map.ts turnEndReasonToStopReason); the
 * wire log's durable `turn.ended` record keeps the real reason
 * (`completed`, `failed`, `blocked`, or a cancel). Every main turn
 * counts: print mode fails a run whose later, task-steered turn fails. A
 * log without the record proves nothing and is not a failure here. */
export function kimiAcpTurnFailure(wireLogPath: string): string | null {
  for (const line of readBoundedKimiFile(wireLogPath, MAX_KIMI_WIRE_BYTES).split(/\r?\n/)) {
    if (!line.includes('"turn.ended"')) continue;
    let record: unknown;
    try { record = JSON.parse(line); } catch { continue; }
    const ended = record as Table | null;
    if (ended?.type !== "turn.ended" || (ended.agentId !== undefined && ended.agentId !== "main") || ended.reason === "completed") continue;
    const error = ended.error as { code?: unknown; message?: unknown } | undefined;
    const detail = [error?.code, error?.message].filter((part) => typeof part === "string" && part !== "").join(": ");
    return `kimi acp turn ended as ${JSON.stringify(ended.reason)}${detail ? ` (${detail})` : ""}`;
  }
  return null;
}
