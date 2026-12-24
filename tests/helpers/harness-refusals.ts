/** Every refusal in src/ that is bound to one harness, and whether the
 * parity declaration records it. A refusal is bound to a harness when its
 * text names the harness or it sits in that harness's adapter file. It is
 * recorded when the refusal inventory (REFUSAL_FEATURE) or a class row
 * (REFUSAL_CLASSES) ties it to a cell that is a gap for that harness, or
 * when a class row shows it to be input validation that holds for every
 * harness. Anything else is unclassified and must be
 * listed in PARITY-UNCLASSIFIED.json, where it blocks the release. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { PARITY, type ParityFeature } from "../../src/parity/index.js";
import { REFUSAL_FEATURE } from "../../src/parity/probe-features.js";
import { FAULT_CLASSES, REFUSAL_CLASSES, RULE_TEXT, type RefusalClass } from "../../src/parity/refusal-classes.js";
import { AGENT_IDS, type AgentId } from "../../src/types.js";
import { refusalSites, type RefusalSite } from "./refusal-scan.js";

export const ALL_CLASSES: readonly RefusalClass[] = [...REFUSAL_CLASSES, ...FAULT_CLASSES];

const root = resolve(import.meta.dir, "..", "..");

export function sourceFiles(dir = "src"): string[] {
  return readdirSync(join(root, dir)).sort().flatMap((name) => {
    const rel = `${dir}/${name}`;
    if (statSync(join(root, rel)).isDirectory()) return sourceFiles(rel);
    return rel.endsWith(".ts") ? [rel] : [];
  });
}

/** Product names a refusal starts with, where they differ from the id. */
const PRODUCT_NAMES: Readonly<Record<string, AgentId>> = {
  Pi: "pi", Copilot: "copilot", Codex: "codex", Kimi: "kimi", "qwen-coder": "qwen", Cursor: "cursor", Gemini: "gemini",
  Goose: "goose", Droid: "droid", OpenHands: "openhands", Cline: "cline", Aider: "aider", Claude: "claude",
};

export function harnessOf(message: string, file: string): AgentId | null {
  for (const agent of AGENT_IDS) if (new RegExp(`(^|for |for ')${agent}\\b`).test(message)) return agent;
  for (const [word, agent] of Object.entries(PRODUCT_NAMES)) if (message.startsWith(`${word} `)) return agent;
  const adapter = /^src\/adapters\/([a-z]+)\.ts$/.exec(file)?.[1];
  return adapter !== undefined && (AGENT_IDS as readonly string[]).includes(adapter) ? adapter as AgentId : null;
}

export function classMatches(row: RefusalClass, file: string, message: string): boolean {
  if (row.file !== undefined && row.file !== file) return false;
  return row.exact ? message === row.message : message.includes(row.message);
}

const isGap = (agent: AgentId, feature: ParityFeature): boolean => PARITY[agent][feature].state !== "supported";
const harnessBoundFile = (file: string): boolean =>
  file.startsWith("src/adapters/") || AGENT_IDS.some((agent) => new RegExp(`(^|[/-])${agent}[-./]`).test(file.slice("src/".length)));

/** Why a class row does not record this refusal for this harness, or null
 * when it does. A cell row needs the cell to be a gap for the harness; a
 * rule row needs its kind's check to hold (see refusal-classes.ts). */
export function classProblem(row: RefusalClass, agent: AgentId, message: string, kind: RefusalSite["kind"]): string | null {
  if ((row.cell === undefined) === (row.rule === undefined)) return "a row names a cell or a rule, not both and not neither";
  if (row.cell !== undefined) return isGap(agent, row.cell) ? null : `${row.cell} is supported for ${agent}`;
  const uniform = row.rule!;
  if (row.why === undefined || row.why.trim() === "") return "a rule row needs a justification";
  if (uniform.kind === "shared") {
    if (harnessBoundFile(uniform.file)) return `${uniform.file} belongs to one harness`;
    return readFileSync(join(root, uniform.file), "utf8").includes(uniform.text) ? null : `${uniform.file} does not contain the shared rule's text`;
  }
  if (uniform.kind === "fault") {
    if (kind !== "error") return "a fault is a plain Error, and this site is a usage refusal or an issue string";
    const namesOption = /(^|\s)--[a-z]/.test(message);
    return namesOption === (row.namesOwnArgv === true) ? null : "a fault names no option, unless the row says the option is codemux's own argument";
  }
  if (uniform.kind === "contract") return /(^|\s)--[a-z]/.test(message) ? "an internal precondition names no option" : null;
  if (uniform.kind === "own-option") {
    if (isGap(agent, uniform.cell)) return `${uniform.cell} is a gap for ${agent}, which has the option`;
    const without = AGENT_IDS.filter((other) => other !== agent && !isGap(other, uniform.cell));
    return without.length === 0 ? null : `${uniform.cell} is supported for ${without.join(", ")}`;
  }
  return RULE_TEXT[uniform.kind].test(message) ? null : `the text does not name what a ${uniform.kind} rule needs`;
}

export interface UnclassifiedRefusal { agent: AgentId; file: string; message: string }

/** The harness-bound refusals no gap cell records, without line numbers
 * and without duplicates, in a stable order. */
export function unclassifiedRefusals(): UnclassifiedRefusal[] {
  const found = new Map<string, UnclassifiedRefusal>();
  for (const file of sourceFiles()) for (const site of refusalSites(file)) {
    const agent = harnessOf(site.message, file);
    if (agent === null) continue;
    const recorded = REFUSAL_FEATURE.some((entry) => entry.file === file && site.message.includes(entry.message) &&
      PARITY[agent][entry.feature as ParityFeature].state !== "supported") ||
      ALL_CLASSES.some((row) => classMatches(row, file, site.message) && classProblem(row, agent, site.message, site.kind) === null);
    if (!recorded) found.set(`${agent}\n${file}\n${site.message}`, { agent, file, message: site.message });
  }
  return [...found.values()].sort((a, b) => `${a.file}\n${a.agent}\n${a.message}`.localeCompare(`${b.file}\n${b.agent}\n${b.message}`));
}
