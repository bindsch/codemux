/**
 * How long codemux took before it started the agent, step by step. A start
 * that took long prints one line, so that it explains itself.
 */

import { scheduleUpkeep } from "./upkeep.js";

export const SLOW_START_MS = 10_000;

const steps: { name: string; ms: number }[] = [];
let reported = false;

/** Runs one step of the start and records how long it took. */
export async function startupStep<T>(name: string, step: () => Promise<T>): Promise<T> {
  const from = performance.now();
  try {
    return await step();
  } finally {
    if (!reported) steps.push({ name, ms: performance.now() - from });
  }
}

const seconds = (ms: number): string => `${(ms / 1_000).toFixed(1)} s`;

/** The line for a start that took `totalMs`, or null for a normal one. Time
 * in no step is named "other". */
export function slowStartLine(totalMs: number, parts: readonly { name: string; ms: number }[]): string | null {
  if (totalMs < SLOW_START_MS) return null;
  const other = totalMs - parts.reduce((sum, part) => sum + part.ms, 0);
  const shown = [...parts, { name: "other", ms: other }].filter((part) => part.ms >= 100);
  return `codemux: slow start: ${seconds(totalMs)} before the agent (${shown.map((part) => `${part.name} ${seconds(part.ms)}`).join(", ")})`;
}

const loadedAt = performance.now();

let ownProcess = false;

/** Called by the entry point: this process is one codemux command, so its
 * command began when the process did. */
export function markOwnProcess(): void {
  ownProcess = true;
}

/** When the running command began, on the clock of `performance.now()`: when
 * this program started. The process can be older: a script that ends with
 * `exec codemux run --timeout ...` hands its process over, and its own time
 * is not the command's. */
export const commandStartedAt = (own = ownProcess): number => own ? 0 : performance.now();

/** What is left of a time limit that began at `startedAt`, and the limit
 * itself for the message. With nothing left the agent must not start. */
export function timeLeft(limitMs: number | undefined, startedAt: number | undefined):
{ timeoutMs?: number; statedTimeoutMs?: number; expired?: boolean } {
  if (limitMs === undefined || startedAt === undefined) return { timeoutMs: limitMs };
  const left = Math.floor(limitMs - (performance.now() - startedAt));
  return { timeoutMs: Math.max(1, left), statedTimeoutMs: limitMs, ...(left < 1 ? { expired: true } : {}) };
}

let startDeadline = Infinity;

/** Sets when the time limit of the running command ends (Infinity: none).
 * It counts until the agent starts or the command ends; the command resets it.
 * Every check before the start takes its own bound through `startBound`, so
 * none outlasts the limit. */
export function limitStart(at: number): void {
  startDeadline = at;
}

/** `ms`, or what is left of the command's time limit when that is less. */
export const startBound = (ms: number): number => Math.max(1, Math.min(ms, Math.ceil(startDeadline - performance.now())));

/** Whether the limit ended before the agent was started. */
export const limitEndedBeforeStart = (): boolean => performance.now() >= startDeadline;

const afterStart: (() => void)[] = [];

/** Runs `task` once the agent's process has been started. */
export function afterAgentStarts(task: () => void): void {
  afterStart.push(task);
}

export const agentStarted = (): boolean => reported;

/** Called right before the agent's process is started. */
export function agentStarts(): void {
  limitStart(Infinity);
  scheduleUpkeep();
  // The start follows in this same turn of the event loop or soon after it.
  for (const task of afterStart.splice(0)) setTimeout(task, 0);
  if (reported) return;
  reported = true;
  // Inside another program the process is older than this command.
  if (!ownProcess) return;
  const line = slowStartLine(performance.now(), [{ name: "loading codemux", ms: loadedAt }, ...steps]);
  if (line !== null) console.error(line);
}
