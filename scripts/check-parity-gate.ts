// The parity release gate: `make release-gate` fails while any harness
// lacks a feature codemux offers, unless the owner approved that gap by
// name in PARITY-APPROVALS.json. A documented limitation is not an
// approval: the declaration records why a gap exists, this gate decides
// whether a release may ship with it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parityGateVerdict } from "../src/parity/gate.js";

const path = join(import.meta.dir, "..", "PARITY-APPROVALS.json");
// CI on a pull request also names the base branch's approvals file
// (PARITY_APPROVALS_BASE_FILE): an approval counts once the owner merged
// it, not while the change that adds it is under review. An unreadable
// base file approves nothing.
const basePath = process.env.PARITY_APPROVALS_BASE_FILE;
let merged: unknown;
if (basePath) {
  try { merged = JSON.parse(readFileSync(basePath, "utf8")); }
  catch (error) { merged = { approvals: [] }; console.error(`[parity] cannot read the base approvals ${basePath}: ${String(error)}`); }
}
let approvals: unknown = null;
try { approvals = JSON.parse(readFileSync(path, "utf8")); }
catch (error) { console.error(`[parity] cannot read ${path}: ${String(error)}`); }

const verdict = parityGateVerdict(approvals, undefined, merged);
const byFeature = new Map<string, string[]>();
for (const gap of verdict.blocking) byFeature.set(gap.feature, [...(byFeature.get(gap.feature) ?? []), gap.agent]);
for (const [feature, agents] of [...byFeature].sort((a, b) => a[0].localeCompare(b[0]))) {
  console.error(`[parity] ${feature}: missing on ${agents.join(", ")}`);
}
for (const line of verdict.stale) console.error(`[parity] ${line}`);
console.log(`[parity] ${verdict.blocking.length} blocking gaps, ${verdict.approved.length} approved by the owner, ${verdict.stale.length} approval errors`);
if (verdict.blocking.length > 0 || verdict.stale.length > 0) {
  console.error("[parity] release refused: implement each gap, or have the owner add it to PARITY-APPROVALS.json (docs/RELEASE-GATE.md#parity-gate)");
  process.exit(1);
}
