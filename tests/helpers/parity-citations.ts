/** Whether the test file a supported broad cell cites names the feature.
 * tests/parity-declaration.test.ts requires the file to name the harness;
 * this requires it to name the feature as well: the command for session
 * and TUI features (a check runs the run path, so check features are not
 * held to it) and one subject word of each part of the feature's name. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BASE_FEATURES, PARITY } from "../../src/parity/index.js";
import { AGENT_IDS } from "../../src/types.js";

const root = join(import.meta.dir, "..", "..");
/** Words of a feature name that say nothing about its subject. */
const GENERIC = new Set(["all", "four", "any", "plain", "native", "none", "fails", "served", "evidence", "complete", "print", "empty", "every", "store", "max", "usd", "no"]);
/** Other spellings a test uses for a word of a feature name. */
const SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  cwd: ["cwd", "working directory"], stdin: ["stdin", "stdinprompt", "prompt file", "-f"], json: ["json", "envelope"], result: ["result", "envelope"],
  budget: ["budget", "spend"], usage: ["usage", "token"], answer: ["answer", "result", "reply"], driver: ["session"],
  final: ["final", "close"], login: ["login", "keychain", "credential"], sandbox: ["sandbox", "scode"], tokens: ["token"],
  mcp: ["mcp"], provider: ["provider", "served_model", "served model"], autonomy: ["autonomy", "--auto", "read-only"], tools: ["tools", "tool"],
};

/** Features whose test is one file for every command: the strict grant
 * list is the same on run, check, session and the TUI, and
 * tests/sandbox-strict-live-evidence.test.ts requires that citation. */
const SAME_ON_EVERY_COMMAND = new Set(["sandbox-strict"]);

/** One list of accepted words per part of the feature's name. */
export function subjectParts(feature: string): string[][] {
  return feature.split(".").slice(1).map((part) => {
    const words = part.split("-").filter((word) => word.length >= 2 && !GENERIC.has(word));
    return [...new Set(words.flatMap((word) => SYNONYMS[word] ?? [word]))];
  }).filter((words) => words.length > 0);
}

/** Why the cited file does not test the feature, or null. */
export function citationProblem(feature: string, text: string): string | null {
  const lower = text.toLowerCase();
  const command = feature.slice(0, feature.indexOf("."));
  if ((command === "session" || command === "tui") && !SAME_ON_EVERY_COMMAND.has(feature.slice(command.length + 1)) && !lower.includes(command)) return `the file never names ${command}`;
  for (const words of subjectParts(feature)) if (!words.some((word) => lower.includes(word))) return `the file names none of: ${words.join(", ")}`;
  return null;
}

/** `agent feature: file: problem` for every supported broad cell whose cited test does not name the feature. */
export function citationProblems(): string[] {
  const texts = new Map<string, string>();
  const read = (file: string): string => texts.get(file) ?? texts.set(file, readFileSync(join(root, file), "utf8")).get(file)!;
  const problems: string[] = [];
  for (const agent of AGENT_IDS) for (const feature of BASE_FEATURES) {
    const cell = PARITY[agent][feature];
    if (cell.state !== "supported") continue;
    const problem = citationProblem(feature, read(cell.test));
    if (problem !== null) problems.push(`${agent} ${feature}: ${cell.test}: ${problem}`);
  }
  return problems;
}
