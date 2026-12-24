/** Supported cells whose note states a condition, a refusal or a missing
 * value. The gate does not read notes, so such a note needs a narrower
 * cell that records the condition as a gap for that harness. */
import { BASE_FEATURES, NARROW_FEATURES, PARITY } from "../../src/parity/index.js";
import type { BaseFeature } from "../../src/parity/features.js";
import { narrowGap } from "../../src/parity/narrow.js";
import { AGENT_IDS, type AgentId } from "../../src/types.js";

/** Wording that says the feature does not work everywhere, or reports nothing. */
export const CONDITION_WORDING = /\b(refus\w*|requires?|required|only|stays? null|remains? null|is null|not proven|not yet shown|dropped|needs?|unless|cannot|unknown)\b/i;

const sentences = (note: string): string[] => note.split(/(?<=\.)\s+/).map((part) => part.trim()).filter((part) => part !== "");
/** An option's name and the autonomy level `read-only` are not wording:
 * `--only-tools` and `--auto read-only` say nothing about "only". */
const withoutOptionNames = (text: string): string => text.replace(/--[a-z][a-z-]*/g, "").replace(/\bread-only\b/g, "");

/** A shared sentence counts as a rule of the feature when this many other
 * harnesses support the feature and all of them carry it. */
const SHARED_BY_AT_LEAST = 8;

/** The sentences of a note that state a condition for this harness alone.
 * A sentence that the note of every other harness that supports the
 * feature carries word for word is a rule of the feature, the same on
 * every harness, and is left out; so are option names. */
export function conditionSentences(agent: AgentId, feature: BaseFeature): string[] {
  const cell = PARITY[agent][feature];
  if (cell.state !== "supported" || cell.note === undefined) return [];
  const others = AGENT_IDS.filter((other) => other !== agent && PARITY[other][feature].state === "supported")
    .map((other) => (PARITY[other][feature] as { note?: string }).note ?? "");
  const shared = (sentence: string): boolean => others.length >= SHARED_BY_AT_LEAST && others.every((note) => note.includes(sentence));
  return sentences(cell.note).filter((sentence) => CONDITION_WORDING.test(withoutOptionNames(sentence)) && !shared(sentence));
}

/** `agent feature` for every supported broad cell whose note has such
 * wording and for which the harness has no gap in a narrow cell under the
 * same feature (run.hermetic -> run.hermetic.own-login, ...). */
export function unrecordedNoteConditions(): string[] {
  const hits: string[] = [];
  for (const agent of AGENT_IDS) for (const feature of BASE_FEATURES) {
    if (conditionSentences(agent, feature).length === 0) continue;
    const recorded = NARROW_FEATURES.some((narrow) => narrow.startsWith(`${feature}.`) && narrowGap(agent, narrow) !== undefined);
    if (!recorded) hits.push(`${agent} ${feature}`);
  }
  return hits.sort();
}
