/**
 * The goose session wiring: the per-turn spawn command and environment
 * over goose's own session ledger, the honest capability matrix, and the
 * turn parse shared with the run path. Pure functions only — all live
 * state lives in the launcher-owned driver (the turn-per-process table,
 * src/session/turn-per-process.ts).
 *
 * Wire facts pinned against the installed 1.50.1 binary (its `run
 * --help` text and its embedded strings, read 2026-11-09):
 *
 * - "--session-id: Session ID (e.g., '20250921_143022'). Specify a
 *   session ID to resume. Requires --resume." and the refusals "Error:
 *   --session-id can only be used with --resume flag" / "Cannot use
 *   --session-id without --resume". A session turn that RESUMES carries
 *   both flags; the turn that STARTS one carries neither, because goose
 *   mints the id itself — the deferred-identity
 *   model (the opencode/kimi one), not the codemux-minted one.
 * - Current IDs are a UTC date and an unpadded numeric counter (e.g.
 *   `20261111_1`), from v1.50.1 SessionStorage::create_session. Older
 *   date_time IDs such as the help's `20250921_143022` remain valid.
 * - `--output-format json` prints a pretty `{messages, metadata}` object.
 *   The startup banner supplies the session ID; JSON has no identity field.
 *   The command keeps that banner enabled. Source: goose-cli v1.50.1
 *   session/mod.rs JsonOutput and session/output.rs display_session_info.
 *   Legacy single-message captures with `session_id` remain accepted.
 * - The prompt is an argv value (`-t`), so the run path's argv byte
 *   bound is the per-turn cap the driver enforces before the ack.
 * - Model, autonomy, and effort ride the environment, never argv
 *   (GOOSE_MODEL, GOOSE_MODE, GOOSE_THINKING_EFFORT — the run adapter's
 *   getRunEnv), so the session's turn environment mirrors it exactly.
 */

import { sessionIdPattern } from "./id-pattern.js";
import { featureFloor } from "../harness-contracts.js";
import { parseGooseResultEnvelope } from "../result-envelope/goose.js";
import { emptyUsage } from "../result-envelope.js";
import { buildGoosePlaywrightExtension } from "../goose-playwright.js";
import type {
  AutonomyLevel,
  ReasoningEffort,
  ResultUsageBlock,
  ToolSelection,
} from "../types.js";
import type { SessionCapabilities } from "./protocol.js";

/** The session-only version floor (§4.3): 1.50.1, the installed binary
 * whose --resume/--session-id contract, id shape, and JSON output object
 * this command and parse are pinned against. */
export const GOOSE_SESSION_FLOOR = featureFloor("goose", "sessions");

/** Native date-counter IDs and older date_time IDs share this grammar.
 * Goose owns the mint; the first turn's banner supplies the identity. */
export const GOOSE_SESSION_ID_PATTERN = sessionIdPattern(/^\d{8}_\d+$/);

/**
 * Capability flags for goose sessions (§3.4): live input yes (one caller
 * input, one goose process), resume yes through goose's own session
 * ledger, and interrupt by stopping the turn's process (turn-driver.ts
 * stopTurnChild). Everything else honestly no — there is no steering
 * channel into a one-shot process, no deltas (the JSON object
 * is the turn's one complete message), no file-change frames, and usage
 * arrives only on the turn's final object, so it rides the per-turn
 * completion (the agy/claude contract), not a stream. Permissions yes:
 * a turn at `--auto low` runs over `goose acp`, where the approve mode
 * asks the caller (goose-acp.ts); `goose run` has nobody to ask.
 */
export function gooseSessionCapabilities(): SessionCapabilities {
  return {
    live_input: true,
    user_during_turn: false,
    steer: false,
    interrupt: true,
    permissions: true,
    deltas: false,
    file_changes: false,
    usage_stream: false,
    resume: true,
  };
}

/**
 * The session autonomy mapping, pinned here independently of the run
 * adapter's (the agy/aider session modules' convention): every turn's
 * environment carries the same GOOSE_MODE `run` sets, and a unit test
 * pins the two together so they cannot drift.
 */
export function gooseSessionMode(level: AutonomyLevel): string {
  switch (level) {
    case "read-only":
      return "chat";
    case "low":
      return "approve";
    case "medium":
      return "smart_approve";
    case "high":
      return "auto";
  }
}

/** The effort level's GOOSE_THINKING_EFFORT value: codemux's `none` maps
 * to the enum's `off` (the run adapter's rule; the binary's
 * ThinkingEffort enum is off/low/medium/high/max). */
export function gooseSessionEffortEnv(level: ReasoningEffort): string {
  return level === "none" ? "off" : level;
}

export interface GooseSessionEnv {
  autonomy: AutonomyLevel;
  model?: string;
  effort?: ReasoningEffort;
  /** The provider override's environment, already resolved by the caller
   * (the adapter's providerEnv) — threaded in so this module owns the
   * goose-specific spellings only and the override surface stays one
   * place. */
  providerEnv?: Record<string, string>;
}

/**
 * The per-turn environment: the run adapter's getRunEnv in the same
 * spelling (GOOSE_MODE always, GOOSE_MODEL and GOOSE_THINKING_EFFORT
 * when one applies, the provider override's variables when one is set),
 * so session turns and runs cannot drift.
 */
export function buildGooseSessionEnv(command: GooseSessionEnv): Record<string, string> {
  return {
    GOOSE_MODE: gooseSessionMode(command.autonomy),
    ...(command.model !== undefined ? { GOOSE_MODEL: command.model } : {}),
    ...(command.effort !== undefined
      ? { GOOSE_THINKING_EFFORT: gooseSessionEffortEnv(command.effort) }
      : {}),
    ...(command.providerEnv ?? {}),
  };
}

export interface GooseSessionCommand {
  /** The goose-minted session id to resume, or undefined to start fresh
   * (goose mints the id; the driver adopts it from the first turn's
   * output object). */
  resumeSessionId?: string;
  /** The turn's prompt (the -t value, author prefix applied). */
  prompt: string;
  /** The XDG env assignments of a HERMETIC session turn's private home
   * (src/goose-hermetic.ts): when present the command is wrapped in the
   * run path's env(1) shape, so session turns and hermetic runs cannot
   * drift. */
  hermeticEnvAssignments?: readonly string[];
  /** `--tools none` reapplied on EVERY turn: --no-profile (the run
   * path's carrier, src/adapters/goose.ts) so a resumed session keeps
   * the tool set the first turn promised. */
  tools?: ToolSelection;
  /** The sandbox-scoped Playwright stdio extension (src/goose-playwright.
   * ts) on every turn: owned and tested here; the shared turn threading
   * that carries the flag to this builder rides
   * scratch/fix/w4-shared.patch. */
  playwrightMcp?: boolean;
  /** The session's level, for the Playwright extension: below `medium`
   * its command is codemux's tool filter (playwright-code-filter.ts).
   * Unstated counts as below. */
  autonomy?: AutonomyLevel;
}

/**
 * The per-turn spawn command: `goose run`, the resume pair — both flags
 * or neither, the binary's own rule — the JSON output format, and the
 * prompt as the argv tail.
 */
export function buildGooseSessionCommand(command: GooseSessionCommand): string[] {
  const argv =
    command.hermeticEnvAssignments === undefined
      ? ["goose"]
      : ["env", ...command.hermeticEnvAssignments, "goose"];
  argv.push("run");
  if (command.resumeSessionId !== undefined) {
    argv.push("--resume", "--session-id", command.resumeSessionId);
  }
  argv.push("--output-format", "json");
  if (command.tools === "none") {
    argv.push("--no-profile");
  }
  if (command.playwrightMcp === true) {
    // The gate already refused playwright without --sandbox, so a session
    // that reaches here is sandboxed (the mcp.ts rule).
    argv.push(
      ...buildGoosePlaywrightExtension(true, {
        enabled: true, autonomy: command.autonomy,
        pathEnv: process.env.PATH ?? "",
      }).args
    );
  }
  argv.push("-t", command.prompt);
  return argv;
}

/** The per-turn command of an asking turn (acp-ask-mode.ts): the ACP
 * server, under the private home's assignments when the session has one.
 * The prompt and the session id travel inside the ACP connection. */
export function buildGooseAcpCommand(hermeticEnvAssignments?: readonly string[]): string[] {
  return [...(hermeticEnvAssignments === undefined ? [] : ["env", ...hermeticEnvAssignments]), "goose", "acp"];
}

/** Whether a turn's command is the ACP server. */
export function gooseCommandAsks(argv: readonly string[]): boolean {
  return argv.at(-2) === "goose" && argv.at(-1) === "acp";
}

/** What one turn's whole stdout resolves to: the run path's parser (the
 * final JSON object — answer text, usage, session id) plus the identity
 * check a session adds. */
export interface GooseSessionTurnParse {
  /** Native structured failure, when present. */
  failureReason?: string;
  answer: string | null;
  usage: ResultUsageBlock;
  /** The banner identity, or a legacy output object's session_id. */
  sessionId: string | null;
  /** True when the object named no session id at all: a fresh session's
   * first turn owes one (without it the session is untrackable — the
   * opencode rule), and a resumed turn breaks the pin. */
  noSessionId: boolean;
  /** True when the object named a session other than the one this turn
   * resumed — the driver fails the turn's identity, not just its shape. */
  wrongSession: boolean;
  /** True when stdout carried no JSON object at all (the driver's
   * tier-3 fatal: the launch ran with --output-format json). */
  noWire: boolean;
}

/**
 * Parse one turn's stdout: the run envelope parser folds the final
 * object, and this adds the session's two rules — the output must name a
 * session id (normally in the startup banner), and on a resumed turn
 * it must name the id codemux resumed (the kimi wrong-session rule).
 */
export function parseGooseSessionTurn(
  stdout: string,
  context: { knownSessionId: string | null }
): GooseSessionTurnParse {
  const parsed = parseGooseResultEnvelope(stdout);
  if (parsed === null) {
    return {
      answer: null,
      usage: emptyUsage(),
      sessionId: null,
      noSessionId: false,
      wrongSession: false,
      noWire: true,
    };
  }
  const sessionId = parsed.sessionId;
  return {
    answer: parsed.answer,
    ...(parsed.errorMessage === null ? {} : { failureReason: parsed.errorMessage }),
    usage: parsed.usage,
    sessionId,
    noSessionId: sessionId === null,
    wrongSession:
      sessionId !== null &&
      context.knownSessionId !== null &&
      sessionId !== context.knownSessionId,
    noWire: false,
  };
}

/** The two commands of a `--rebind-cwd` move (turn-driver-move.ts), under
 * the same private-home assignments as a turn. Goose 1.50.1: `session
 * export --format json` prints the session with its conversation
 * (commands/session.rs handle_session_export), and `session import
 * <file>` creates a new session in the document's `working_dir`
 * (session_manager.rs import_session: create_session(import.working_dir,
 * ...), then replace_conversation). The import opens its argument as a
 * file; /dev/stdin fails there when stdin is a socket (ENXIO). */
function gooseSessionManage(hermeticEnvAssignments: readonly string[] | undefined, words: readonly string[]): string[] {
  return [...(hermeticEnvAssignments === undefined ? [] : ["env", ...hermeticEnvAssignments]), "goose", "session", ...words];
}
export function buildGooseExportCommand(sessionId: string, hermeticEnvAssignments?: readonly string[]): string[] {
  return gooseSessionManage(hermeticEnvAssignments, ["export", "--session-id", sessionId, "--format", "json"]);
}
export function buildGooseImportCommand(path: string, hermeticEnvAssignments?: readonly string[]): string[] {
  return gooseSessionManage(hermeticEnvAssignments, ["import", path]);
}

/** The exported session with `cwd` as its working directory: the one
 * field codemux changes, in its own copy of the document. */
export function retargetGooseExport(exported: string, cwd: string): string {
  const start = exported.search(/^\{/m);
  let document: unknown = null;
  try { document = JSON.parse(start < 0 ? exported : exported.slice(start)); } catch { /* judged below */ }
  if (typeof document !== "object" || document === null || Array.isArray(document) ||
      typeof (document as Record<string, unknown>).working_dir !== "string") {
    throw new Error("the goose session export is not a session document with a working_dir");
  }
  return JSON.stringify({ ...document, working_dir: cwd });
}

/** The id `goose session import` prints: "Session imported:" and then
 * "<id> - <name>" (commands/session.rs handle_session_import). */
export function gooseImportedSessionId(stdout: string): string | null {
  const lines = stdout.replace(/\x1b\[[0-9;]*m/g, "").split("\n").map((line) => line.trim());
  const at = lines.indexOf("Session imported:");
  const id = at < 0 ? undefined : /^(\S+) - /.exec(lines[at + 1] ?? "")?.[1];
  return id !== undefined && GOOSE_SESSION_ID_PATTERN.test(id) ? id : null;
}
