// Rewrites the `refusals` list of PARITY-UNCLASSIFIED.json from a scan of
// src/ (tests/helpers/harness-refusals.ts). The `open` list is kept as it
// is: it is written by hand. Run after a refusal is added, removed, or
// tied to a gap cell in src/parity/probe-features.ts.
// Usage: bun scripts/gen-parity-unclassified.ts
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { unclassifiedRefusals } from "../tests/helpers/harness-refusals.js";

export const LEDGER_PATH = join(import.meta.dir, "..", "PARITY-UNCLASSIFIED.json");

/** A ledger that exists but cannot be read or parsed. Nothing was written. */
export class UnreadableLedgerError extends Error {}

/** Rewrites the ledger at `path` with `refusals` and the `open` list it
 * already holds, and returns the line the script prints. Only a missing
 * file is a first run. A ledger that cannot be read or parsed
 * (merge-conflict markers, say) is left as it is: rewriting it would drop
 * the hand-written open items, each of which blocks a release. */
export function writeUnclassifiedLedger(path: string = LEDGER_PATH, refusals: readonly unknown[] = unclassifiedRefusals()): string {
  let open: unknown[] = [];
  try {
    open = readOpenItems(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new UnreadableLedgerError(`gen-parity-unclassified: ${path} is not a readable ledger (${error instanceof Error ? error.message : String(error)}); ` +
        "repair it by hand, nothing was written");
    }
  }
  writeFileSync(path, `${JSON.stringify({ refusals, open }, null, 2)}\n`);
  return `${refusals.length} unclassified refusals, ${open.length} open items`;
}

/** The `open` list of a ledger's text. Throws on text that is not a ledger object or whose `open` is not a list. */
function readOpenItems(text: string): unknown[] {
  const parsed = JSON.parse(text) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("the file is not a JSON object");
  const items = (parsed as { open?: unknown }).open;
  if (items !== undefined && !Array.isArray(items)) throw new Error("`open` is not a list");
  return items ?? [];
}

/** The script: rewrites the ledger at `path` and prints the summary line,
 * or prints why the ledger was left alone. Returns the exit status. */
export function generateUnclassifiedLedger(path: string = LEDGER_PATH, print: (line: string) => void = console.log,
  fail: (line: string) => void = console.error): number {
  try {
    print(writeUnclassifiedLedger(path));
    return 0;
  } catch (error) {
    if (!(error instanceof UnreadableLedgerError)) throw error;
    fail(error.message);
    return 1;
  }
}

if (import.meta.main) process.exitCode = generateUnclassifiedLedger();
