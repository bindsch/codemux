/** The provider meter in a launch: which runs get one, what the adapter
 * then delivers, which caps stop being refused, and what the result
 * carries afterwards. Real adapters over a synthetic environment and an
 * in-process fake endpoint; no harness is run. */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { METER_CAPS, METER_SERVED_AGENTS, openLaunchMeter, openRunMeter, runProviderOverrideIssue, withMeterReading, type RunMeter } from "../src/provider-meter/launch.js";
import { readProviderOverride, readProviderPrice } from "../src/provider-override.js";
import type { AgentId, RunRequest, RunResult } from "../src/types.js";

const open: RunMeter[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];
afterEach(async () => {
  for (const meter of open.splice(0)) await meter.close();
  for (const server of servers.splice(0)) await server.stop(true);
});

function environment(agent: AgentId, extra: Record<string, string> = {}, base = "https://provider.invalid/v1"): NodeJS.ProcessEnv {
  const prefix = `CODEMUX_${agent.toUpperCase()}_PROVIDER_`;
  return { PATH: "", HOME: "/nonexistent-home", [`${prefix}BASE_URL`]: base, [`${prefix}API_KEY`]: "synthetic-key",
    [`${prefix}MODEL`]: "selected-model", ...Object.fromEntries(Object.entries(extra).map(([name, value]) => [`${prefix}${name}`, value])) };
}

function meterFor(agent: AgentId, env: NodeJS.ProcessEnv, request: Partial<RunRequest> = {}, networkRestricted = false, printOnly = false): RunMeter | null {
  const meter = openRunMeter(getAdapter(agent, env), { agent, prompt: "synthetic", ...request }, { networkRestricted, printOnly });
  if (meter) open.push(meter);
  return meter;
}

const ok = (stdout: string): RunResult => ({ stdout, stderr: "", exitCode: 0, success: true });
const envelope = (codemux: Record<string, unknown>): string => `${JSON.stringify({ reply: "OK", codemux })}\n`;

describe("provider meter in a launch", () => {
  test("the harnesses the meter names a served model for", () => {
    // aider has no result envelope, so its reading reaches the result and the ledger only.
    expect([...METER_SERVED_AGENTS].sort()).toEqual(["aider", "cline", "codex", "droid", "kimi", "opencode", "openhands", "qwen"]);
  });

  test.each([...METER_SERVED_AGENTS])("%s: an override run is routed through the meter; records keep the override's own URL", async (agent) => {
    const env = environment(agent);
    const adapter = getAdapter(agent, env);
    expect(readProviderOverride(agent, env)!.baseUrl).toBe("https://provider.invalid/v1");
    const meter = meterFor(agent, env);
    expect(meter).not.toBeNull();
    expect(readProviderOverride(agent, env)!.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/cmx-[0-9a-f]{32}\/v1$/);
    expect(adapter.providerOverride()!.baseUrl).toBe("https://provider.invalid/v1");
    // Another override of the same agent is not rerouted.
    expect(readProviderOverride(agent, environment(agent, {}, "https://elsewhere.invalid/v1"))!.baseUrl).toBe("https://elsewhere.invalid/v1");
    await meter!.close();
    expect(readProviderOverride(agent, env)!.baseUrl).toBe("https://provider.invalid/v1");
  });

  test("no meter without an override, on an experiment run, or for a harness with its own evidence and no cap", () => {
    expect(meterFor("opencode", { PATH: "" })).toBeNull();
    expect(meterFor("opencode", environment("opencode"), { experimentMcp: "spec.json" } as Partial<RunRequest>)).toBeNull();
    expect(meterFor("claude", environment("claude"))).toBeNull();
    expect(meterFor("goose", environment("goose"))).toBeNull();
    // copilot and gemini report no cost: an override run is metered for its cost estimate.
    expect(meterFor("copilot", environment("copilot"))).not.toBeNull();
    expect(meterFor("gemini", environment("gemini"))).not.toBeNull();
    expect(meterFor("cursor", environment("cursor"))).toBeNull();
  });

  test("a sandbox without network: no meter for evidence alone, a refusal when a cap or a spend limit needs it", () => {
    expect(meterFor("opencode", environment("opencode"), {}, true)).toBeNull();
    expect(() => meterFor("droid", environment("droid", { MAX_CONTEXT_TOKENS: "1000" }), {}, true))
      .toThrow("droid carries its provider token cap through codemux's provider meter, a loopback HTTP proxy, and refuses --sandbox-no-net");
    expect(() => meterFor("opencode", environment("opencode", { INPUT_USD_PER_MTOK: "1", OUTPUT_USD_PER_MTOK: "2" }), { maxBudgetUsd: 1 }, true))
      .toThrow("opencode carries --max-budget-usd through codemux's provider meter");
  });

  test("the caps the meter carries are accepted while it is up and refused otherwise", async () => {
    const rows: Array<[AgentId, string, string]> = Object.entries(METER_CAPS).flatMap(([agent, caps]) =>
      caps!.map((cap): [AgentId, string, string] => [agent as AgentId, cap === "maxOutputTokens" ? "MAX_OUTPUT_TOKENS" : "MAX_CONTEXT_TOKENS",
        cap === "maxOutputTokens" ? "MAX_OUTPUT_TOKENS cannot be honored" : agent === "gemini" ? "gemini cannot set provider max-context-tokens" : "MAX_CONTEXT_TOKENS cannot be honored"]));
    expect(rows.map(([agent]) => agent).sort()).toEqual(["agy", "agy", "aider", "codex", "droid", "gemini", "openhands", "openhands"]);
    for (const [agent, name, refusal] of rows) {
      const env = environment(agent, { [name]: "4096" });
      const request: RunRequest = { agent, prompt: "synthetic", autonomy: "high" };
      // A session's or the TUI's adapter: no meter, so the cap is refused.
      const plain = getAdapter(agent, env);
      expect(() => plain.validateRunRequest(request), `${agent} ${name} without a meter`).toThrow(refusal);
      expect(plain.providerOverrideIssue(), agent).toContain(refusal);
      expect(runProviderOverrideIssue(plain), agent).toBeNull();
      expect(plain.meteredCommand).toBe(false);
      // run and check: validation accepts the cap, and the launch opens the meter that carries it.
      const adapter = getAdapter(agent, env).forMeteredCommand();
      expect(() => adapter.validateRunRequest(request), `${agent} ${name} on a metered command`).not.toThrow();
      const launched = getAdapter(agent, env);
      const meter = openRunMeter(launched, request, { networkRestricted: false, printOnly: false });
      expect(meter, agent).not.toBeNull();
      open.push(meter!);
      expect(launched.meteredCommand).toBe(true);
      await meter!.close();
      // The launch refuses what it cannot carry instead of dropping it.
      expect(() => openRunMeter(getAdapter(agent, env), { ...request, experimentMcp: "spec.json" } as RunRequest, { networkRestricted: false, printOnly: false }))
        .toThrow("through codemux's provider meter, which an --experiment-mcp run does not use");
    }
    // A cap the harness has no carrier for and the meter does not list stays refused.
    const cursor = getAdapter("cursor", environment("cursor", { MAX_OUTPUT_TOKENS: "64" })).forMeteredCommand();
    expect(cursor.providerOverrideIssue()).not.toBeNull();
  });

  test("a spend limit on an override run needs a price, and is accepted with one", async () => {
    const request: RunRequest = { agent: "opencode", prompt: "synthetic", autonomy: "high", maxBudgetUsd: 2 };
    expect(() => meterFor("opencode", environment("opencode"), request)).toThrow(
      "--max-budget-usd on a opencode provider override needs a price: set CODEMUX_OPENCODE_PROVIDER_INPUT_USD_PER_MTOK and CODEMUX_OPENCODE_PROVIDER_OUTPUT_USD_PER_MTOK");
    const env = environment("opencode", { INPUT_USD_PER_MTOK: "1.5", OUTPUT_USD_PER_MTOK: "6", CACHED_INPUT_USD_PER_MTOK: "0.15" });
    expect(readProviderPrice("opencode", env)).toEqual({ input: 1.5, output: 6, cachedInput: 0.15 });
    expect(() => getAdapter("opencode", env).validateRunRequest(request)).toThrow("opencode has no spend limit flag; --max-budget-usd is unsupported");
    expect(() => getAdapter("opencode", env).forMeteredCommand().validateRunRequest(request)).not.toThrow();
    const meter = meterFor("opencode", env, request);
    expect(meter).not.toBeNull();
    await meter!.close();
    // Without an override the refusal stands, on a metered command too; so does a harness without override support.
    expect(() => getAdapter("opencode", { PATH: "" }).forMeteredCommand().validateRunRequest(request)).toThrow("opencode has no spend limit flag");
    // Cursor has no override support either; off run and check its limit is refused (on them: tests/cursor-spend.test.ts).
    expect(() => getAdapter("cursor", { PATH: "" }).validateRunRequest({ ...request, agent: "cursor" })).toThrow("cursor has no spend limit flag");
    expect(() => readProviderPrice("opencode", environment("opencode", { INPUT_USD_PER_MTOK: "1" }))).toThrow("must be set together");
    expect(() => readProviderPrice("opencode", environment("opencode", { INPUT_USD_PER_MTOK: "-1", OUTPUT_USD_PER_MTOK: "1" }))).toThrow("non-negative decimal");
  });

  test("a launch decides reachability from its own sandbox policy; a listed model needs no operator price", async () => {
    const launch = { sandbox: true, requestedAutonomy: "read-only" as const };
    const first = openLaunchMeter(getAdapter("qwen", environment("qwen")), { agent: "qwen", prompt: "synthetic" }, launch);
    expect(first).not.toBeNull();
    await first!.close();
    expect(openLaunchMeter(getAdapter("qwen", environment("qwen")), { agent: "qwen", prompt: "synthetic", sandboxNoNet: true }, launch)).toBeNull();
    expect(openLaunchMeter(getAdapter("qwen", environment("qwen")), { agent: "qwen", prompt: "synthetic" },
      { ...launch, sandboxPolicyOverrides: { providerNet: true } })).toBeNull();
    // A direct launch has no sandbox to cut loopback off.
    const direct = openLaunchMeter(getAdapter("qwen", environment("qwen")), { agent: "qwen", prompt: "synthetic", sandboxNoNet: true }, { ...launch, sandbox: false });
    expect(direct).not.toBeNull();
    await direct!.close();
    // A model in codemux's price table prices the spend limit without operator prices.
    const listed = environment("opencode");
    listed.CODEMUX_OPENCODE_PROVIDER_MODEL = "gpt-4o";
    const priced = meterFor("opencode", listed, { maxBudgetUsd: 1 });
    expect(priced).not.toBeNull();
    await priced!.close();
    // A malformed override is left for the adapter to refuse.
    expect(meterFor("opencode", environment("opencode", {}, "not a url"))).toBeNull();
  });

  // Review round 3, finding 5.
  test("a route belongs to one run: overlapping runs never share a meter", async () => {
    const one = environment("opencode"), two = environment("opencode");
    const first = meterFor("opencode", one)!, second = meterFor("opencode", two)!;
    const firstUrl = readProviderOverride("opencode", one)!.baseUrl!, secondUrl = readProviderOverride("opencode", two)!.baseUrl!;
    // Two environment objects with the same override: two meters, each run routed to its own.
    expect(firstUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/cmx-/);
    expect(secondUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/cmx-/);
    expect(secondUrl).not.toBe(firstUrl);
    // A copy of a metered environment is another object: it has no route.
    expect(readProviderOverride("opencode", { ...one })!.baseUrl).toBe("https://provider.invalid/v1");
    // Closing the first run leaves the second routed to its own meter.
    await first.close();
    expect(readProviderOverride("opencode", one)!.baseUrl).toBe("https://provider.invalid/v1");
    expect(readProviderOverride("opencode", two)!.baseUrl).toBe(secondUrl);
    await second.close();
    // One environment object, two overlapping runs: the second is refused, with or without a cap, never routed to the first.
    const shared = environment("opencode");
    const holder = meterFor("opencode", shared)!;
    const held = readProviderOverride("opencode", shared)!.baseUrl;
    expect(() => meterFor("opencode", shared)).toThrow("opencode already has a provider-override run with a provider meter in this process over the same environment");
    expect(readProviderOverride("opencode", shared)!.baseUrl).toBe(held);
    await holder.close();
    // Once the first has closed, a run over the same object gets its own meter.
    const next = meterFor("opencode", shared);
    expect(next).not.toBeNull();
    expect(readProviderOverride("opencode", shared)!.baseUrl).not.toBe(held);
  });

  // Review round 3, finding 6.
  test("the spend limit's price check follows launch precedence: --model before the override's model", async () => {
    const unlistedDefault = environment("opencode");
    const accepted = meterFor("opencode", unlistedDefault, { model: "gpt-4o", maxBudgetUsd: 1 });
    expect(accepted).not.toBeNull();
    await accepted!.close();
    const listedDefault = environment("opencode");
    listedDefault.CODEMUX_OPENCODE_PROVIDER_MODEL = "gpt-4o";
    expect(() => meterFor("opencode", listedDefault, { model: "unlisted-model", maxBudgetUsd: 1 })).toThrow("needs a price");
  });

  // Review round 3: the spend limit holds only over requests the meter saw.
  test("a budget run that answered with no model request through the meter fails budget-unpriced", () => {
    const request: RunRequest = { agent: "opencode", prompt: "synthetic", resultJson: true };
    const policy = { budget: { limitUsd: 1, price: () => null } };
    const empty = { records: [], servedModel: null, spentUsd: 0, stop: null, contextRefusals: 0 };
    const unseen = withMeterReading(ok(envelope({ served_model: null, failure_code: null })), request, empty, policy);
    expect(unseen.success).toBe(false);
    expect(JSON.parse(unseen.stdout).codemux.failure_code).toBe("budget-unpriced");
    expect(unseen.stderr).toContain("no model request passed through the provider meter");
    const record = { path: "/v1/chat/completions", wire: "openai-chat" as const, status: 200, requestedModel: "m", servedModel: "m",
      usage: null, costUsd: 0.1, refused: null, loweredOutputCap: false, complete: true };
    expect(withMeterReading(ok(envelope({ served_model: null, failure_code: null })), request, { ...empty, records: [record], spentUsd: 0.1 }, policy).success).toBe(true);
    // A run that failed by itself keeps its own failure.
    const failed = withMeterReading({ ...ok(envelope({ served_model: null, failure_code: "harness-error" })), success: false, exitCode: 2 }, request, empty, policy);
    expect(JSON.parse(failed.stdout).codemux.failure_code).toBe("harness-error");
    expect(failed.exitCode).toBe(2);
  });

  // Aider has a result envelope since 2026-12-10, so the docs name eight harnesses.
  test("Aider's reading reaches the result, and the docs name it with the others", () => {
    expect(getAdapter("aider", { PATH: "" }).capabilities().supportsResultJson).toBe(true);
    const summary = { records: [], servedModel: "metered", spentUsd: 0, stop: null, contextRefusals: 0 };
    const plain = withMeterReading(ok("plain answer\n"), { agent: "aider", prompt: "synthetic" }, summary, {});
    expect(plain.stdout).toBe("plain answer\n");
    // The launch's ledger row takes `model_effective` from this field.
    expect(plain.servedModel).toBe("metered");
    const eight = "Aider, Cline, Codex, Droid, Kimi, OpenCode, OpenHands, and Qwen";
    for (const path of ["docs/results-and-usage.md", "docs/provider-overrides.md"]) {
      const text = readFileSync(join(import.meta.dir, "..", path), "utf8").replace(/\s+/g, " ");
      expect(text, path).toContain(eight);
    }
  });

  test("a print-only launch opens the route without a listener", async () => {
    const env = environment("opencode");
    const meter = meterFor("opencode", env, {}, false, true);
    expect(readProviderOverride("opencode", env)!.baseUrl).toBe("http://127.0.0.1:0/v1");
    const result = ok("printed");
    expect(await meter!.finish(result, { agent: "opencode", prompt: "synthetic" })).toBe(result);
  });

  test("end to end: the harness's request reaches the endpoint through the meter and the result names the served model", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () =>
      Response.json({ model: "served-model", choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }) });
    servers.push(server);
    const env = environment("opencode", {}, `http://127.0.0.1:${server.port}/v1`);
    const request: RunRequest = { agent: "opencode", prompt: "synthetic", resultJson: true };
    const meter = meterFor("opencode", env, request)!;
    const delivered = readProviderOverride("opencode", env)!.baseUrl!;
    await (await fetch(`${delivered}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "selected-model", messages: [] }) })).text();
    const finished = await meter.finish(ok(envelope({ agent: "opencode", served_model: null, failure_code: null })), request);
    expect(finished.servedModel).toBe("served-model");
    expect(JSON.parse(finished.stdout).codemux).toEqual({ agent: "opencode", served_model: "served-model", failure_code: null });
    expect(finished.success).toBe(true);
  });

  test("the reading never replaces a model the harness reported, and a stop fails the run with its code", () => {
    const request: RunRequest = { agent: "opencode", prompt: "synthetic", resultJson: true };
    const summary = { records: [], servedModel: "metered", spentUsd: 0.4, stop: null, contextRefusals: 0 };
    const kept = withMeterReading({ ...ok(envelope({ served_model: "native", failure_code: null })), servedModel: "native" }, request, summary, {});
    expect(kept.servedModel).toBe("native");
    expect(JSON.parse(kept.stdout).codemux.served_model).toBe("native");
    const policy = { budget: { limitUsd: 0.3, price: () => null } };
    const stopped = withMeterReading(ok(envelope({ served_model: null, failure_code: null })), request, { ...summary, stop: "budget-limit" as const }, policy);
    expect(stopped.success).toBe(false);
    expect(stopped.exitCode).toBe(1);
    expect(stopped.stderr).toContain("codemux: the run reached its spend limit of 0.3 USD");
    expect(JSON.parse(stopped.stdout).codemux).toEqual({ served_model: "metered", failure_code: "budget-limit",
      budget: { limit_usd: 0.3, spent_usd: 0.4, cost_source: "provider-meter", requests: 0 } });
    // A context refusal the harness recovered from is not a failure; one it did not recover from is.
    const refusals = { ...summary, contextRefusals: 2 };
    expect(withMeterReading(ok("plain answer"), { ...request, resultJson: false }, refusals, { maxContextTokens: 9 }).success).toBe(true);
    const failed = withMeterReading({ ...ok(envelope({ served_model: null, failure_code: "harness-error" })), success: false, exitCode: 1 }, request, refusals, { maxContextTokens: 9 });
    expect(JSON.parse(failed.stdout).codemux.failure_code).toBe("context-cap");
    expect(failed.stderr).toContain("2 model request(s) were refused above the context cap of 9 tokens");
    expect(withMeterReading(ok("not json"), request, summary, {}).stdout).toBe("not json");
    // Stdout that is not codemux's serialization is left as it is.
    const spaced = withMeterReading(ok('{ "codemux": { "served_model": null } }\n'), request, summary, {});
    expect(spaced.stdout).toBe('{ "codemux": { "served_model": null } }\n');
    expect(spaced.servedModel).toBe("metered");
  });
});
