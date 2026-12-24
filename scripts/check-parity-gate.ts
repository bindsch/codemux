// The parity release gate: `make release-gate` fails while any harness
// lacks a feature codemux offers, unless the owner approved that gap by
// name in PARITY-APPROVALS.json. A documented limitation is not an
// approval: the declaration records why a gap exists, this gate decides
// whether a release may ship with it.
// PARITY-UNCLASSIFIED.json beside it lists harness differences no cell
// records yet; each entry blocks too (src/parity/unclassified.ts).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parityGateVerdict } from "../src/parity/gate.js";
import { readUnclassified } from "../src/parity/unclassified.js";

/** Runs the gate and returns its exit code. `basePath` is the approvals
 * file of the branch a pull request targets (CI sets
 * PARITY_APPROVALS_BASE_FILE): an approval counts once the owner merged
 * it, not while the change that adds it is under review. An unreadable
 * base file approves nothing. */
export function parityGateMain(
  path: string,
  basePath: string | undefined,
  out: (line: string) => void = console.log,
  err: (line: string) => void = console.error,
  ledgerPath: string = join(dirname(path), "PARITY-UNCLASSIFIED.json"),
): number {
  let approvals: unknown = null;
  try { approvals = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { err(`[parity] cannot read ${path}: ${String(error)}`); }
  let merged: unknown;
  if (basePath) {
    try { merged = JSON.parse(readFileSync(basePath, "utf8")); }
    catch (error) { merged = { approvals: [] }; err(`[parity] cannot read the base approvals ${basePath}: ${String(error)}`); }
  }
  const verdict = parityGateVerdict(approvals, undefined, merged);
  const byFeature = new Map<string, string[]>();
  for (const gap of verdict.blocking) byFeature.set(gap.feature, [...(byFeature.get(gap.feature) ?? []), gap.agent]);
  for (const [feature, agents] of [...byFeature].sort((a, b) => a[0].localeCompare(b[0]))) {
    err(`[parity] ${feature}: missing on ${agents.join(", ")}`);
  }
  for (const line of verdict.stale) err(`[parity] ${line}`);
  out(`[parity] ${verdict.blocking.length} blocking gaps, ${verdict.approved.length} approved by the owner, ${verdict.stale.length} approval errors`);
  let unclassified: unknown = null;
  try { unclassified = JSON.parse(readFileSync(ledgerPath, "utf8")); }
  catch (error) { err(`[parity] cannot read ${ledgerPath}: ${String(error)}`); }
  const { ledger, errors } = readUnclassified(unclassified);
  for (const line of errors) err(`[parity] ${line}`);
  for (const item of ledger.open) err(`[parity] open: ${item.id}: ${item.summary}`);
  out(`[parity] ${ledger.refusals.length} unclassified harness refusals, ${ledger.open.length} open audit items, ${errors.length} ledger errors`);
  const unrecorded = ledger.refusals.length + ledger.open.length + errors.length;
  if (verdict.blocking.length === 0 && verdict.stale.length === 0 && unrecorded === 0) return 0;
  err("[parity] release refused: implement each gap, or have the owner add it to PARITY-APPROVALS.json; " +
    "give every unclassified entry a cell (docs/RELEASE-GATE.md#parity-gate)");
  return 1;
}

if (import.meta.main) {
  process.exit(parityGateMain(join(import.meta.dir, "..", "PARITY-APPROVALS.json"), process.env.PARITY_APPROVALS_BASE_FILE || undefined));
}
