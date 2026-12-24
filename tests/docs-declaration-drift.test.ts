/**
 * Documentation that says a harness refuses or lacks a feature the parity
 * declaration (src/parity) marks `supported` for it (review 12, group D).
 *
 * The scan reads docs/*.md, README.md, SECURITY.md, and the Unreleased
 * section of CHANGELOG.md, one clause at a time. A clause is a finding when
 * all of these hold:
 *   - it names one or more harnesses before an active refusal verb
 *     ("Qwen and Kimi still refuse", "Qwen sessions refuse"), or the
 *     sentence names them before "has no" / "have no";
 *   - the thing refused is a flag in FLAGS below, written in the clause or
 *     referred to as "the flag", "the option", or "it" (then the flag is
 *     the one that opens the line, or the one the section heading names);
 *   - the clause states no condition ("without an override", "when ...");
 *   - the declaration says `supported` for that harness and that feature,
 *     in the scope the clause names (session, TUI, otherwise run).
 * A second rule reads "<Harness> on `run` only" as a claim that the
 * harness's session lacks the line's flag.
 *
 * What the scan does not catch:
 *   - passive wording ("the flag is refused on Qwen", "refused for agy");
 *   - a refusal whose harness is in another sentence, or a pronoun that
 *     points at a flag other than the line's first or the heading's;
 *   - a clause with a condition word, even when the condition is wrong;
 *   - statements about what a supported feature does (paths, limits,
 *     requirements such as a clean directory); those are pinned one by
 *     one in tests/docs-declaration-lists.test.ts;
 *   - features with no entry in FLAGS, and scopes with no declared cell
 *     (a TUI refusal of a flag that has no `tui.` feature is skipped);
 *   - the generated limitation table of docs/harnesses.md, which
 *     tests/parity-docs.test.ts compares with the declaration verbatim.
 */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_IDS, type AgentId } from "../src/types.js";
import { PARITY, PARITY_FEATURES, type ParityFeature } from "../src/parity/index.js";

const ROOT = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

type Scope = "run" | "session" | "tui";
/** A flag as the docs write it, and the declared cell for each scope. */
const FLAGS: readonly { pattern: RegExp; heading?: RegExp; cells: Partial<Record<Scope, ParityFeature>> }[] = [
  { pattern: /--rebind-cwd/, cells: { run: "session.rebind-cwd", session: "session.rebind-cwd" } },
  { pattern: /--experiment-project-settings/, heading: /experiment project settings/i,
    cells: { run: "run.experiment-project-settings", session: "session.experiment-project-settings" } },
  { pattern: /--experiment-mcp/, heading: /experiment mcp/i, cells: { run: "run.experiment-mcp" } },
  { pattern: /--enable-playwright-mcp/, cells: { run: "run.playwright-mcp", session: "session.playwright-mcp" } },
  { pattern: /--permission-policy deny/, cells: { run: "session.permission-policy-deny", session: "session.permission-policy-deny" } },
  { pattern: /--max-budget-usd/, cells: { run: "run.max-budget-usd" } },
  { pattern: /--result-json/, cells: { run: "run.result-json" } },
  { pattern: /--no-web/, cells: { run: "run.no-web" } },
  { pattern: /--tools none/, cells: { run: "run.tools-none", session: "session.tools" } },
  { pattern: /--hermetic/, cells: { run: "run.hermetic", session: "session.hermetic" } },
  { pattern: /--sandbox-strict/, cells: { run: "run.sandbox-strict", session: "session.sandbox-strict", tui: "tui.sandbox-strict" } },
  { pattern: /--harness-home/, cells: { run: "session.harness-home", session: "session.harness-home" } },
  { pattern: /--turn-timeout/, cells: { run: "session.interrupt", session: "session.interrupt" } },
  { pattern: /--effort/, cells: { run: "run.effort", tui: "tui.effort" } },
  { pattern: /provider overrides?/i, cells: { run: "run.provider-override", session: "session.provider-override", tui: "tui.provider-override" } },
];
/** "X has no <topic>": the topic, and the cell it denies. */
const LACKS: readonly { pattern: RegExp; cells: Partial<Record<Scope, ParityFeature>> }[] = [
  { pattern: /provider override/, cells: { run: "run.provider-override", session: "session.provider-override", tui: "tui.provider-override" } },
  { pattern: /hermetic mode/, cells: { run: "run.hermetic", session: "session.hermetic" } },
  { pattern: /spend limit/, cells: { run: "run.max-budget-usd" } },
  { pattern: /result envelope/, cells: { run: "run.result-json" } },
];

const REFUSES = /\b(?:still |also |then )?refuses?\b(?! to\b)|\bdo(?:es)? not support\b/g;
const HAS_NO = /\bha(?:s|ve) no\b/g;
const CONDITION = /\b(?:without|unless|when|while|until|if|below|above|under|whose|where|after|before|outside|except|legacy|older|unsandboxed|only)\b/i;
const PRONOUN = /\b(?:the flag|the option|the pair|it)\b/;

function agentNames(text: string): AgentId[] {
  const normalized = text.toLowerCase().replaceAll("antigravity", "agy").replace(/z\.?a\.?i/g, "zai");
  return AGENT_IDS.filter((agent) => new RegExp(`\\b${agent}\\b`).test(normalized));
}

function scopeOf(text: string): Scope {
  if (/\bTUIs?\b|`tui`|codemux tui/.test(text)) return "tui";
  if (/\bsessions?\b/i.test(text)) return "session";
  return "run";
}

interface Finding { where: string; clause: string; agent: AgentId; feature: ParityFeature }

/** The flag a pronoun stands for: the one that opens the line, else the heading's. */
function lineFlag(line: string, heading: string): (typeof FLAGS)[number] | undefined {
  const lead = line.slice(0, 160);
  const opening = FLAGS.map((flag) => ({ flag, at: lead.search(flag.pattern) })).filter((hit) => hit.at >= 0)
    .sort((a, b) => a.at - b.at)[0];
  return opening?.flag ?? FLAGS.find((flag) => flag.heading?.test(heading));
}

function supportedPairs(agents: readonly AgentId[], feature: ParityFeature | undefined): { agent: AgentId; feature: ParityFeature }[] {
  if (feature === undefined) return [];
  return agents.filter((agent) => PARITY[agent][feature].state === "supported").map((agent) => ({ agent, feature }));
}

/** Findings in one document. */
function scan(name: string, text: string): Finding[] {
  const findings: Finding[] = [];
  let heading = "";
  text.split("\n").forEach((line, index) => {
    if (/^#{1,6} /.test(line)) { heading = line; return; }
    const where = `${name}:${index + 1}`;
    for (const sentence of line.split(/(?<=[.!?|])\s+/)) {
      // Active refusals: the subject is the text between the last clause
      // boundary and the verb; the clause ends at the next boundary.
      for (const match of sentence.matchAll(REFUSES)) {
        const start = Math.max(...[".", ";", ":", "("].map((mark) => sentence.lastIndexOf(mark, match.index!))) + 1;
        const rest = sentence.slice(match.index! + match[0].length);
        const end = rest.search(/[;:]|\.(?:\s|$)/);
        const object = end < 0 ? rest : rest.slice(0, end);
        const subject = sentence.slice(start, match.index!);
        const clause = subject + match[0] + object;
        if (CONDITION.test(clause)) continue;
        const flag = FLAGS.find((candidate) => candidate.pattern.test(object)) ??
          (PRONOUN.test(object.slice(0, 40)) ? lineFlag(line, heading) : undefined);
        if (flag === undefined) continue;
        const scope = scopeOf(clause) === "run" && /^\W*`?(?:codemux )?session\b/.test(line) ? "session" : scopeOf(clause);
        for (const pair of supportedPairs(agentNames(subject), flag.cells[scope])) findings.push({ where, clause: clause.trim(), ...pair });
      }
      for (const match of sentence.matchAll(HAS_NO)) {
        const rest = sentence.slice(match.index!);
        const end = rest.search(/[;:]|\.(?:\s|$)/);
        const clause = end < 0 ? rest : rest.slice(0, end);
        if (CONDITION.test(clause)) continue;
        const lack = LACKS.find((candidate) => candidate.pattern.test(clause.slice(0, 60)));
        if (lack === undefined) continue;
        const subject = sentence.slice(0, match.index!);
        for (const pair of supportedPairs(agentNames(subject), lack.cells[scopeOf(subject)])) {
          findings.push({ where, clause: (subject + clause).trim(), ...pair });
        }
      }
      // "(Qwen on `run` only)": the session cell of the line's flag.
      for (const match of sentence.matchAll(/([A-Z][\w.]*) on `run` only/g)) {
        const flag = FLAGS.find((candidate) => candidate.pattern.test(sentence)) ?? lineFlag(line, heading);
        for (const pair of supportedPairs(agentNames(match[1]!), flag?.cells.session)) {
          if (pair.feature.startsWith("session.")) findings.push({ where, clause: match[0], ...pair });
        }
      }
    }
  });
  return findings;
}

function documents(): { name: string; text: string }[] {
  const docs = readdirSync(join(ROOT, "docs")).filter((file) => file.endsWith(".md")).sort().map((file) => `docs/${file}`);
  const out = [...docs, "README.md", "SECURITY.md"].map((name) => ({ name, text: read(name) }));
  // The limitation table is generated from the declaration and holds the
  // declared refusals; blank it and keep the line numbers.
  const harnesses = out.find((doc) => doc.name === "docs/harnesses.md")!;
  const [head, rest] = harnesses.text.split("## Harness limitations\n");
  const table = rest!.split("\n## ")[0]!;
  harnesses.text = `${head}## Harness limitations\n${table.replace(/[^\n]/g, "")}${rest!.slice(table.length)}`;
  // Released sections are history; only the Unreleased one describes this code.
  const changelog = read("CHANGELOG.md");
  const from = changelog.indexOf("## [Unreleased]");
  const to = changelog.indexOf("\n## [", from + 1);
  expect(from).toBeGreaterThan(0);
  out.push({ name: "CHANGELOG.md", text: changelog.slice(0, from).replace(/[^\n]/g, "") + changelog.slice(from, to) });
  return out;
}

test("the declaration holds unsupported cells, so the scan has something to tell apart", () => {
  const pairs = AGENT_IDS.flatMap((agent) => PARITY_FEATURES.map((feature) => PARITY[agent][feature].state));
  expect(pairs.filter((state) => state === "supported").length).toBeGreaterThan(pairs.length / 2);
  // Every cell FLAGS and LACKS name exists in the declaration.
  for (const entry of [...FLAGS, ...LACKS]) {
    for (const feature of Object.values(entry.cells)) expect(PARITY_FEATURES).toContain(feature);
  }
});

test("the scan flags the sentences review 12 found and passes their corrections", () => {
  const flagged = (text: string) => [...new Set(scan("sample", text).map((finding) => `${finding.agent} ${finding.feature}`))].sort();
  // Finding 1: a provider override and a spend limit that agy has.
  expect(flagged("| `--max-budget-usd <amount>` | Unset. Antigravity and Cursor have no provider override and refuse the flag |"))
    .toEqual(["agy run.max-budget-usd", "agy run.provider-override", "cursor run.max-budget-usd"]);
  // Cursor has kept a spend limit since 2026-12-13 (its chat record), so the old correction is itself flagged.
  expect(flagged("| `--max-budget-usd <amount>` | Unset. Cursor has no provider override and refuses the flag |")).toEqual(["cursor run.max-budget-usd"]);
  // Finding 3: Qwen sessions and project settings.
  const heading = "### Experiment project settings\n";
  expect(flagged(`${heading}Live on Linux. Qwen sessions refuse the flag: they have no hermetic mode.`))
    .toEqual(["qwen session.experiment-project-settings", "qwen session.hermetic"]);
  expect(flagged(`${heading}It is supported by Pi, Aider, and Qwen (Qwen on \`run\` only); see below.`))
    .toEqual(["qwen session.experiment-project-settings"]);
  // Cursor took the flag on 2026-12-13, so the sentence that was true is now a finding too.
  expect(flagged(`${heading}Cursor refuses the flag, because its user-level channels cannot be kept out.`))
    .toEqual(["cursor run.experiment-project-settings"]);
  // Finding 10: the rebind flag on Qwen and Kimi.
  expect(flagged("- `session --resume <id> --rebind-cwd` on Goose. Qwen, Kimi, and Cursor still refuse the flag: none has a copy."))
    .toEqual(["cursor session.rebind-cwd", "kimi session.rebind-cwd", "qwen session.rebind-cwd"]);
  // A stated condition is not a contradiction.
  expect(flagged("| `--max-budget-usd <amount>` | Aider and Qwen keep it on a provider-override run, and refuse the flag before launch without an override. |")).toEqual([]);
  expect(flagged("Qwen's legacy `qwen-coder` fallback has no model selection, refuses `--hermetic` and `--no-web`, and requires scode.")).toEqual([]);
});

test("no document says a harness refuses or lacks a feature its declaration supports", () => {
  const findings = documents().flatMap((doc) => scan(doc.name, doc.text));
  expect(findings.map((finding) => `${finding.where}: ${finding.agent} supports ${finding.feature}, but: ${finding.clause}`)).toEqual([]);
});
