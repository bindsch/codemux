import { cursorRecordOutcome } from "./cursor-chat.js";
import { expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_ROUTE_AGENTS, METER_BUDGET_AGENTS } from "../../src/provider-meter/route.js";
import { PARITY, type ParityFeature } from "../../src/parity/index.js";
import { getAdapter } from "../../src/adapters/index.js";
import { METER_SERVED_AGENTS, openRunMeter, runProviderOverrideIssue, withMeterReading } from "../../src/provider-meter/launch.js";
import { providerOverrideEnvNames, readProviderOverride } from "../../src/provider-override.js";
import type { AgentId } from "../../src/types.js";

// A run is judged as a run: with the caps its provider meter carries.
export { METER_SERVED_AGENTS, runProviderOverrideIssue };

/** The executable check behind a `check.provider-override.served-model`
 * cell that codemux's provider meter supports: a run of this agent with
 * an override opens the meter route, the adapter is then handed the
 * meter's URL, and a metered reading reaches the result and the
 * envelope. Synthetic: a print-only meter listens on nothing. */
export function meterServedOutcome(agent: AgentId): { message: string | null; code: number | null } {
  const names = providerOverrideEnvNames(agent);
  const environment = { PATH: "", [names.baseUrl]: "https://parity.invalid/v1", [names.apiKey]: "synthetic-key", [names.model]: "parity-model" };
  const request = { agent, prompt: "parity", resultJson: true };
  const meter = openRunMeter(getAdapter(agent, environment), request, { networkRestricted: false, printOnly: true });
  expect(meter, `${agent} gets a provider meter`).not.toBeNull();
  try {
    expect(readProviderOverride(agent, environment)!.baseUrl, agent).toBe("http://127.0.0.1:0/v1");
  } finally { void meter!.close(); }
  expect(readProviderOverride(agent, environment)!.baseUrl, agent).toBe("https://parity.invalid/v1");
  const result = withMeterReading(
    { stdout: `${JSON.stringify({ codemux: { agent, served_model: null, failure_code: null } })}\n`, stderr: "", exitCode: 0, success: true },
    request, { records: [], servedModel: "parity-served", spentUsd: 0, stop: null, contextRefusals: 0 }, {});
  expect(result.servedModel, agent).toBe("parity-served");
  expect(JSON.parse(result.stdout).codemux.served_model, agent).toBe("parity-served");
  return { message: null, code: null };
}

/** The executable check behind the served-model and spend-limit cells of
 * a harness with a default-route meter: on a run without an override the
 * meter opens in front of the harness's own endpoint, a metered reading
 * reaches the result, and the limit is accepted only where a meter runs. */
export function defaultRouteOutcome(agent: AgentId, budget: boolean): { message: string | null; code: number | null } {
  expect(DEFAULT_ROUTE_AGENTS.has(agent), agent).toBe(true);
  const home = mkdtempSync(join(tmpdir(), "codemux-parity-route-"));
  try {
    mkdirSync(join(home, ".cache", "opencode"), { recursive: true });
    writeFileSync(join(home, ".cache", "opencode", "models.json"), JSON.stringify({ parity: { api: "https://parity.invalid/v1" } }));
    const environment = { PATH: "", HOME: home };
    const request = { agent, prompt: "parity", resultJson: true, ...(agent === "opencode" ? { model: "parity/model" } : {}), ...(budget ? { maxBudgetUsd: 1 } : {}) };
    if (budget) {
      expect(() => getAdapter(agent, environment).validateRunRequest({ ...request, autonomy: "high" }), agent).toThrow("has no spend limit flag");
      expect(() => getAdapter(agent, environment).forMeteredCommand().validateRunRequest({ ...request, autonomy: "high" }), agent).not.toThrow();
    }
    const meter = openRunMeter(getAdapter(agent, environment), request, { networkRestricted: false, printOnly: true });
    expect(meter, `${agent} gets a default-route meter`).not.toBeNull();
    void meter!.close();
    const result = withMeterReading(
      { stdout: `${JSON.stringify({ codemux: { agent, served_model: null, failure_code: null } })}\n`, stderr: "", exitCode: 0, success: true },
      request, { records: [], servedModel: "parity-served", spentUsd: 0, stop: null, contextRefusals: 0 }, {});
    expect(result.servedModel, agent).toBe("parity-served");
    expect(JSON.parse(result.stdout).codemux.served_model, agent).toBe("parity-served");
  } finally { rmSync(home, { recursive: true, force: true }); }
  return { message: null, code: null };
}

/** Harnesses that also keep the limit on their own login, with no meter,
 * from their own record of each model request (src/adapters/agy-spend-monitor.ts).
 * Their cell's note starts with RECORD_BUDGET_NOTE. */
export const RECORD_BUDGET_AGENTS: ReadonlySet<AgentId> = new Set<AgentId>(["agy", "kimi"]);
/** Kimi's cells start with this: its own login is served from Kimi's session record (src/adapters/kimi-spend.ts). */
export const OWN_LOGIN_NOTE = "Override route and own login.";
export const RECORD_BUDGET_NOTE = "Run and check, on both routes; a session and a TUI launch on the override route";

/** The executable check behind a spend-limit cell kept by the meter on
 * the override route: without an override the flag is refused (accepted
 * on a run of a RECORD_BUDGET_AGENTS harness, which gets no meter and is
 * still refused off a run), on a metered override run it is accepted and
 * the meter opens, and a reading that reached the limit fails the run
 * with its code and budget block. */
export function overrideBudgetOutcome(agent: AgentId): { message: string | null; code: number | null } {
  const names = providerOverrideEnvNames(agent);
  const prefix = `CODEMUX_${agent.toUpperCase()}_PROVIDER_`;
  const environment = { PATH: "", [names.baseUrl]: "https://parity.invalid/v1", [names.apiKey]: "synthetic-key", [names.model]: "parity-model",
    [`${prefix}INPUT_USD_PER_MTOK`]: "1", [`${prefix}OUTPUT_USD_PER_MTOK`]: "2" };
  const cwd = mkdtempSync(join(tmpdir(), "codemux-parity-budget-"));
  const request = { agent, prompt: "parity", resultJson: true, maxBudgetUsd: 1, cwd };
  const refusal = `${agent} has no spend limit flag; --max-budget-usd is unsupported`;
  const ownLogin = (): void => getAdapter(agent, { PATH: "" }).forMeteredCommand().validateRunRequest({ ...request, autonomy: "high" });
  if (RECORD_BUDGET_AGENTS.has(agent)) {
    expect(ownLogin, agent).not.toThrow();
    expect(openRunMeter(getAdapter(agent, { PATH: "" }), request, { networkRestricted: false, printOnly: true }), `${agent} on its own login`).toBeNull();
    expect(() => getAdapter(agent, { PATH: "" }).validateRunRequest({ ...request, autonomy: "high" }), agent).toThrow(refusal);
  } else expect(ownLogin, agent).toThrow(refusal);
  expect(() => getAdapter(agent, environment).validateRunRequest({ ...request, autonomy: "high" }), agent).toThrow(refusal);
  try {
    expect(() => getAdapter(agent, environment).forMeteredCommand().validateRunRequest({ ...request, autonomy: "high" }), agent).not.toThrow();
    const meter = openRunMeter(getAdapter(agent, environment), request, { networkRestricted: false, printOnly: true });
    expect(meter, `${agent} gets a provider meter for the limit`).not.toBeNull();
    void meter!.close();
  } finally { rmSync(cwd, { recursive: true, force: true }); }
  const result = withMeterReading(
    { stdout: `${JSON.stringify({ codemux: { agent, served_model: null, failure_code: null } })}\n`, stderr: "", exitCode: 0, success: true },
    request, { records: [], servedModel: "parity-served", spentUsd: 1.2, stop: "budget-limit", contextRefusals: 0 }, { budget: { limitUsd: 1, price: () => null } });
  expect(result.success, agent).toBe(false);
  expect(JSON.parse(result.stdout).codemux, agent).toMatchObject({ failure_code: "budget-limit", budget: { limit_usd: 1, spent_usd: 1.2, cost_source: "provider-meter" } });
  return { message: null, code: null };
}

/** The meter's check for a served-model or spend-limit run cell, or
 * undefined when the cell is not one the meter carries. */
/** How the note of a cell that the meter also carries on the harness's own configuration starts. */
export const OWN_CONFIGURATION_NOTE = "Override route and own configuration.";

export function meterCellOutcome(agent: AgentId, feature: ParityFeature): { message: string | null; code: number | null } | undefined {
  if (feature !== "run.max-budget-usd" && feature !== "run.served-model-evidence" && feature !== "run.cost") return undefined;
  // Cursor keeps all three from its own reports, with no meter.
  if (agent === "cursor") return cursorRecordOutcome(feature, "11111111-1111-4111-8111-111111111111");
  const budget = feature === "run.max-budget-usd";
  if (feature === "run.cost") {
    const cost = PARITY[agent][feature];
    return cost.state === "supported" && cost.note?.startsWith("Override route only.") === true ? meterCostOutcome(agent) : undefined;
  }
  if (DEFAULT_ROUTE_AGENTS.has(agent)) return defaultRouteOutcome(agent, budget);
  const state = PARITY[agent][feature];
  // The override-route cells say so in their note (parity/reasons-meter-route.ts).
  const prefix = budget && RECORD_BUDGET_AGENTS.has(agent) ? RECORD_BUDGET_NOTE : "Override route only.";
  // Aider, Goose and OpenHands also get the meter on their own configuration (src/own-route.ts); the override route is what this check runs.
  if (state.state !== "supported" || (state.note?.startsWith(prefix) !== true && state.note?.startsWith(OWN_CONFIGURATION_NOTE) !== true && state.note?.startsWith(OWN_LOGIN_NOTE) !== true)) return undefined;
  expect((budget ? METER_BUDGET_AGENTS : METER_SERVED_AGENTS).has(agent), `${agent} ${feature}`).toBe(true);
  return budget ? overrideBudgetOutcome(agent) : meterServedOutcome(agent);
}

/** The executable check behind a `run.cost` cell the meter carries: the
 * harness reports no cost, an override run opens the meter without a
 * spend limit, and a priced reading reaches the envelope as the labeled
 * estimate while `cost_usd` stays null. A harness-reported `cost_usd`
 * (the other way to satisfy the cell) is checked by the reporting parsers. */
export function meterCostOutcome(agent: AgentId): { message: string | null; code: number | null } {
  const names = providerOverrideEnvNames(agent);
  const prefix = `CODEMUX_${agent.toUpperCase()}_PROVIDER_`;
  const environment = { PATH: "", [names.baseUrl]: "https://parity.invalid/v1", [names.apiKey]: "synthetic-key", [names.model]: "parity-model",
    [`${prefix}INPUT_USD_PER_MTOK`]: "1", [`${prefix}OUTPUT_USD_PER_MTOK`]: "2" };
  const request = { agent, prompt: "parity", resultJson: true };
  const meter = openRunMeter(getAdapter(agent, environment), request, { networkRestricted: false, printOnly: true });
  expect(meter, `${agent} gets a provider meter for its cost estimate`).not.toBeNull();
  void meter!.close();
  expect(openRunMeter(getAdapter(agent, { PATH: "" }), request, { networkRestricted: false, printOnly: true }), `${agent} without an override`).toBeNull();
  const usage = { input_tokens: 10, output_tokens: 2, cached_input_tokens: 3, total_tokens: 15, cost_usd: null };
  const answered = { path: "/v1/chat/completions", wire: "openai-chat" as const, status: 200, requestedModel: "parity-model", servedModel: "parity-served",
    usage: { input: 10, cacheRead: 3, cacheWrite: 0, output: 2, reportedCostUsd: null, priceKnown: true }, costUsd: 0.25, refused: null, loweredOutputCap: false, complete: true };
  const result = withMeterReading(
    { stdout: `${JSON.stringify({ codemux: { agent, served_model: null, failure_code: null, usage } })}\n`, stderr: "", exitCode: 0, success: true },
    request, { records: [answered], servedModel: "parity-served", spentUsd: 0.25, stop: null, contextRefusals: 0 }, { price: () => null, priceStated: true });
  expect(result.success, agent).toBe(true);
  expect(JSON.parse(result.stdout).codemux.usage, agent).toEqual({ ...usage, cost_estimate_usd: 0.25, cost_source: "provider-meter", cost_estimate_price: "stated" });
  return { message: null, code: null };
}
