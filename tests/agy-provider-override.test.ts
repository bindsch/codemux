/** Antigravity's provider override: the Gemini API route on --settings and
 * two variables (src/adapters/agy-provider.ts). Fixtures only: no harness
 * and no model is started. */
import { describe, expect, test } from "bun:test";
import { AGY_PROVIDER_ENV_OMISSIONS, agyProvider, agyProviderSettings, withAgyServedModel } from "../src/adapters/agy-provider.js";
import { getAdapter } from "../src/adapters/index.js";
import { PARITY } from "../src/parity/index.js";
import { runProviderOverrideIssue } from "../src/provider-meter/launch.js";
import { METER_BUDGET_AGENTS, METER_CAPS, METER_COST_AGENTS } from "../src/provider-meter/route.js";
import { buildAgySessionCommand } from "../src/session/agy-session.js";
import type { RunRequest } from "../src/types.js";

const KEY = "synthetic-key";
const override = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  PATH: "", HOME: "/nonexistent-home",
  CODEMUX_AGY_PROVIDER_BASE_URL: "http://127.0.0.1:8011", CODEMUX_AGY_PROVIDER_API_KEY: KEY, ...extra,
});
const request: RunRequest = { agent: "agy", prompt: "synthetic", autonomy: "high" };
const SETTINGS = '--settings={"modelProvider":"gemini"}';

describe("agy provider override", () => {
  test("a run carries the route on --settings and the endpoint and key in the environment, never in argv", () => {
    const adapter = getAdapter("agy", override({ CODEMUX_AGY_PROVIDER_MODEL: "gemini-4-hydrogen-low" }));
    expect(adapter.capabilities().supportsProviderOverride).toBe(true);
    expect(() => adapter.validateRunRequest(request)).not.toThrow();
    const argv = adapter.buildRunCommand(request);
    expect(argv).toContain(SETTINGS);
    // The override's model is the default; --model wins.
    expect(argv).toContain("--model=gemini-4-hydrogen-low");
    expect(adapter.buildRunCommand({ ...request, model: "gemini-4-neon-high" })).toContain("--model=gemini-4-neon-high");
    expect(argv.join(" ")).not.toContain(KEY);
    expect(argv.join(" ")).not.toContain("127.0.0.1");
    expect(adapter.getRunEnv(request)).toEqual({ GEMINI_API_KEY: KEY, GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:8011" });
  });

  test("without an override nothing changes", () => {
    const adapter = getAdapter("agy", { PATH: "", HOME: "/nonexistent-home" });
    expect(adapter.buildRunCommand(request).join(" ")).not.toContain("--settings");
    expect(adapter.getRunEnv(request)).toEqual({});
    expect(adapter.getEnvOmissions()).toEqual([]);
    expect(adapter.buildTuiCommand("m").join(" ")).not.toContain("--settings");
  });

  test("variables that select another route are removed from an override launch", () => {
    const adapter = getAdapter("agy", override({ GOOGLE_API_KEY: "other", AGY_LLM_GATEWAY_URL: "https://gateway.invalid", GOOGLE_GENAI_USE_VERTEXAI: "1" }));
    expect(adapter.getEnvOmissions()).toEqual(AGY_PROVIDER_ENV_OMISSIONS);
    const env = adapter.buildExecutionEnv(adapter.getRunEnv(request), ["GOOGLE_API_KEY", "AGY_LLM_GATEWAY_URL", "GOOGLE_GENAI_USE_VERTEXAI"]);
    expect(env.GEMINI_API_KEY).toBe(KEY);
    for (const name of ["GOOGLE_API_KEY", "AGY_LLM_GATEWAY_URL", "GOOGLE_GENAI_USE_VERTEXAI"]) expect(env[name], name).toBeUndefined();
  });

  test("a half-configured override is refused by name", () => {
    expect(() => getAdapter("agy", { PATH: "", CODEMUX_AGY_PROVIDER_BASE_URL: "http://127.0.0.1:8011" }).validateRunRequest(request))
      .toThrow("provider override is missing CODEMUX_AGY_PROVIDER_API_KEY");
    expect(() => getAdapter("agy", { PATH: "", CODEMUX_AGY_PROVIDER_API_KEY: KEY }).buildRunCommand(request))
      .toThrow("provider override is missing CODEMUX_AGY_PROVIDER_BASE_URL");
  });

  test("the TUI gets the same setting and variables", () => {
    const adapter = getAdapter("agy", override());
    expect(() => adapter.validateTuiRequest("gemini-4-hydrogen-low", undefined)).not.toThrow();
    const argv = adapter.buildTuiCommand("gemini-4-hydrogen-low", "low");
    expect(argv).toContain(SETTINGS);
    expect(argv.join(" ")).not.toContain(KEY);
    expect(adapter.getTuiEnv()).toEqual({ GEMINI_API_KEY: KEY, GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:8011" });
  });

  test("a session merges the setting into its own --settings value", () => {
    const plain = buildAgySessionCommand({ autonomy: "high", provider: true, model: "gemini-4-hydrogen-low" });
    expect(plain).toContain(SETTINGS);
    expect(buildAgySessionCommand({ autonomy: "high" }).join(" ")).not.toContain("--settings");
    expect(agyProviderSettings('{"permissions":{"deny":["command(*)"]}}')).toBe('{"permissions":{"deny":["command(*)"]},"modelProvider":"gemini"}');
    // The operator's own modelProvider in the merged text does not survive.
    expect(agyProviderSettings('{"modelProvider":"other"}')).toBe('{"modelProvider":"gemini"}');
    expect(() => agyProviderSettings("[]")).toThrow("not a JSON object");
  });

  test("both token caps are the meter's on run and check and refused in a session and the TUI", () => {
    expect(METER_CAPS.agy).toEqual(["maxOutputTokens", "maxContextTokens"]);
    for (const [name, text] of [["MAX_OUTPUT_TOKENS", "CODEMUX_AGY_PROVIDER_MAX_OUTPUT_TOKENS cannot be honored"],
      ["MAX_CONTEXT_TOKENS", "CODEMUX_AGY_PROVIDER_MAX_CONTEXT_TOKENS cannot be honored"]] as const) {
      const env = override({ [`CODEMUX_AGY_PROVIDER_${name}`]: "4096" });
      expect(() => agyProvider(env, false)).toThrow(text);
      expect(() => getAdapter("agy", env).validateTuiRequest(undefined, undefined)).toThrow(text);
      expect(() => getAdapter("agy", env).buildTuiCommand()).toThrow(text);
      expect(getAdapter("agy", env).providerOverrideIssue()).toContain(text);
      expect(runProviderOverrideIssue(getAdapter("agy", env))).toBeNull();
      expect(() => getAdapter("agy", env).forMeteredCommand().validateRunRequest(request)).not.toThrow();
    }
  });

  test("the meter carries cost and the spend limit, and the cells say so", () => {
    expect(METER_BUDGET_AGENTS.has("agy")).toBe(true);
    expect(METER_COST_AGENTS.has("agy")).toBe(true);
    for (const feature of ["run.provider-override", "run.provider-override.max-output-tokens", "run.provider-override.max-context-tokens",
      "run.cost", "run.max-budget-usd", "check.provider-override.served-model"] as const) {
      expect(PARITY.agy[feature].state, feature).toBe("supported");
    }
    expect(PARITY.agy["session.provider-override"].state).toBe("supported");
    expect(PARITY.agy["tui.provider-override"].state).toBe("supported");
  });

  test("a run without a conversation record keeps its result on an override run", () => {
    // No conversation record under this home: the result passes through unchanged.
    const result = { stdout: "{}\n", stderr: "", exitCode: 0, success: true } as never;
    expect(withAgyServedModel(result, "", request, ["/nonexistent-home"], true)).toBe(result);
  });
});
