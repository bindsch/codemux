import { lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { KimiPrintPolicy } from "./kimi-acp-home.js";
import { FileContentError, readFileBytesBounded } from "./file-io.js";
import { applyKimiCronRow, KIMI_CRON_FIRE_GRACE_MS, kimiCronNextFire, type KimiCronTask } from "./kimi-cron.js";
import { findKimiWireLog, MAX_KIMI_WIRE_BYTES } from "./kimi-wire-log.js";

/**
 * Print mode's rule for what follows the first turn, applied to a
 * `kimi acp` session from outside.
 *
 * `kimi -p` does not exit when its turn ends: while background tasks are
 * pending it stays alive so each completion steers a new main turn, and
 * it waits out an active goal (kimi-code run-v2-print.ts
 * applyPrintBackgroundPolicy). The ACP server runs the same engine, so
 * the same turns happen while its stdin stays open, but it reports none
 * of it: an ACP prompt settles on the first `turn.ended`, and events of a
 * turn no prompt drives are dropped (acp-server session.ts driverFor).
 * The session's wire logs hold the state print mode reads in process:
 * `task.started` and `task.terminated` per agent, and for the main agent
 * `turn.prompt`, `turn.ended`, `goal.*`, and each step's text parts.
 *
 * Print mode also waits for the next scheduled cron fire, and for the
 * turn it starts. The ACP server reports no fire time, so it is computed
 * here from the same inputs Kimi's cron service uses: the wire log's
 * `cron.add`, `cron.delete` and `cron.cursor` records and the task's
 * expression (kimi-cron.ts). The wait follows print mode's loop: until
 * the fire time plus five seconds for a turn to end, then the question
 * is asked again; a fire time that stays in the past twice means the
 * cron tick is not running, and the session stops waiting on cron. Like
 * print mode, this wait has no ceiling of its own: a recurring task holds
 * the run until its --timeout.
 * `drain` waits for the tasks like `steer`: suppressing the steered turns
 * is an in-process call with no ACP method.
 *
 * A task's completion steers its turn some time after the task's own
 * record: 272 ms in a live run on a loaded machine (2026-12-11), longer
 * than one poll. The session therefore does not count as finished while a
 * terminated main-agent task has no turn prompted for it, until the logs
 * have been unchanged for KIMI_ACP_STEER_GRACE_MS. A completion that
 * steers no turn (one the model already saw inside a turn) costs that wait.
 *
 * The wait is bounded against a record that never comes: when the logs
 * have not grown for KIMI_ACP_STALL_MS and no pending task's process is
 * alive, the session is taken as finished.
 */

export interface KimiAcpSessionState {
  /** Main-agent turns that ended, in log order. */
  ended: { turnId: unknown; reason: unknown }[];
  /** A main-agent turn was prompted and has not ended. */
  turnActive: boolean;
  /** Tasks started and not terminated, over every agent of the session. */
  pending: number;
  /** Main-agent tasks that terminated and have no turn prompted for them yet. */
  unsteered: number;
  /** Process ids those pending tasks recorded. */
  pids: number[];
  goalActive: boolean;
  /** Text of each step, per main-agent turn in log order. */
  texts: { turnId: string; text: string }[];
  /** Total log bytes read: an unchanged value means nothing was appended. */
  bytes: number;
  /** The main agent's scheduled cron tasks. */
  cron: KimiCronTask[];
}

type Row = Record<string, unknown>;

function rows(path: string, maxBytes: number): { rows: Row[]; bytes: number } {
  const label = `kimi file ${path}`;
  const bytes = readFileBytesBounded(path, { maxBytes, label, noFollow: true });
  // A last line still being written has no newline yet and is left for the
  // next read. It is cut off before decoding: the write can end inside a
  // multi-byte character, which the strict decoder refuses.
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, bytes.lastIndexOf(0x0a) + 1)); }
  catch { throw new FileContentError(`${label} must contain valid UTF-8`); }
  const lines = text.split("\n");
  lines.pop();
  const parsed: Row[] = [];
  for (const line of lines) {
    try {
      const row: unknown = JSON.parse(line);
      if (row !== null && typeof row === "object" && !Array.isArray(row)) parsed.push(row as Row);
    } catch { /* Not a record this reader uses; the result parser reports malformed logs. */ }
  }
  return { rows: parsed, bytes: bytes.length };
}

/** A log of another agent of the session exists and could not be read. */
export class KimiAgentLogError extends Error {}

/** True when nothing exists at `path`. The lookup follows no link. */
function logAbsent(path: string): boolean {
  try { lstatSync(path); return false; }
  catch (error) { return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? ""); }
}

/** Read the session state from the main agent's wire log and its sibling agents' logs. */
export function kimiAcpSessionState(mainWirePath: string, maxBytes = MAX_KIMI_WIRE_BYTES): KimiAcpSessionState {
  const state: KimiAcpSessionState = { ended: [], turnActive: false, pending: 0, unsteered: 0, pids: [], goalActive: false, texts: [], bytes: 0, cron: [] };
  const unsteered = new Set<string>();
  const cron = new Map<string, KimiCronTask>();
  const agents = dirname(dirname(mainWirePath));
  const tasks = new Map<string, unknown>();
  let prompted = 0;
  const steps = new Map<string, { turnId: string; text: string }>();
  for (const agent of readdirSync(agents).sort()) {
    const path = join(agents, agent, "wire.jsonl");
    let log: { rows: Row[]; bytes: number };
    try { log = rows(path, maxBytes); }
    catch (error) {
      // An entry with no log (an agent directory before its first record,
      // a plain file) has no state. A log that exists and cannot be read
      // fails the read like the main log: skipping it would drop its
      // `task.started` rows, and the session would read as finished while
      // that task runs (review 26).
      if (path === mainWirePath) throw error;
      if (logAbsent(path)) continue;
      throw new KimiAgentLogError(error instanceof Error ? error.message : String(error));
    }
    state.bytes += log.bytes;
    for (const row of log.rows) {
      const info = row.info as { taskId?: unknown; pid?: unknown } | undefined;
      if (row.type === "task.started" && typeof info?.taskId === "string") tasks.set(`${agent}/${info.taskId}`, info.pid);
      else if (row.type === "task.terminated" && typeof info?.taskId === "string") tasks.delete(`${agent}/${info.taskId}`);
      if (path !== mainWirePath) continue;
      if (row.type === "task.terminated" && typeof info?.taskId === "string") unsteered.add(info.taskId);
      applyKimiCronRow(cron, row);
      if (row.type === "turn.prompt") {
        prompted++;
        const origin = row.origin as { kind?: unknown; taskId?: unknown } | undefined;
        // A task prompt, or one with no origin recorded, that names no task answers the oldest completion.
        if (origin === undefined || origin.kind === "task") unsteered.delete(typeof origin?.taskId === "string" ? origin.taskId : [...unsteered][0] ?? "");
      }
      else if (row.type === "turn.ended") state.ended.push({ turnId: row.turnId, reason: row.reason });
      else if (row.type === "goal.create") state.goalActive = (row.status ?? "active") === "active";
      else if (row.type === "goal.update" && row.status !== undefined) state.goalActive = row.status === "active";
      else if (row.type === "goal.clear") state.goalActive = false;
      else if (row.type === "context.append_loop_event") {
        const event = row.event as { type?: unknown; turnId?: unknown; step?: unknown; part?: { type?: unknown; text?: unknown } } | undefined;
        if (event?.type !== "content.part" || event.part?.type !== "text" || typeof event.part.text !== "string") continue;
        const key = `${String(event.turnId)}/${String(event.step)}`;
        const step = steps.get(key) ?? { turnId: String(event.turnId), text: "" };
        step.text += event.part.text;
        steps.set(key, step);
      }
    }
  }
  state.turnActive = prompted > state.ended.length;
  state.pending = tasks.size;
  state.unsteered = unsteered.size;
  state.pids = [...tasks.values()].filter((pid): pid is number => typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0);
  state.texts = [...steps.values()];
  state.cron = [...cron.values()];
  return state;
}

export const KIMI_ACP_SETTLE_POLL_MS = 150;
/** How long the first turn's own `turn.ended` may lag the prompt response in the log. */
const FLUSH_GRACE_MS = 5000;

/** How long the logs may stay unchanged, with no live task process, while a
 * turn, a goal or a task still reads as pending. A model call writes
 * nothing while it runs, so the bound is minutes, not seconds. */
export const KIMI_ACP_STALL_MS = 300_000;

/** How long the logs must stay unchanged before a terminated task with no
 * steered turn stops holding the session open. */
export const KIMI_ACP_STEER_GRACE_MS = 10_000;

/** How long reads of a log that was read before may keep failing before the
 * run fails. A read that fails once (a file replaced between the lookup and
 * the open) succeeds on a later poll; one that fails this long does not. */
export const KIMI_ACP_READ_RETRY_MS = 10_000;

export interface KimiAcpSettleResult { failure?: string; warning?: string; texts: string[] }

/** Stops the wait. With `readTexts`, a wait that had not finished reads the
 * logs once more and returns the text of the later turns that completed. */
export type KimiAcpSettleStop = (options?: { readTexts?: boolean }) => string[];

/** The text of each step of the turns after the first. `completedOnly`
 * leaves out a turn that has not ended as completed. */
function laterTexts(state: KimiAcpSessionState | null, completedOnly: boolean): string[] {
  if (state === null) return [];
  const first = String(state.ended[0]?.turnId);
  const completed = new Set(state.ended.filter((turn) => turn.reason === "completed").map((turn) => String(turn.turnId)));
  return state.texts.filter((step) => step.turnId !== first && (!completedOnly || completed.has(step.turnId))).map((step) => step.text);
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Wait until print mode would have exited, then report the text of the
 * turns that ran after the first. `done` is called exactly once. */
export function settleKimiAcpSession(kimiHome: string, sessionId: string, policy: KimiPrintPolicy,
  done: (result: KimiAcpSettleResult) => void, pollMs = KIMI_ACP_SETTLE_POLL_MS, stallMs = KIMI_ACP_STALL_MS,
  steerGraceMs = KIMI_ACP_STEER_GRACE_MS, readRetryMs = KIMI_ACP_READ_RETRY_MS): KimiAcpSettleStop {
  const started = Date.now();
  let lastRead: KimiAcpSessionState | null = null;
  let failingSince: number | null = null;
  let quietBytes = -1, quietAt = started;
  let grownBytes = -1, grownAt = started;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const notes: string[] = [];
  let cronWedged = false, lastPastFireAt: number | undefined;
  let cronHold: { until: number; ended: number } | null = null;
  /** Print mode's cron step: true while the session waits for a fire or for the turn it starts. */
  const cronHolds = (state: KimiAcpSessionState): boolean => {
    if (cronWedged) return false;
    const now = Date.now();
    if (cronHold !== null) {
      if (state.ended.length === cronHold.ended && now < cronHold.until) return true;
      cronHold = null; // a turn ended or the wait ran out: the fire time is asked again
    }
    const fireAt = kimiCronNextFire(state.cron, now, policy.cronNoJitter === true);
    if (fireAt === null) return false;
    if (fireAt <= now && lastPastFireAt === fireAt) {
      cronWedged = true;
      notes.push("kimi acp cron wait: the next fire time stayed in the past, so the cron tick is not running; no longer waiting on cron");
      return false;
    }
    if (fireAt <= now) lastPastFireAt = fireAt;
    cronHold = { until: Math.max(fireAt, now) + (policy.cronGraceMs ?? KIMI_CRON_FIRE_GRACE_MS), ended: state.ended.length };
    return true;
  };
  const finish = (state: KimiAcpSessionState | null, extra: Omit<KimiAcpSettleResult, "texts"> = {}): void => {
    stopped = true;
    const warning = [...notes, ...(extra.warning === undefined ? [] : [extra.warning])].join("; ");
    if (warning !== "") extra = { ...extra, warning };
    done({ ...extra, texts: laterTexts(state, false) });
  };
  const tick = (): void => {
    if (stopped) return;
    let state: KimiAcpSessionState | null = null;
    try {
      state = lastRead = kimiAcpSessionState(findKimiWireLog(kimiHome, sessionId));
      failingSince = null;
    } catch (error) {
      // Before the first read the log may not be written yet: read again,
      // within the flush grace below. After it, a failed read says nothing
      // about the session: it is retried, and one that keeps failing (a log
      // over the size limit, an unreadable file) fails the run. Ending as a
      // success here would drop the steered turns' text (review 15).
      // Another agent's log that cannot be read is the same failure at any
      // time: the result parser reads the main log only and would not report it.
      if (lastRead !== null || error instanceof KimiAgentLogError) {
        failingSince ??= Date.now();
        if (Date.now() - failingSince < readRetryMs) { timer = setTimeout(tick, pollMs); return; }
        finish(lastRead, { failure: `kimi acp session log could not be read for ${Math.round(readRetryMs / 1000)}s, so the end of the session is unknown: ${error instanceof Error ? error.message : String(error)}` });
        return;
      }
    }
    const waited = Date.now() - started;
    if (state === null || state.ended.length === 0) {
      // No log was ever read, or it holds no ended turn: there is no state
      // to wait on, and the result parser reports a missing or unreadable log.
      if (waited >= FLUSH_GRACE_MS) { finish(state); return; }
    } else {
      const failed = state.ended.slice(1).find((turn) => turn.reason !== "completed");
      if (failed) { finish(state, { failure: `kimi acp steered turn ended as ${JSON.stringify(failed.reason)}` }); return; }
      const tasks = policy.mode !== "exit" && state.pending > 0;
      // The cron step comes before the mode's own rules and has no ceiling, as in print mode's loop.
      if (!state.turnActive && !state.goalActive && cronHolds(state)) {
        quietBytes = -1; grownBytes = state.bytes; grownAt = Date.now();
        timer = setTimeout(tick, pollMs);
        return;
      }
      if (waited >= policy.ceilingMs) { finish(state, { warning: `kimi acp background wait ceiling reached (${Math.round(policy.ceilingMs / 1000)}s), finishing` }); return; }
      if (!state.turnActive && tasks && policy.mode === "steer" && state.ended.length - 1 >= policy.maxTurns) {
        finish(state, { warning: `kimi acp steer max turns reached (${policy.maxTurns}), finishing` }); return;
      }
      if (!state.turnActive && !state.goalActive && !tasks) {
        // A completion steers its turn after the task record: quiescence
        // counts only when a second read finds nothing appended, and with
        // a completion still unsteered only after the steer grace.
        const awaited = policy.mode !== "exit" && state.unsteered > 0;
        if (quietBytes !== state.bytes) { quietBytes = state.bytes; quietAt = Date.now(); }
        else if (!awaited || Date.now() - quietAt >= steerGraceMs) { finish(state); return; }
      } else {
        quietBytes = -1;
        if (state.bytes !== grownBytes || state.pids.some(alive)) { grownBytes = state.bytes; grownAt = Date.now(); }
        else if (Date.now() - grownAt >= stallMs) {
          finish(state, { warning: `kimi acp session wrote nothing for ${Math.round(stallMs / 1000)}s with work still recorded as pending, finishing` }); return;
        }
      }
    }
    timer = setTimeout(tick, pollMs);
  };
  tick();
  return (options) => {
    const waiting = !stopped;
    stopped = true; clearTimeout(timer);
    if (!waiting || options?.readTexts !== true) return [];
    // The run is ending before the wait did (its timeout, a signal). The
    // turns that completed meanwhile are in the log and nowhere else, so
    // it is read once more; a read that fails keeps the last one.
    try { lastRead = kimiAcpSessionState(findKimiWireLog(kimiHome, sessionId)); } catch { /* keep the last read */ }
    return laterTexts(lastRead, true);
  };
}
