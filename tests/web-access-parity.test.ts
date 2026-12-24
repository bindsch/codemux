/** The web access cells (src/parity/reasons-web-access.ts): eight narrow
 * cells, `run.web-fetch.<level>` and `run.web-search.<level>`. A harness is
 * supported only where the table records a live tool call that returned
 * content; every other state is a blocking gap with its reason. */
import { expect, test } from "bun:test";
import { PARITY } from "../src/parity/index.js";
import { AUDIT_NARROW_FEATURES } from "../src/parity/narrow-more-features.js";
import { narrowGap } from "../src/parity/narrow.js";
import { WEB_ACCESS, WEB_ACCESS_FEATURES, WEB_GAP_LABEL, WEB_LEVELS, WEB_TOOLS } from "../src/parity/reasons-web-access.js";
import { AGENT_IDS } from "../src/types.js";

test("the eight cells are audit narrow features", () => {
  expect(WEB_ACCESS_FEATURES).toHaveLength(8);
  for (const feature of WEB_ACCESS_FEATURES) expect(AUDIT_NARROW_FEATURES as readonly string[]).toContain(feature);
});

test("every harness has a recorded state at every level for both tools", () => {
  expect(Object.keys(WEB_ACCESS).sort()).toEqual([...AGENT_IDS].sort());
  for (const agent of AGENT_IDS) for (const tool of WEB_TOOLS) for (const level of WEB_LEVELS) {
    expect(WEB_ACCESS[agent][tool][level].text.length, `${agent} ${tool} ${level}`).toBeGreaterThan(20);
  }
});

test("a cell is supported exactly where a live tool call returned content, and a gap says which kind it is", () => {
  for (const agent of AGENT_IDS) for (const tool of WEB_TOOLS) for (const level of WEB_LEVELS) {
    const feature = `run.web-${tool}.${level}` as const;
    const entry = WEB_ACCESS[agent][tool][level];
    const found = narrowGap(agent, feature);
    if (entry.state === "works") {
      expect(found, `${agent} ${feature}`).toBeUndefined();
      expect(PARITY[agent][feature].state).toBe("supported");
    } else {
      expect(found?.reason, `${agent} ${feature}`).toBe(entry.text);
      expect(found?.refusal).toBe(WEB_GAP_LABEL[entry.state]);
      expect(PARITY[agent][feature].state).toBe("harness-limitation");
    }
  }
});

test("a harness that was not probed is a gap, not a pass", () => {
  // Codex and agy have no readable tool-call stream, so no level was probed.
  for (const agent of ["codex", "agy"] as const) for (const feature of WEB_ACCESS_FEATURES) {
    expect(narrowGap(agent, feature)?.refusal, `${agent} ${feature}`).toBe("not probed");
  }
});

test("Cursor medium stays a gap with the denial text", () => {
  for (const tool of WEB_TOOLS) {
    const found = narrowGap("cursor", `run.web-${tool}.medium`);
    expect(found?.refusal).toBe("denied by the harness's approval gate");
    expect(found?.reason).toContain("User Rejected");
  }
});
