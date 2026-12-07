import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parityGaps, parityGateVerdict, type ParityGap } from "../src/parity/gate.js";
import { PARITY } from "../src/parity/index.js";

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
  // A base file that is not an object approves nothing.
  expect(parityGateVerdict({ approvals: [one] }, gaps, null).blocking).toEqual(gaps);
});

test("the gate script reads the base approvals CI names and survives a missing one", () => {
  const run = (base: string) => Bun.spawnSync([process.execPath, "run", join(import.meta.dir, "..", "scripts", "check-parity-gate.ts")],
    { env: { ...process.env, PARITY_APPROVALS_BASE_FILE: base }, stdout: "pipe", stderr: "pipe" });
  const missing = run(join(import.meta.dir, "no-such-approvals.json"));
  expect(missing.stderr.toString()).toContain("cannot read the base approvals");
  expect(missing.stdout.toString()).toContain("0 approval errors");
});
