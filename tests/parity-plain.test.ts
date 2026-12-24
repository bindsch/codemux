/** Every broad parity cell that has an option, in the plain setup: no
 * provider override, not hermetic, not sandboxed (a session keeps the
 * sandbox, which every harness requires at the default autonomy), the
 * default autonomy, and nothing else but the feature's own option. The
 * request goes through the real validator for every harness (agy, aider,
 * claude, cline, codex, copilot, cursor, droid, goose, gemini, kimi,
 * opencode, openhands, pi, qwen, zai).
 *
 * A harness whose broad cell is supported must accept the plain request,
 * or it must have a gap in a narrow cell under that feature whose refusal
 * text is the one the validator gives. A supported cell can therefore not
 * rest on a setup that the test of the cell chose for the harness. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import { NARROW_CELLS, NARROW_FEATURES, PARITY, type NarrowFeature } from "../src/parity/index.js";
import type { BaseFeature } from "../src/parity/features.js";
import { narrowGap } from "../src/parity/narrow.js";
import { AGENT_IDS, type AgentId } from "../src/types.js";
import { getAdapter } from "../src/adapters/index.js";
import { aiderInstallEnvironment } from "./helpers/aider-install.js";
import { capture, installBoundary, runProbe, sessionProbe, tuiProbe, type ProbeOutcome } from "./helpers/parity-narrow-probes.js";

const root = resolve(import.meta.dir, "..");
let cwd: string;
let restores: Array<() => void> = [];
beforeAll(() => { cwd = fs.mkdtempSync(join(root, "scratch/fix/parity-plain-")); });
afterAll(() => { fs.rmdirSync(cwd); });
beforeEach(() => { restores = installBoundary(cwd); });
afterEach(() => { for (const restore of restores.splice(0).reverse()) restore(); });

type Probe = (agent: AgentId) => ProbeOutcome | Promise<ProbeOutcome>;
const run = (input: Parameters<typeof runProbe>[2]): Probe => (agent) => runProbe(agent, cwd, { sandboxed: false, ...input });
/** A session's plain setup keeps the sandbox: without it every harness refuses the default autonomy (see the last test). */
const session = (options: Parameters<typeof sessionProbe>[2]): Probe => (agent) => sessionProbe(agent, cwd, { sandbox: true, auto: "read-only", ...options });
const tui = (...args: string[]): Probe => (agent) => tuiProbe(agent, [...args, "--cwd", cwd]);

/** The plain request of each broad feature that an option selects. */
const PLAIN: Partial<Record<BaseFeature, Probe>> = {
  "run.model": run({ model: "parity-model" }),
  "run.effort": run({ effort: "low" }),
  "run.hermetic": run({ hermetic: true }),
  "run.tools-none": run({ tools: "none" }),
  "run.no-web": run({ web: false }),
  "run.result-json": run({ resultJson: true }),
  // The run command marks the adapter as metered before it validates; the probe does the same.
  "run.max-budget-usd": (agent) => {
    const adapter = getAdapter(agent, agent === "aider" ? aiderInstallEnvironment() : {});
    (adapter as { meteredCommand?: boolean }).meteredCommand = true;
    return capture(() => adapter.validateRunRequest({ agent, prompt: "parity", autonomy: "read-only", sandboxed: false, cwd, maxBudgetUsd: 1 }));
  },
  "run.playwright-mcp": run({ enablePlaywrightMcp: true }),
  "run.experiment-project-settings": run({ experimentProjectSettings: true }),
  "session.driver": session({}),
  "session.tools": session({ tools: "none" }),
  "session.hermetic": session({ hermetic: true }),
  "session.playwright-mcp": session({ enablePlaywrightMcp: true }),
  "session.permission-policy-deny": session({ permissionPolicy: "deny" }),
  "session.experiment-project-settings": session({ experimentProjectSettings: true }),
  "tui.model": tui("--model", "parity-model"),
};

/** Narrow cells that tests/parity-narrow.test.ts checks by a source pin
 * alone, and whose request a validator call can make. The request adds
 * what the cell's name says to the sandboxed setup. A declared gap must
 * refuse; a harness declared supported must accept, or the refusal must be
 * one that another narrow cell of that harness quotes (a harness that
 * needs a provider override for --hermetic refuses for that reason).
 * Cells whose refusal comes after the validator (the launch, the run
 * command) stay pin-only: run.experiment-project-settings.every-autonomy
 * and run.sandbox-trust-untrusted.own-login were tried here and are such. */
const NARROW_REQUESTS: Partial<Record<NarrowFeature, Probe>> = {
  "run.tools-none.writable-autonomy.plain": (agent) => runProbe(agent, cwd, { tools: "none", autonomy: "low" }),
  "run.tools-none.unsandboxed": (agent) => runProbe(agent, cwd, { tools: "none", sandboxed: false }),
  "run.experiment-project-settings.without-hermetic": (agent) => runProbe(agent, cwd, { experimentProjectSettings: true }),
};

/** Rules of a feature that hold for every harness, so that the plain
 * request alone is refused on all sixteen with the same text. The test
 * checks that all sixteen do refuse with it. */
const SAME_ON_EVERY_HARNESS: Partial<Record<BaseFeature, string>> = {
  "run.playwright-mcp": "--enable-playwright-mcp requires --sandbox",
  // Copilot words it "--experiment-project-settings for copilot requires --hermetic".
  "session.experiment-project-settings": "requires --hermetic",
};

describe("the plain setup through the real validator", () => {
  for (const [feature, probe] of Object.entries(PLAIN) as [BaseFeature, Probe][]) test(feature, async () => {
    const narrow = NARROW_FEATURES.filter((name) => name.startsWith(`${feature}.`));
    const problems: string[] = [];
    const refusals = new Map<AgentId, string>();
    for (const agent of AGENT_IDS) {
      const outcome = await probe(agent);
      if (outcome.message !== null) refusals.set(agent, outcome.message);
    }
    const shared = SAME_ON_EVERY_HARNESS[feature];
    if (shared !== undefined) {
      for (const agent of AGENT_IDS) if (!(refusals.get(agent) ?? "").includes(shared)) problems.push(`${agent} does not give the rule every harness shares: ${refusals.get(agent) ?? "accepted"}`);
      expect(problems).toEqual([]);
      return;
    }
    for (const [agent, message] of refusals) {
      if (PARITY[agent][feature].state !== "supported") continue;
      const recorded = narrow.some((name) => {
        const declared = narrowGap(agent, name);
        return declared !== undefined && message.includes(declared.refusal);
      });
      if (!recorded) problems.push(`${agent} is declared supported, refuses the plain request, and no narrow cell under ${feature} quotes the refusal: ${message}`);
    }
    expect(problems).toEqual([]);
  });

  for (const [feature, probe] of Object.entries(NARROW_REQUESTS) as [NarrowFeature, Probe][]) test(`${feature} (a pin-only cell, by its request)`, async () => {
    const problems: string[] = [];
    for (const agent of AGENT_IDS) {
      const outcome = await probe(agent);
      const declared = narrowGap(agent, feature);
      if (declared !== undefined) {
        if (outcome.message === null) problems.push(`${agent} is declared a gap and the validator accepts the request`);
        continue;
      }
      if (outcome.message === null) continue;
      const quoted = NARROW_FEATURES.some((name) => { const other = narrowGap(agent, name); return other !== undefined && outcome.message!.includes(other.refusal); });
      if (!quoted) problems.push(`${agent} is declared supported and refuses with a text no narrow cell quotes: ${outcome.message}`);
    }
    expect(problems).toEqual([]);
  });

  test("a session without the sandbox is refused at the default autonomy on every harness, with one text", async () => {
    for (const agent of AGENT_IDS) {
      const outcome = await sessionProbe(agent, cwd, { sandbox: false, auto: "read-only" });
      expect(outcome.message, agent).toContain(`${agent} cannot enforce 'read-only' autonomy without --sandbox`);
    }
  });

  test("every narrow cell under a probed feature states what it means", () => {
    for (const feature of Object.keys(PLAIN)) for (const name of NARROW_FEATURES.filter((entry) => entry.startsWith(`${feature}.`))) {
      expect(NARROW_CELLS[name].means.length, name).toBeGreaterThan(20);
    }
  });
});
