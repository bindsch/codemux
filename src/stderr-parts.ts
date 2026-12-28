/**
 * Which part of a captured run's stderr is whose. The runner appends its own
 * diagnostic and notes to what the child wrote, and a caller that needs one
 * part (src/process-stderr-retry.ts) gets it from here. It never searches the
 * text: the child can write the same words, and a note can follow the line
 * that was last when the search was written.
 */
import type { RunResult } from "./types.js";

export interface StderrParts {
  /** What the child wrote, with the line end the runner added when more follows. */
  child: string;
  /** Why the runner ended the run: its timeout, a signal, or a stop rule's reason. */
  diagnostic: string;
  /** The runner's notes about what outlived the run. */
  notes: string;
}

const recorded = new WeakMap<RunResult, StderrParts>();

export const joinStderr = (parts: StderrParts): string => `${parts.child}${parts.diagnostic}${parts.notes}`;

/** Records the parts of `result.stderr`, which starts with their join. */
export function recordStderrParts(result: RunResult, parts: StderrParts): void { recorded.set(result, parts); }

/** What a stopped attempt leaves to print: everything but the diagnostic. */
export function stderrWithoutDiagnostic(result: RunResult): string {
  const parts = recorded.get(result);
  if (parts === undefined) return result.stderr;
  return `${parts.child}${parts.notes}${result.stderr.slice(joinStderr(parts).length)}`;
}

/** Puts another diagnostic in place of the runner's own. */
export function replaceDiagnostic(result: RunResult, diagnostic: string): void {
  const parts = recorded.get(result);
  if (parts === undefined) return;
  const added = result.stderr.slice(joinStderr(parts).length);
  const next = { ...parts, diagnostic };
  result.stderr = `${joinStderr(next)}${added}`;
  recorded.set(result, next);
}
