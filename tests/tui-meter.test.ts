/** The provider meter of a `codemux tui` launch (src/tui-meter.ts): which
 * launches get one, what the adapter then accepts and delivers, and which
 * spend limits are refused. Real adapters over a synthetic environment;
 * no harness is run. */
import { afterEach, describe, expect, test } from "bun:test";
import { getAdapter } from "../src/adapters/index.js";
import { METER_CAPS } from "../src/provider-meter/route.js";
import { readProviderOverride } from "../src/provider-override.js";
import { openTuiMeter, TUI_METER_CAPS, type TuiMeter, type TuiMeterInput } from "../src/tui-meter.js";
import type { AgentId } from "../src/types.js";

const open: TuiMeter[] = [];
afterEach(async () => { for (const meter of open.splice(0)) await meter.end(); });

function environment(agent: AgentId, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const prefix = `CODEMUX_${agent.toUpperCase()}_PROVIDER_`;
  return { PATH: "", HOME: "/nonexistent-home", [`${prefix}BASE_URL`]: "https://provider.invalid/v1", [`${prefix}API_KEY`]: "synthetic-key",
    [`${prefix}MODEL`]: "selected-model", ...Object.fromEntries(Object.entries(extra).map(([name, value]) => [`${prefix}${name}`, value])) };
}
const PRICE = { INPUT_USD_PER_MTOK: "1", OUTPUT_USD_PER_MTOK: "2" };
const plain: TuiMeterInput = { model: undefined, maxBudgetUsd: undefined, networkRestricted: false, printOnly: false };

function meter(agent: AgentId, env: NodeJS.ProcessEnv, input: Partial<TuiMeterInput> = {}): TuiMeter | null {
  const opened = openTuiMeter(getAdapter(agent, env), { ...plain, ...input });
  if (opened) open.push(opened);
  return opened;
}

describe("the TUI launch's provider meter", () => {
  test.each(["claude", "codex", "aider", "opencode", "gemini", "openhands"] as const)("%s: a launch with no meter-kept cap and no spend limit gets no meter and is not a metered launch", (agent) => {
    for (const env of [{ PATH: "", HOME: "/nonexistent-home" }, environment(agent)]) {
      const adapter = getAdapter(agent, env);
      expect(openTuiMeter(adapter, plain)).toBeNull();
      expect(adapter.meteredCommand).toBe(false);
    }
  });

  const allCaps = Object.entries(METER_CAPS).flatMap(([agent, caps]) => caps!.map((cap) => [agent as AgentId, cap] as const));
  const proven = (agent: AgentId, cap: "maxOutputTokens" | "maxContextTokens") => TUI_METER_CAPS[agent]?.includes(cap) === true;
  const capCases = allCaps.filter(([agent, cap]) => proven(agent, cap));
  const variable = (cap: string) => cap === "maxOutputTokens" ? "MAX_OUTPUT_TOKENS" : "MAX_CONTEXT_TOKENS";

  // Live TUI launches, 2026-12-23 (Linux). Droid's context cap has none: its TUI asks for a Factory login.
  const PROVEN = ["agy:maxContextTokens", "agy:maxOutputTokens", "aider:maxContextTokens", "codex:maxOutputTokens", "gemini:maxContextTokens", "openhands:maxContextTokens", "openhands:maxOutputTokens"];
  test("the caps a TUI launch keeps are the ones a live TUI launch proved, and each is a meter cap", () => {
    expect(capCases.map(([agent, cap]) => `${agent}:${cap}`).sort()).toEqual(PROVEN);
    expect(Object.entries(TUI_METER_CAPS).flatMap(([agent, caps]) => caps!.map((cap) => `${agent}:${cap}`)).sort()).toEqual(PROVEN);
  });

  test.each(allCaps.filter(([agent, cap]) => !proven(agent, cap)))("%s: the provider %s cap stays refused on a TUI launch, with or without a spend limit", (agent, cap) => {
    const env = environment(agent, { [variable(cap)]: "512", ...PRICE });
    const adapter = getAdapter(agent, env);
    expect(openTuiMeter(adapter, plain)).toBeNull();
    expect(adapter.meteredCommand).toBe(false);
    const issue = adapter.providerOverrideIssue();
    expect(issue!.toLowerCase()).toContain(agent);
    expect(issue).toContain("cannot");
    expect(() => openTuiMeter(getAdapter(agent, env), { ...plain, maxBudgetUsd: 1 })).toThrow(issue!);
    expect(readProviderOverride(agent, env)!.baseUrl).toBe("https://provider.invalid/v1");
  });

  test.each(capCases)("%s: a provider %s cap the harness has no setting for is kept by the meter of the TUI launch", async (agent, cap) => {
    const env = environment(agent, { [variable(cap)]: "512" });
    // Without the meter the adapter refuses the cap.
    expect(getAdapter(agent, env).providerOverrideIssue()).toContain("cannot");
    const adapter = getAdapter(agent, env);
    const opened = openTuiMeter(adapter, plain);
    expect(opened).not.toBeNull();
    open.push(opened!);
    // The adapter now delivers the meter's loopback URL and accepts the cap.
    expect(readProviderOverride(agent, env)!.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
    expect(adapter.providerOverrideIssue()).toBeNull();
    const lines = await opened!.end();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith("codemux: provider meter: 0 model request(s)");
    expect(lines[0]).toContain(cap === "maxOutputTokens" ? "output cap 512 applied to 0" : "0 refused above the context cap of 512");
    // Closed: the override reads as the operator wrote it again.
    expect(readProviderOverride(agent, env)!.baseUrl).toBe("https://provider.invalid/v1");
    expect(await opened!.end()).toEqual([]);
  });

  test("a cap is refused, not dropped, when the sandbox leaves no route to the meter", () => {
    expect(() => meter("codex", environment("codex", { MAX_OUTPUT_TOKENS: "512" }), { networkRestricted: true }))
      .toThrow("codex carries its provider token cap through codemux's provider meter, a loopback HTTP proxy, and refuses --sandbox-no-net");
  });

  test.each(["aider", "cline", "copilot", "droid", "goose", "gemini", "kimi", "openhands", "qwen", "agy"] as const)("%s: --max-budget-usd is kept on a provider override and refused on the harness's own login", async (agent) => {
    const opened = meter(agent, environment(agent, PRICE), { maxBudgetUsd: 1.5 });
    expect(opened).not.toBeNull();
    const lines = await opened!.end();
    expect(lines[0]).toContain("spent 0 of 1.5 USD");
    // No request passed through the meter: the launch says the limit was not kept.
    expect(lines[1]).toBe("codemux: no model request passed through the provider meter, so the spend limit was not kept");
    expect(() => meter(agent, { PATH: "", HOME: "/nonexistent-home" }, { maxBudgetUsd: 1.5 }))
      .toThrow(`--max-budget-usd on tui needs a provider override for ${agent}`);
  });

  test("codex: --max-budget-usd on its own login opens the default-route meter, and the TUI command points Codex at it", async () => {
    const env = { PATH: "", HOME: "/nonexistent-home" };
    const adapter = getAdapter("codex", env);
    expect(adapter.buildTuiCommand(undefined, "read-only").join(" ")).not.toContain("model_providers");
    const opened = openTuiMeter(adapter, { ...plain, maxBudgetUsd: 2 });
    expect(opened).not.toBeNull();
    open.push(opened!);
    const command = adapter.buildTuiCommand(undefined, "read-only").join(" ");
    expect(command).toMatch(/model_providers\.[a-z_-]+\.base_url="http:\/\/127\.0\.0\.1:\d+\//);
    expect(command).toContain("features.enable_request_compression=false");
    expect((await opened!.end())[0]).toContain("spent 0 of 2 USD");
    expect(adapter.buildTuiCommand(undefined, "read-only").join(" ")).not.toContain("model_providers");
  });

  test("opencode: --max-budget-usd on its own login is refused when codemux cannot name the login's provider (the kept case: tests/session-budget-carriers.test.ts)", () => {
    expect(() => meter("opencode", { PATH: "", HOME: "/nonexistent-home" }, { maxBudgetUsd: 1 })).toThrow("--max-budget-usd on tui needs a provider override for opencode");
  });

  // Their carriers (src/tui-budget.ts) have no live run yet (tests/tui-budget.test.ts covers the carriers; Claude Code's, Z.AI's and Cursor's are proven).
  test.each(["pi"] as const)("%s: --max-budget-usd is refused on tui by name, with or without an override, until the launch asks to try the carrier", (agent) => {
    const tried = process.env.CODEMUX_TRY_UNPROVEN;
    delete process.env.CODEMUX_TRY_UNPROVEN;
    try { check(agent); } finally { if (tried !== undefined) process.env.CODEMUX_TRY_UNPROVEN = tried; }
  });
  const check = (agent: "pi"): void => {
    for (const env of [{ PATH: "", HOME: "/nonexistent-home" }, environment(agent, PRICE)]) {
      expect(() => meter(agent, env, { maxBudgetUsd: 1 })).toThrow(`--max-budget-usd is not supported on tui for ${agent}`);
    }
  };

  test("a spend limit on an override without a price is refused before anything listens", () => {
    expect(() => meter("aider", environment("aider"), { maxBudgetUsd: 1 })).toThrow("needs a price");
  });

  test("--print-sandbox opens the route and nothing listens", async () => {
    const env = environment("aider", { MAX_CONTEXT_TOKENS: "1000" });
    const opened = meter("aider", env, { printOnly: true });
    expect(opened).not.toBeNull();
    expect(readProviderOverride("aider", env)!.baseUrl).not.toBe("https://provider.invalid/v1");
    expect(await opened!.end()).toEqual([]);
  });
});
