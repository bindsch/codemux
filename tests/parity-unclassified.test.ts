/** PARITY-UNCLASSIFIED.json against the source: a refusal bound to one
 * harness is tied to a gap cell of that harness, or it is in the ledger,
 * where it blocks the release. The ledger cannot be emptied by hand. */
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PARITY, type ParityFeature } from "../src/parity/index.js";
import { REFUSAL_FEATURE } from "../src/parity/probe-features.js";
import { readUnclassified } from "../src/parity/unclassified.js";
import { parityGateMain } from "../scripts/check-parity-gate.js";
import { harnessOf, unclassifiedRefusals } from "./helpers/harness-refusals.js";
import { refusalSites } from "./helpers/refusal-scan.js";

const root = join(import.meta.dir, "..");
const shipped = () => readUnclassified(JSON.parse(readFileSync(join(root, "PARITY-UNCLASSIFIED.json"), "utf8")));

test("the ledger's refusals equal the scan of src/ (bun scripts/gen-parity-unclassified.ts rewrites them)", () => {
  const { ledger, errors } = shipped();
  expect(errors).toEqual([]);
  expect(ledger.refusals).toEqual(unclassifiedRefusals());
});

test("an inventory entry never ties a harness's refusal to a cell that harness supports, unless the ledger lists it", () => {
  const listed = new Set(shipped().ledger.refusals.map((entry) => `${entry.agent}\n${entry.file}\n${entry.message}`));
  const wrong: string[] = [];
  for (const entry of REFUSAL_FEATURE) for (const site of refusalSites(entry.file)) {
    if (!site.message.includes(entry.message)) continue;
    const agent = harnessOf(site.message, entry.file);
    if (agent === null || PARITY[agent][entry.feature as ParityFeature].state !== "supported") continue;
    const other = REFUSAL_FEATURE.some((candidate) => candidate.file === entry.file && site.message.includes(candidate.message) &&
      PARITY[agent][candidate.feature as ParityFeature].state !== "supported");
    if (!other && !listed.has(`${agent}\n${entry.file}\n${site.message}`)) wrong.push(`${agent} ${entry.feature}: ${site.message}`);
  }
  expect(wrong).toEqual([]);
});

test("every open item names its source, and the files it names exist", () => {
  for (const item of shipped().ledger.open) {
    expect(item.summary.length, item.id).toBeGreaterThan(30);
    for (const file of item.source.split(", ").map((part) => part.replace(/ \(.*\)$/, ""))) expect(existsSync(join(root, file)), `${item.id}: ${file}`).toBe(true);
  }
});

test("an entry of either list blocks the gate, and so does a malformed or missing ledger", () => {
  const run = (ledger: string) => {
    const out: string[] = [], err: string[] = [];
    return { code: parityGateMain(join(root, "PARITY-APPROVALS.json"), undefined, (line) => out.push(line), (line) => err.push(line), join(root, ledger)), out, err };
  };
  for (const name of ["refusal", "open", "malformed"]) {
    const result = run(`tests/fixtures/parity/unclassified-${name}.json`);
    expect(result.code, name).toBe(1);
    expect(result.err.at(-1), name).toContain("release refused");
  }
  expect(run("tests/fixtures/parity/unclassified-refusal.json").out.at(-1)).toContain("1 unclassified harness refusals, 0 open audit items, 0 ledger errors");
  expect(run("tests/fixtures/parity/unclassified-open.json").out.at(-1)).toContain("0 unclassified harness refusals, 1 open audit items, 0 ledger errors");
  expect(run("tests/fixtures/parity/unclassified-malformed.json").out.at(-1)).toContain("1 ledger errors");
  const missing = run("tests/fixtures/parity/no-such-ledger.json");
  expect(missing.code).toBe(1);
  expect(missing.err.some((line) => line.includes("cannot read"))).toBe(true);
  expect(readUnclassified(null).errors).toHaveLength(1);
  expect(readUnclassified({ refusals: [], open: [] })).toEqual({ ledger: { refusals: [], open: [] }, errors: [] });
});
