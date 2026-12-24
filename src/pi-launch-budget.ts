/**
 * Pi's spend limit on a TUI launch and on a session.
 *
 * A headless run keeps `--max-budget-usd` with an extension codemux
 * writes for it (src/pi-budget.ts): Pi calls the extension's hooks around
 * every provider request, the extension adds the USD cost Pi reports for
 * each assistant message, and once the sum reaches the limit it aborts
 * the active request and every later one. Pi loads an extension the same
 * way in its TUI and in each turn process of a session, so the same
 * extension keeps the limit there.
 *
 * What differs from a run is the check afterwards. A run compares the
 * extension's evidence with the usage Pi's own JSON output reports. A TUI
 * prints no such output, so the evidence file is the only reading: its
 * charges give the launch's spend, and a `failure` record (a request Pi
 * reported without a cost or a price) is reported as one. A session's
 * turns do print it, and the turn parser reads it; the session's spend is
 * the evidence total, carried from turn to turn and from a resume's
 * record (session/session-spend.ts) through the extension's `spent`
 * start value.
 *
 * As on a run, the limit needs Pi's own model prices: a provider override
 * has none, and the flag is refused there.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { readUtf8FileBounded } from "./file-io.js";
import { piBudgetExtensionSource } from "./pi-budget.js";
import { createPiHermeticAgentDir } from "./pi-provider.js";

const MAX_EVIDENCE_BYTES = 1024 * 1024;

export interface PiEvidenceReading { spentUsd: number; charges: number; exhausted: boolean; failure: string | null }

/** What the extension's evidence says so far. `spentBefore` is the reading when it holds no charge. */
export function piEvidenceReading(evidence: string, limit: number, spentBefore = 0): PiEvidenceReading {
  let spentUsd = spentBefore, charges = 0, failure: string | null = null;
  for (const line of evidence.split("\n")) {
    if (line === "") continue;
    let record: { kind?: unknown; total?: unknown; message?: unknown };
    try { record = JSON.parse(line); } catch { failure ??= "the budget evidence holds a line that is not JSON"; continue; }
    // A charge whose total is not an amount is a charge codemux cannot count: the spend is then not known.
    if (record.kind === "charge" && !(typeof record.total === "number" && Number.isFinite(record.total) && record.total >= 0)) {
      charges += 1;
      failure ??= "the budget evidence holds a charge without a valid total";
    } else if (record.kind === "charge" && typeof record.total === "number") {
      charges += 1;
      // Each process's total starts at what the launch had spent before it, so the last one is the launch's.
      spentUsd = Math.max(spentUsd, record.total);
    } else if (record.kind === "failure") failure ??= typeof record.message === "string" ? record.message : "the budget extension failed";
  }
  return { spentUsd: Number(spentUsd.toFixed(6)), charges, exhausted: spentUsd >= limit, failure };
}

export interface PiLaunchBudget {
  /** The extension file a launch loads with `--extension`. */
  readonly extensionPath: string;
  /** Writes the extension for the next process of the launch, starting from what the launch spent so far. */
  write(): string;
  read(): PiEvidenceReading;
  finalize(): void;
}

/** The extension and its evidence file for one TUI launch or one session process, in a private directory under Pi's agent directory. */
export function openPiLaunchBudget(realAgentDir: string, limit: number, spentBefore = 0, printOnly = false): PiLaunchBudget {
  const directory = createPiHermeticAgentDir(realAgentDir, null, undefined, false, printOnly);
  const extensionPath = join(directory.path, "budget.mjs");
  const evidencePath = join(directory.path, "budget-evidence.jsonl");
  const read = (): PiEvidenceReading => {
    if (printOnly) return { spentUsd: spentBefore, charges: 0, exhausted: spentBefore >= limit, failure: null };
    try { return piEvidenceReading(readUtf8FileBounded(evidencePath, { maxBytes: MAX_EVIDENCE_BYTES, label: "Pi budget evidence", noFollow: true }), limit, spentBefore); }
    catch (error) { return { spentUsd: spentBefore, charges: 0, exhausted: false, failure: error instanceof Error ? error.message : String(error) }; }
  };
  const write = (): string => {
    if (!printOnly) writeFileSync(extensionPath, piBudgetExtensionSource(limit, evidencePath, read().spentUsd), { mode: 0o600 });
    return extensionPath;
  };
  try {
    if (!printOnly) writeFileSync(evidencePath, "", { mode: 0o600, flag: "wx" });
    write();
  } catch (error) { directory.finalize(); throw error; }
  return { extensionPath, write, read, finalize: () => directory.finalize() };
}

/** What the extension recorded over a launch, as stderr lines. */
export function piBudgetLines(reading: PiEvidenceReading, limit: number, launch: "TUI launch" | "session"): string[] {
  const lines = [`codemux: pi budget: ${reading.charges} charged request(s); spent ${reading.spentUsd} of ${limit} USD at Pi's own prices`];
  if (reading.failure !== null) lines.push(`codemux: the spend limit could not be kept: ${reading.failure}`);
  else if (reading.exhausted) lines.push(`codemux: the ${launch} reached its spend limit of ${limit} USD; Pi sends no further model request`);
  return lines;
}
