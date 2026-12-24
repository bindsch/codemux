import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parityGaps, parityGateVerdict, type ParityGap } from "../src/parity/gate.js";
import { PARITY } from "../src/parity/index.js";
import { parityGateMain } from "../scripts/check-parity-gate.js";
import { readUnclassified } from "../src/parity/unclassified.js";

const gaps: ParityGap[] = [
  { agent: "cursor", feature: "run.provider-override", reason: "r" },
  { agent: "agy", feature: "run.experiment-mcp", reason: "r" },
];

test("every gap blocks the release until the owner approves it by name", () => {
  expect(parityGateVerdict({ approvals: [] }, gaps).blocking).toEqual(gaps);
  const verdict = parityGateVerdict({ approvals: [{ agent: "cursor", feature: "run.provider-override", approved: "2026-12-07" }] }, gaps);
  expect(verdict.blocking).toEqual([gaps[1]!]);
  expect(verdict.approved).toEqual([gaps[0]!]);
  expect(verdict.stale).toEqual([]);
});

test("a missing, malformed, duplicate, or stale approval fails the gate", () => {
  expect(parityGateVerdict(null, gaps).stale).toHaveLength(1);
  expect(parityGateVerdict({ approvals: [{ agent: "cursor", feature: "run.provider-override" }] }, gaps).stale[0]).toStartWith("malformed approval");
  expect(parityGateVerdict({ approvals: [{ agent: "cursor", feature: "run.provider-override", approved: "soon" }] }, gaps).stale[0]).toStartWith("malformed approval");
  for (const approved of ["2026-99-99", "2026-02-30", "2026-00-10"]) {
    expect(parityGateVerdict({ approvals: [{ agent: "cursor", feature: "run.provider-override", approved }] }, gaps).stale[0]).toStartWith("malformed approval");
  }
  const one = { agent: "cursor", feature: "run.provider-override", approved: "2026-12-07" };
  expect(parityGateVerdict({ approvals: [one, one] }, gaps).stale).toEqual(["duplicate approval: cursor run.provider-override"]);
  expect(parityGateVerdict({ approvals: [{ agent: "claude", feature: "run.hermetic", approved: "2026-12-07" }] }, gaps).stale)
    .toEqual(["approval without a gap: claude run.hermetic"]);
});

test("the gaps are exactly the declaration's unsupported cells", () => {
  const expected = Object.entries(PARITY).flatMap(([agent, cells]) =>
    Object.entries(cells).filter(([, cell]) => cell.state !== "supported").map(([feature]) => `${agent} ${feature}`));
  expect(parityGaps().map((gap) => `${gap.agent} ${gap.feature}`).sort()).toEqual(expected.sort());
});

test("the shipped approvals file is well formed and names only current gaps", () => {
  const approvals = JSON.parse(readFileSync(join(import.meta.dir, "..", "PARITY-APPROVALS.json"), "utf8"));
  expect(parityGateVerdict(approvals).stale).toEqual([]);
});

test("on a pull request an approval counts only if the base branch has it; implementing a gap removes its approval in the same change", () => {
  const one = { agent: "cursor", feature: "run.provider-override", approved: "2026-12-07" };
  // The change adds the approval itself: it does not count.
  expect(parityGateVerdict({ approvals: [one] }, gaps, { approvals: [] }).blocking).toEqual(gaps);
  // The owner merged it: it counts.
  expect(parityGateVerdict({ approvals: [one] }, gaps, { approvals: [one] }).blocking).toEqual([gaps[1]!]);
  // The change implements the gap and drops the approval: the base's entry is not stale.
  const verdict = parityGateVerdict({ approvals: [] }, [gaps[1]!], { approvals: [one] });
  expect(verdict.stale).toEqual([]);
  expect(verdict.blocking).toEqual([gaps[1]!]);
  // A malformed base entry approves nothing either.
  expect(parityGateVerdict({ approvals: [one] }, gaps, { approvals: [{ agent: one.agent, feature: one.feature }] }).blocking).toEqual(gaps);
  expect(parityGateVerdict({ approvals: [one] }, gaps, { approvals: [{ ...one, approved: "2026-99-99" }] }).blocking).toEqual(gaps);
  // A base file that is not an object approves nothing.
  expect(parityGateVerdict({ approvals: [one] }, gaps, null).blocking).toEqual(gaps);
});

test("the gate script: exit code, the per-feature lines, and a missing or unreadable file", () => {
  const out: string[] = [], err: string[] = [];
  const shipped = join(import.meta.dir, "..", "PARITY-APPROVALS.json");
  // The expectation follows the shipped file: the owner may approve gaps in it.
  const verdict = parityGateVerdict(JSON.parse(readFileSync(shipped, "utf8")));
  const open = verdict.blocking.length;
  const code = parityGateMain(shipped, undefined, (line) => out.push(line), (line) => err.push(line));
  const { ledger, errors } = readUnclassified(JSON.parse(readFileSync(join(import.meta.dir, "..", "PARITY-UNCLASSIFIED.json"), "utf8")));
  const unrecorded = ledger.refusals.length + ledger.open.length + errors.length;
  expect(code).toBe(open === 0 && verdict.stale.length === 0 && unrecorded === 0 ? 0 : 1);
  expect(out).toEqual([`[parity] ${open} blocking gaps, ${verdict.approved.length} approved by the owner, ${verdict.stale.length} approval errors`,
    `[parity] ${ledger.refusals.length} unclassified harness refusals, ${ledger.open.length} open audit items, ${errors.length} ledger errors`]);
  if (code !== 0) expect(err.at(-1)).toContain("release refused");
  if (open > 0) {
    expect(err.at(-1)).toContain("release refused");
    expect(err.some((line) => /^\[parity\] [a-z.-]+: missing on /.test(line))).toBe(true);
  }
  const missing: string[] = [];
  expect(parityGateMain(join(import.meta.dir, "no-such-approvals.json"), undefined, () => {}, (line) => missing.push(line))).toBe(1);
  expect(missing[0]).toContain("cannot read");
  expect(missing).toContain("[parity] PARITY-APPROVALS.json must hold an object with an approvals array");
  const base: string[] = [];
  parityGateMain(shipped, join(import.meta.dir, "no-such-base.json"), () => {}, (line) => base.push(line));
  expect(base[0]).toContain("cannot read the base approvals");
});

test("the gate script as a process exits with the same code", () => {
  const run = Bun.spawnSync([process.execPath, "run", join(import.meta.dir, "..", "scripts", "check-parity-gate.ts")], { stdout: "pipe", stderr: "pipe" });
  const verdict = parityGateVerdict(JSON.parse(readFileSync(join(import.meta.dir, "..", "PARITY-APPROVALS.json"), "utf8")));
  const { ledger, errors } = readUnclassified(JSON.parse(readFileSync(join(import.meta.dir, "..", "PARITY-UNCLASSIFIED.json"), "utf8")));
  expect(run.exitCode).toBe(verdict.blocking.length === 0 && verdict.stale.length === 0 && ledger.refusals.length + ledger.open.length + errors.length === 0 ? 0 : 1);
  expect(run.stdout.toString()).toContain("blocking gaps");
});
