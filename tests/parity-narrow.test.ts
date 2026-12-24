/** The narrow parity cells (src/parity/narrow-features.ts) against the code.
 * Three kinds of check, and every narrow feature has at least one:
 * - probe: the plain request goes through the real validator for every
 *   harness (agy, aider, claude, cline, codex, copilot, cursor, droid, goose,
 *   gemini, kimi, opencode, openhands, pi, qwen, zai); a declared gap must
 *   refuse with its text and exit code 64, and every other harness must pass;
 * - table: the declared gaps equal a capability table of the source;
 * - pin: the source text that states the behavior is still there. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import { OpencodeAdapter } from "../src/adapters/opencode.js";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import { AGENT_IDS, getAdapter } from "../src/adapters/index.js";
import { isEstimatedAgent } from "../src/cost-estimate.js";
import { EVENTS_COVERAGE } from "../src/events-out-coverage.js";
import { isUnproven } from "../src/unproven-carriers.js";
import { NARROW_CELLS, NARROW_FEATURES, PARITY, type NarrowFeature } from "../src/parity/index.js";
import { narrowGap } from "../src/parity/narrow.js";
import { FIRST_NARROW_FEATURES } from "../src/parity/narrow-features.js";
import { MORE_NARROW_FEATURES } from "../src/parity/narrow-more-features.js";
import { DEFAULT_ROUTE_AGENTS, METER_BUDGET_AGENTS, METER_CAPS, METER_SERVED_AGENTS, OWN_CONFIG_ROUTE_AGENTS, OWN_ROUTE_UNCOVERED_LOGINS, RECORD_SERVED_AGENTS } from "../src/provider-meter/route.js";
import { PROVIDER_NET_HOSTS, providerNetTargets } from "../src/provider-net.js";
import { RESULT_ANSWER_FIELD } from "../src/result-envelope/index.js";
import { COMMON_ANSWER_FIELD, withCommonAnswerField } from "../src/result-envelope/common-answer.js";
import { SESSION_AGENTS } from "../src/session/cli-agents.js";
import { SESSION_BUDGET_HARNESSES } from "../src/session/session-budget-carriers.js";
import { NATIVE_SESSION_BUDGET, SESSION_METER_CAPS } from "../src/session/session-meter.js";
import { TUI_BUDGET_HARNESSES } from "../src/tui-budget.js";
import { TUI_METER_CAPS } from "../src/tui-meter.js";
import type { AgentId } from "../src/types.js";
import { capture, installBoundary, runProbe, sessionProbe, tuiProbe, type ProbeOutcome } from "./helpers/parity-narrow-probes.js";

const root = resolve(import.meta.dir, "..");
const sorted = (values: Iterable<string>) => [...values].sort();
const gapAgents = (feature: NarrowFeature): AgentId[] => AGENT_IDS.filter((agent) => narrowGap(agent, feature) !== undefined);
let cwd: string;
let restores: Array<() => void> = [];
beforeAll(() => { cwd = fs.mkdtempSync(join(root, "scratch/fix/parity-narrow-")); });
afterAll(() => { fs.rmdirSync(cwd); });
beforeEach(() => { restores = installBoundary(cwd); });
afterEach(() => { for (const restore of restores.splice(0).reverse()) restore(); });

type Probe = (agent: AgentId) => ProbeOutcome | Promise<ProbeOutcome>;
/** The stored settings a hermetic run carries its provider from, by path under the home. */
const HERMETIC_OWN_SETTINGS: Partial<Record<AgentId, [string, string]>> = {
  goose: [".config/goose/config.yaml", "GOOSE_PROVIDER: ollama\nGOOSE_MODEL: parity-model\n"],
  openhands: [".openhands/agent_settings.json", JSON.stringify({ llm: { model: "openai/parity-model", api_key: "synthetic-key" } })],
};
function ownSettingsHome(agent: AgentId): string {
  const [path, content] = HERMETIC_OWN_SETTINGS[agent]!;
  const home = fs.mkdtempSync(join(root, "scratch/fix/parity-narrow-home-"));
  restores.push(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(join(home, path, ".."), { recursive: true });
  fs.writeFileSync(join(home, path), content);
  return home;
}
const tui = (...args: string[]): Probe => (agent) => tuiProbe(agent, [...args, "--auto", "high", "--cwd", cwd]);
/** Every harness is probed: a gap refuses, the others pass. */
const PROBES: Partial<Record<NarrowFeature, Probe>> = {
  // Goose and OpenHands carry the provider of their own stored settings (src/own-route-goose.ts, src/openhands-plain-settings.ts):
  // their own login is a home that holds such settings.
  "run.hermetic.own-login": (agent) => HERMETIC_OWN_SETTINGS[agent] === undefined ? runProbe(agent, cwd, { hermetic: true })
    : capture(() => getAdapter(agent, { HOME: ownSettingsHome(agent), PATH: "" }).validateRunRequest({ agent, prompt: "parity", autonomy: "read-only", sandboxed: true, cwd, hermetic: true })),
  "run.tools-none.own-login": (agent) => runProbe(agent, cwd, { tools: "none" }),
  "run.playwright-mcp.plain": (agent) => runProbe(agent, cwd, { enablePlaywrightMcp: true, autonomy: "low" }),
  "run.no-web.unsandboxed": (agent) => runProbe(agent, cwd, { web: false, sandboxed: false }),
  "run.effort.without-model": (agent) => runProbe(agent, cwd, { effort: "low" }),
  "run.prompt.any-text": (agent) => runProbe(agent, cwd, { prompt: "!ls" }),
  // Aider, Goose and OpenHands name the run's host in their own configuration (src/own-route.ts; tests/own-route.test.ts reads it from fixtures).
  "run.sandbox-provider-net.own-login": (agent) => capture(() => providerNetTargets(agent, OWN_CONFIG_ROUTE_AGENTS.has(agent) && agent !== "gemini" ? "https://own-configuration.invalid/v1" : undefined)),
  "session.effort": (agent) => sessionProbe(agent, cwd, { effort: "low" }),
  "session.tools.plain": (agent) => sessionProbe(agent, cwd, { tools: "none" }),
  "session.permission-policy-deny.plain": (agent) => sessionProbe(agent, cwd, { permissionPolicy: "deny" }),
  "session.permission-policy-deny.with-project-settings": (agent) =>
    sessionProbe(agent, cwd, { permissionPolicy: "deny", experimentProjectSettings: true, hermetic: true, auto: "low" }),
  "session.playwright-mcp.plain": (agent) => sessionProbe(agent, cwd, { enablePlaywrightMcp: true, auto: "low" }),
  "session.sandbox-provider-net.own-login": (agent) => sessionProbe(agent, cwd, { sandboxProviderNet: true }),
  "tui.playwright-mcp": tui("--enable-playwright-mcp"),
  "tui.effort.without-model": tui("--effort", "low"),
  // OpenCode's own login is kept where codemux can name the login's provider: the probe stands in for such a login.
  // Claude Code's own login is a home with a config directory, where its conversation records are (src/tui-budget.ts):
  // the probe's adapters have no home, so it names the records' directory.
  "tui.max-budget-usd": async (agent) => {
    const login = spyOn(OpencodeAdapter.prototype, "defaultRouteUpstream").mockReturnValue("https://login.invalid/v1");
    const records = spyOn(ClaudeAdapter.prototype, "recordProjectDir").mockReturnValue(join(cwd, "claude-records"));
    try { return await tui("--max-budget-usd", "1")(agent); } finally { records.mockRestore(); login.mockRestore(); }
  },
};
/** Only the declared gaps are probed: the validator alone cannot show the
 * supported route, which needs a launch (the meter, a hermetic home). */
const GAP_PROBES: Partial<Record<NarrowFeature, Probe>> = {
  "run.max-budget-usd.own-login": (agent) => runProbe(agent, cwd, { maxBudgetUsd: 1 }),
  "run.max-budget-usd.provider-override": (agent) => runProbe(agent, cwd, { maxBudgetUsd: 1 }, true),
  "run.hermetic.unsandboxed": (agent) => runProbe(agent, cwd, { hermetic: true, sandboxed: false }),
};

/** What a session reports on `session_started`: the driver's own capabilities with codemux's overlay in front. */
const caps = async (agent: AgentId): Promise<Record<string, unknown>> =>
  (await import("../src/session/capabilities.js")).sessionCapabilities(agent) as unknown as Record<string, unknown>;
const withCap = (cap: "maxOutputTokens" | "maxContextTokens"): AgentId[] =>
  [...AGENT_IDS.filter((agent) => METER_CAPS[agent]?.includes(cap) === true), "cursor"];
/** A TUI launch keeps a meter cap only where a live launch proved it (src/tui-meter.ts). */
const tuiUnproven = (cap: "maxOutputTokens" | "maxContextTokens") => (agent: AgentId): boolean => TUI_METER_CAPS[agent]?.includes(cap) !== true;
/** A session keeps a meter cap only where a live session proved it (src/session/session-meter.ts). */
const sessionUnproven = (cap: "maxOutputTokens" | "maxContextTokens") => (agent: AgentId): boolean => SESSION_METER_CAPS[agent]?.includes(cap) !== true;
const lacking = async (name: string): Promise<AgentId[]> => {
  const out: AgentId[] = [];
  const unproven = (await import("../src/session/capabilities.js")).SESSION_LIVE_UNPROVEN as Record<string, readonly AgentId[] | undefined>;
  for (const agent of AGENT_IDS) if ((await caps(agent))[name] === false || unproven[name]?.includes(agent) === true) out.push(agent);
  return out;
};
/** True on a provider override (the session's meter), false on the harness's own login. */
const overrideOnly = async (name: "usage_stream" | "deltas"): Promise<AgentId[]> => {
  const table = await import("../src/session/capabilities.js");
  return AGENT_IDS.filter((agent) => table.sessionCapabilities(agent)[name] === true && table.ownLoginSessionCapabilities(agent)[name] === false);
};
/** The declared gaps equal a table of the source. */
const TABLES: Partial<Record<NarrowFeature, () => AgentId[] | Promise<AgentId[]>>> = {
  // Tool events are in the normalized file where the coverage table says full and a live run showed them.
  "run.events-out.tool-events": () => AGENT_IDS.filter((agent) => EVENTS_COVERAGE[agent].contents !== "full" || isUnproven("run.events-out", agent)),
  // Gemini has a route for an API-key login only; its default login is on Google's own hosts and stays refused (src/own-route-gemini.ts).
  "run.sandbox-provider-net.own-login": () => AGENT_IDS.filter((agent) => PROVIDER_NET_HOSTS[agent] === null && (!OWN_CONFIG_ROUTE_AGENTS.has(agent) || agent === "gemini")),
  "session.sandbox-provider-net.own-login": () => AGENT_IDS.filter((agent) => PROVIDER_NET_HOSTS[agent] === null),
  "run.max-budget-usd.restricted-network": () => [...METER_BUDGET_AGENTS],
  "run.max-budget-usd.with-experiment-mcp": () => [...METER_BUDGET_AGENTS, "cursor"],
  // A harness with an own-configuration route stays a gap while one of its configured logins has no route (OWN_ROUTE_UNCOVERED_LOGINS).
  "run.served-model-evidence.own-login": () => [...METER_SERVED_AGENTS].filter((agent) => !DEFAULT_ROUTE_AGENTS.has(agent) && !RECORD_SERVED_AGENTS.has(agent) &&
    (!OWN_CONFIG_ROUTE_AGENTS.has(agent) || (OWN_ROUTE_UNCOVERED_LOGINS[agent]?.length ?? 0) > 0)),
  // The launch's last envelope step gives every harness the common field beside its own.
  "run.result-json.common-answer-field": () => AGENT_IDS.filter((agent) => {
    const stdout = `${JSON.stringify({ [RESULT_ANSWER_FIELD[agent]!]: "answer", codemux: {} })}\n`;
    const out = withCommonAnswerField({ stdout, stderr: "", exitCode: 0, success: true }, { agent, prompt: "p", resultJson: true });
    return (JSON.parse(out.stdout) as Record<string, unknown>)[COMMON_ANSWER_FIELD] !== "answer";
  }),
  "run.hermetic.own-login": () => AGENT_IDS.filter((agent) => getAdapter(agent, { PATH: "" }).capabilities().hermeticRequiresProviderOverride === true && HERMETIC_OWN_SETTINGS[agent] === undefined),
  // Goose and OpenHands: every turn carries the provider of their own stored settings into the session's home, as a hermetic run does
  // (tests/session-hermetic-own.test.ts; live on 2026-12-24).
  "session.hermetic.own-login": () => AGENT_IDS.filter((agent) => getAdapter(agent, { PATH: "" }).capabilities().hermeticRequiresProviderOverride === true && HERMETIC_OWN_SETTINGS[agent] === undefined),
  "session.permission-policy-deny.plain": () => AGENT_IDS.filter((agent) => SESSION_AGENTS[agent]?.denyRules === "hermetic"),
  "session.permission-channel": () => lacking("permissions"),
  // The harnesses with an exception to the asking rule (tests/session-asking-rule.test.ts checks every row).
  "session.permission-channel.same-asking-rule": async () => Object.keys((await import("../src/session/asking-rule.js")).ASKING_RULE_EXCEPTIONS) as AgentId[],
  "session.steer": () => lacking("steer"),
  // Codex steers natively; the others interrupt, in the first turn only where the list says so.
  "session.steer.first-turn": async () => {
    const first = (await import("../src/session/capabilities.js")).STEER_FIRST_TURN_AGENTS;
    return AGENT_IDS.filter((agent) => agent !== "codex" && !first.includes(agent));
  },
  "session.user-during-turn": () => lacking("user_during_turn"),
  "session.deltas": () => lacking("deltas"),
  "session.file-changes": () => lacking("file_changes"),
  "session.usage-stream": () => lacking("usage_stream"),
  "session.usage-stream.own-login": () => overrideOnly("usage_stream"),
  "session.deltas.own-login": () => overrideOnly("deltas"),
  // A session keeps the limit on both routes where the harness has a default route or its own flag (src/session/session-meter.ts).
  // Z.AI, Pi and Cursor have carriers of their own, each a gap only until a live run shows it (src/unproven-carriers.ts).
  "session.max-budget-usd": () => AGENT_IDS.filter((agent) => !DEFAULT_ROUTE_AGENTS.has(agent) && !NATIVE_SESSION_BUDGET.has(agent) &&
    (!SESSION_BUDGET_HARNESSES.has(agent) || isUnproven("session.max-budget-usd", agent))),
  // Codex and OpenCode: the TUI launch takes the default-route meter's provider entry (src/tui-meter.ts).
  "tui.max-budget-usd": () => AGENT_IDS.filter((agent) => !DEFAULT_ROUTE_AGENTS.has(agent) && (!TUI_BUDGET_HARNESSES.has(agent) || isUnproven("tui.max-budget-usd", agent))),
  "session.provider-override.max-output-tokens": () => withCap("maxOutputTokens").filter(sessionUnproven("maxOutputTokens")),
  "tui.provider-override.max-output-tokens": () => withCap("maxOutputTokens").filter(tuiUnproven("maxOutputTokens")),
  "session.provider-override.max-context-tokens": () => withCap("maxContextTokens").filter(sessionUnproven("maxContextTokens")),
  "tui.provider-override.max-context-tokens": () => withCap("maxContextTokens").filter(tuiUnproven("maxContextTokens")),
  "run.provider-override.max-context-tokens.compacts": () => withCap("maxContextTokens"),
};
/** Cells checked by their source pin alone: the supported side of these
 * has no executable check here. The list is explicit so a new narrow
 * feature must choose a kind. */
const PIN_ONLY: readonly NarrowFeature[] = [
  "run.max-budget-usd.every-model", "run.cost.own-login", "run.usage.all-token-fields", "run.answer-complete.truncation-signal",
  "run.result-json.session-id", "run.result-json.restricted-network", "run.hermetic.any-cwd.unsandboxed",
  "run.hermetic.keeps-model-preference", "run.effort.none.every-model", "run.every-installed-binary",
  "run.sandbox-trust-untrusted.own-login", "run.experiment-mcp.own-login", "run.experiment-mcp.unchanged-schema",
  "run.experiment-project-settings.every-autonomy", "run.provider-override.single-token-cap",
  "check.hermetic.with-options", "check.hermetic.session", "check.tools-none.print-sandbox", "run.tools-none.writable-autonomy.plain", "run.hermetic.without-cwd", "session.hermetic.any-cwd", "session.private-home.created",
  "session.final.removes-home", "session.resume.repeated", "session.interrupt.keeps-work", "session.interrupt.first-turn", "session.permission-channel.every-low-session",
  "session.rebind-cwd.keeps-native-id", "session.harness-home.own-login", "tui.operator-customization",
];

test("every narrow feature has a check, and every harness has every narrow cell", () => {
  const checked = new Set<string>([...Object.keys(PROBES), ...Object.keys(GAP_PROBES), ...Object.keys(TABLES), ...PIN_ONLY]);
  // The second set (narrow-more-features.ts) has its kinds in tests/parity-classes.test.ts.
  expect(sorted(checked)).toEqual(sorted(FIRST_NARROW_FEATURES));
  expect(sorted([...FIRST_NARROW_FEATURES, ...MORE_NARROW_FEATURES])).toEqual(sorted(NARROW_FEATURES));
  for (const feature of PIN_ONLY) expect(feature in PROBES || feature in TABLES, feature).toBe(false);
  for (const agent of AGENT_IDS) for (const feature of NARROW_FEATURES) {
    const found = narrowGap(agent, feature);
    expect(PARITY[agent][feature].state, `${agent} ${feature}`).toBe(found === undefined ? "supported" : "harness-limitation");
  }
});

test("no harness is named twice in one cell, and every pin is in the source", () => {
  const missing: string[] = [];
  for (const feature of NARROW_FEATURES) {
    const seen = new Set<string>();
    for (const entry of NARROW_CELLS[feature].gaps) {
      for (const agent of entry.agents) { expect(seen.has(agent), `${feature} ${agent}`).toBe(false); seen.add(agent); }
      expect(entry.reason.trim().length, feature).toBeGreaterThan(20);
      expect(entry.refusal.trim().length, feature).toBeGreaterThan(0);
      const path = join(root, entry.pin.file);
      if (!fs.existsSync(path) || !fs.readFileSync(path, "utf8").includes(entry.pin.text)) missing.push(`${feature}: ${entry.pin.file}: ${entry.pin.text}`);
    }
  }
  expect(missing).toEqual([]);
});

describe("probes: the plain request through the real validator", () => {
  for (const [feature, probe] of Object.entries(PROBES) as [NarrowFeature, Probe][]) test(feature, async () => {
    const problems: string[] = [];
    for (const agent of AGENT_IDS) {
      const declared = narrowGap(agent, feature);
      const outcome = await probe(agent);
      if (declared === undefined) { if (outcome.message !== null) problems.push(`${agent} is declared supported and refuses: ${outcome.message}`); }
      else if (outcome.message === null) problems.push(`${agent} is declared a gap and passes`);
      else if (outcome.code !== 64 || !outcome.message.includes(declared.refusal)) problems.push(`${agent} refuses with another text (${outcome.code}): ${outcome.message}`);
    }
    expect(problems).toEqual([]);
  });
  for (const [feature, probe] of Object.entries(GAP_PROBES) as [NarrowFeature, Probe][]) test(`${feature} (declared gaps)`, async () => {
    for (const agent of gapAgents(feature)) {
      const outcome = await probe(agent);
      expect(outcome.code, `${agent}: ${outcome.message}`).toBe(64);
      expect(outcome.message, agent).toContain(narrowGap(agent, feature)!.refusal);
    }
  });
});

describe("tables: the declared gaps equal the source's own table", () => {
  for (const [feature, table] of Object.entries(TABLES) as [NarrowFeature, () => AgentId[] | Promise<AgentId[]>][]) test(feature, async () => {
    expect(sorted(gapAgents(feature)), feature).toEqual(sorted(await table()));
  });
  test("no harness with a cost estimate is declared without one, and the reverse", () => {
    for (const agent of gapAgents("run.cost.own-login")) expect(isEstimatedAgent(agent), agent).toBe(false);
    for (const agent of AGENT_IDS) if (isEstimatedAgent(agent)) expect(narrowGap(agent, "run.cost.own-login"), agent).toBeUndefined();
  });
});
