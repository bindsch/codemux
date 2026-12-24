import type { AgentId } from "../types.js";
import { RUN_NARROW } from "./declarations-narrow-run.js";
import { SESSION_NARROW } from "./declarations-narrow-session.js";
import { limitation, supported, type FeatureState } from "./features.js";
import { AUDIT_NARROW } from "./declarations-narrow-audit.js";
import { NOTE_NARROW } from "./declarations-narrow-notes.js";
import { REFUSAL_NARROW } from "./declarations-narrow-refusals.js";
import { NARROW_FEATURES, NARROW_READ, NARROW_TEST, type NarrowCell, type NarrowFeature, type NarrowGap } from "./narrow-features.js";

export const NARROW_CELLS: Readonly<Record<NarrowFeature, NarrowCell>> = { ...RUN_NARROW, ...SESSION_NARROW, ...REFUSAL_NARROW, ...NOTE_NARROW, ...AUDIT_NARROW };

/** The gap a harness has in a narrow cell, if any. */
export function narrowGap(agent: AgentId, feature: NarrowFeature): NarrowGap | undefined {
  return NARROW_CELLS[feature].gaps.find((entry) => entry.agents.includes(agent));
}

/** One harness's narrow cells: a gap is a blocking limitation whose
 * evidence is the place in codemux's source that states the behavior. */
export function narrowDeclaration(agent: AgentId): Record<NarrowFeature, FeatureState> {
  const cells = {} as Record<NarrowFeature, FeatureState>;
  for (const feature of NARROW_FEATURES) {
    const found = narrowGap(agent, feature);
    cells[feature] = found === undefined ? supported(NARROW_TEST)
      : limitation(found.reason, `${found.pin.file}, read ${NARROW_READ}: "${found.pin.text}"`, found.refusal, NARROW_TEST);
  }
  return cells;
}
