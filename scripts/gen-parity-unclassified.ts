// Rewrites the `refusals` list of PARITY-UNCLASSIFIED.json from a scan of
// src/ (tests/helpers/harness-refusals.ts). The `open` list is kept as it
// is: it is written by hand. Run after a refusal is added, removed, or
// tied to a gap cell in src/parity/probe-features.ts.
// Usage: bun scripts/gen-parity-unclassified.ts
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { unclassifiedRefusals } from "../tests/helpers/harness-refusals.js";

const path = join(import.meta.dir, "..", "PARITY-UNCLASSIFIED.json");
let open: unknown[] = [];
try {
  open = readOpenItems(readFileSync(path, "utf8"));
} catch (error) {
  // Only a missing file is a first run. A ledger that cannot be read or
  // parsed (merge-conflict markers, say) is left as it is: rewriting it
  // would drop the hand-written open items, each of which blocks a release.
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
    console.error(`gen-parity-unclassified: ${path} is not a readable ledger (${error instanceof Error ? error.message : String(error)}); ` +
      "repair it by hand, nothing was written");
    process.exit(1);
  }
}
const refusals = unclassifiedRefusals();
writeFileSync(path, `${JSON.stringify({ refusals, open }, null, 2)}\n`);
console.log(`${refusals.length} unclassified refusals, ${open.length} open items`);

/** The `open` list of a ledger's text. Throws on text that is not a ledger object or whose `open` is not a list. */
function readOpenItems(text: string): unknown[] {
  const parsed = JSON.parse(text) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("the file is not a JSON object");
  const items = (parsed as { open?: unknown }).open;
  if (items !== undefined && !Array.isArray(items)) throw new Error("`open` is not a list");
  return items ?? [];
}
