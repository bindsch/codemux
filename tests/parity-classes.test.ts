/** The second set of narrow cells (src/parity/narrow-more-features.ts) and
 * the refusal classes (src/parity/refusal-classes.ts) against the code.
 *
 * - scan: the cell is named by class rows; every refusal of src/ those rows
 *   match is bound to a harness the cell declares a gap for, and every
 *   harness with a gap has such a refusal or a pin in the source. The
 *   supported side of these cells means "the scan finds no refusal bound
 *   to this harness"; it is not a live proof.
 * - probe and table: as in tests/parity-narrow.test.ts.
 * - pin: the source text that states the behavior is still there (the pin
 *   test of tests/parity-narrow.test.ts covers every narrow cell). */
import { describe, expect, test } from "bun:test";
import { assertExperimentLoopbackPolicy } from "../src/experiment-mcp.js";
import { NARROW_CELLS, PARITY, type ParityFeature } from "../src/parity/index.js";
import { narrowGap } from "../src/parity/narrow.js";
import { AUDIT_NARROW_FEATURES, MORE_NARROW_FEATURES, NOTE_NARROW_FEATURES, REFUSAL_NARROW_FEATURES, type MoreNarrowFeature } from "../src/parity/narrow-more-features.js";
import { FAULT_FILES, REFUSAL_CLASSES } from "../src/parity/refusal-classes.js";
import { usesOperatorLogin } from "../src/sandbox-login-policy.js";
import { AGENT_IDS, type AgentId } from "../src/types.js";
import { ALL_CLASSES, classMatches, classProblem, harnessOf, sourceFiles } from "./helpers/harness-refusals.js";
import { capture } from "./helpers/parity-narrow-probes.js";
import { refusalSites, type RefusalSite } from "./helpers/refusal-scan.js";

const sorted = (values: Iterable<string>) => [...values].sort();
const gapAgents = (feature: ParityFeature): AgentId[] => AGENT_IDS.filter((agent) => PARITY[agent][feature].state !== "supported");
interface Bound { agent: AgentId; file: string; site: RefusalSite }
const bound: Bound[] = sourceFiles().flatMap((file) => refusalSites(file).flatMap((site) => {
  const agent = harnessOf(site.message, file);
  return agent === null ? [] : [{ agent, file, site }];
}));

/** Cells whose gaps are the harnesses the scan binds a refusal to. */
const SCAN = new Set(REFUSAL_CLASSES.flatMap((row) => row.cell === undefined ? [] : [row.cell]).filter((cell) => (MORE_NARROW_FEATURES as readonly string[]).includes(cell)));
const PROBES: Partial<Record<MoreNarrowFeature, (agent: AgentId) => ReturnType<typeof capture>>> = {
  "run.experiment-mcp.restricted-network": (agent) => capture(() => assertExperimentLoopbackPolicy({ agent, sandboxNoNet: true, sandboxTrust: "standard" })),
};
const TABLES: Partial<Record<MoreNarrowFeature, () => AgentId[]>> = {
  "run.sandbox-login-store.grants-os-store": () => AGENT_IDS.filter((agent) => !usesOperatorLogin({ agentId: agent } as never, {})),
  "check.experiment-mcp.own-login": () => gapAgents("run.experiment-mcp.own-login"),
  "check.experiment-mcp.unchanged-schema": () => gapAgents("run.experiment-mcp.unchanged-schema"),
  "session.experiment-project-settings.every-autonomy": () => gapAgents("run.experiment-project-settings.every-autonomy"),
  "check.provider-override.served-model.own-login": () => gapAgents("run.served-model-evidence.own-login"),
};
/** Checked by their pin alone. */
const PIN_ONLY: readonly MoreNarrowFeature[] = [...REFUSAL_NARROW_FEATURES, ...NOTE_NARROW_FEATURES, ...AUDIT_NARROW_FEATURES]
  .filter((feature) => !SCAN.has(feature) && !(feature in PROBES) && !(feature in TABLES));

test("every cell of the second set has a kind", () => {
  expect(sorted(new Set<string>([...SCAN, ...Object.keys(PROBES), ...Object.keys(TABLES), ...PIN_ONLY]))).toEqual(sorted(MORE_NARROW_FEATURES));
  for (const feature of MORE_NARROW_FEATURES) expect(NARROW_CELLS[feature].means.length, feature).toBeGreaterThan(20);
});

describe("refusal classes", () => {
  test("every row matches a refusal of src/, and every match is valid for the harness it is bound to", () => {
    const stale: string[] = [], wrong: string[] = [];
    for (const row of ALL_CLASSES) {
      const matches = bound.filter((entry) => classMatches(row, entry.file, entry.site.message));
      if (matches.length === 0) stale.push(`${row.file ?? "*"}: ${row.message}`);
      if (row.cell === undefined && !matches.some((entry) => classProblem(row, entry.agent, entry.site.message, entry.site.kind) === null)) {
        wrong.push(`${row.file ?? "*"}: ${row.message}: ${matches.map((entry) => classProblem(row, entry.agent, entry.site.message, entry.site.kind)).join("; ")}`);
      }
    }
    expect(stale).toEqual([]);
    expect(wrong).toEqual([]);
  });

  test("a cell row records a refusal only for a harness the cell declares a gap for", () => {
    const row = REFUSAL_CLASSES.find((entry) => entry.cell === "run.playwright-mcp.any-project")!;
    expect(classProblem(row, "cursor", "cursor --enable-playwright-mcp cannot attach its server", "refusal")).toBeNull();
    expect(classProblem(row, "claude", "claude --enable-playwright-mcp cannot attach its server", "refusal")).toContain("is supported for claude");
  });

  test("each rule kind refuses a refusal that does not meet its check", () => {
    const why = "synthetic";
    expect(classProblem({ message: "x", rule: { kind: "shared", file: "src/adapters/goose.ts", text: "goose" }, why }, "goose", "x", "refusal")).toContain("belongs to one harness");
    expect(classProblem({ message: "x", rule: { kind: "shared", file: "src/experiment-mcp.ts", text: "no such text in that file" }, why }, "goose", "x", "refusal")).toContain("does not contain");
    expect(classProblem({ message: "x", rule: { kind: "owned-variable" }, why }, "pi", "pi cannot run this", "refusal")).not.toBeNull();
    expect(classProblem({ message: "x", rule: { kind: "state" }, why }, "pi", "pi does not support --effort", "refusal")).not.toBeNull();
    expect(classProblem({ message: "x", rule: { kind: "contract" }, why }, "pi", "pi --hermetic requires a sandbox", "refusal")).not.toBeNull();
    expect(classProblem({ message: "x", rule: { kind: "needs-login" }, why }, "pi", "pi does not support --effort", "refusal")).not.toBeNull();
    expect(classProblem({ message: "x", rule: { kind: "fault" }, why }, "pi", "pi frame is malformed", "refusal")).toContain("plain Error");
    expect(classProblem({ message: "x", rule: { kind: "fault" }, why }, "pi", "pi --effort is not available", "error")).not.toBeNull();
    expect(classProblem({ message: "x", rule: { kind: "fault" }, why }, "pi", "pi frame is malformed", "error")).toBeNull();
    expect(classProblem({ message: "x", rule: { kind: "own-option", cell: "run.model" }, why }, "pi", "x", "refusal")).toContain("is supported for");
    expect(classProblem({ message: "x", rule: { kind: "state" } }, "pi", "pi cannot inspect it", "refusal")).toContain("justification");
    expect(classProblem({ message: "x" }, "pi", "x", "refusal")).toContain("a cell or a rule");
  });

  test("a fault file holds at least one plain error bound to a harness, and is not a file of usage refusals alone", () => {
    for (const file of FAULT_FILES) expect(bound.some((entry) => entry.file === file && entry.site.kind === "error"), file).toBe(true);
  });

  test("the scanner reads plain errors, issue lists and returned issue strings", async () => {
    const ts = (await import("typescript")).default;
    const text = [
      "function a() { throw new Error('pi frame is malformed'); }",
      "function b(issues: string[]) { issues.push(`goose ${x} is missing`); }",
      "function hermeticRefusal() { return 'kimi cannot do this'; }",
      "function other() { return 'not an issue'; }",
      "const e = new Error('not thrown');",
    ].join("\n");
    const sites = refusalSites("synthetic.ts", ts.createSourceFile("synthetic.ts", text, ts.ScriptTarget.Latest, true));
    expect(sites.map((site) => `${site.kind}: ${site.message}`)).toEqual(["error: pi frame is malformed", "issue: goose * is missing", "issue: kimi cannot do this"]);
  });
});

describe("scan cells: the declared gaps are the harnesses the scan binds a refusal to", () => {
  for (const feature of sorted(SCAN) as MoreNarrowFeature[]) test(feature, () => {
    const rows = REFUSAL_CLASSES.filter((row) => row.cell === feature);
    const refusing = new Set(bound.filter((entry) => rows.some((row) => classMatches(row, entry.file, entry.site.message))).map((entry) => entry.agent));
    for (const agent of refusing) expect(narrowGap(agent, feature), `${agent} refuses and is declared supported`).toBeDefined();
    expect(refusing.size, "no refusal of src/ is tied to this cell").toBeGreaterThan(0);
  });
});

describe("probes and tables", () => {
  for (const [feature, probe] of Object.entries(PROBES) as [MoreNarrowFeature, (agent: AgentId) => ReturnType<typeof capture>][]) test(feature, () => {
    const problems: string[] = [];
    for (const agent of AGENT_IDS) {
      const declared = narrowGap(agent, feature);
      const outcome = probe(agent);
      if (declared === undefined) { if (outcome.message !== null) problems.push(`${agent} is declared supported and refuses: ${outcome.message}`); }
      else if (outcome.message === null) problems.push(`${agent} is declared a gap and passes`);
      else if (outcome.code !== 64 || !outcome.message.includes(declared.refusal)) problems.push(`${agent} refuses with another text: ${outcome.message}`);
    }
    expect(problems).toEqual([]);
  });
  for (const [feature, table] of Object.entries(TABLES) as [MoreNarrowFeature, () => AgentId[]][]) test(feature, () => {
    expect(sorted(gapAgents(feature)), feature).toEqual(sorted(table()));
  });
});
