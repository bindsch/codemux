import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AgyAdapter } from "../src/adapters/agy.js";
import { agyNoneFallback, agyRequestModel, agyThinkingOffModels } from "../src/adapters/agy-effort-none.js";
import { resolveEffortForAdapter } from "../src/cli-runtime/options.js";
import { openRunMeter } from "../src/provider-meter/launch.js";
import { applyGeminiThinkingOff, geminiPathModel } from "../src/provider-meter/policy.js";
import type { RunRequest } from "../src/types.js";

// `--effort none` on agy. agy has no off switch, so on a provider-override
// run or check codemux's provider meter sends a thinking budget of 0 for a
// model that takes one; everywhere else `none` sends no effort setting and warns.
describe("agy --effort none", () => {
  const OVERRIDE = { CODEMUX_AGY_PROVIDER_BASE_URL: "http://127.0.0.1:9", CODEMUX_AGY_PROVIDER_API_KEY: "synthetic-key" };
  const home = () => {
    const scratch = join(import.meta.dir, "../scratch");
    mkdirSync(scratch, { recursive: true });
    return mkdtempSync(join(scratch, "agy-none-"));
  };

  test("the request model of a model URL is the name agy puts in the request path", () => {
    expect(agyRequestModel("gemini-2.5-flash-lite")).toBe("gemini-2.5-flash-lite");
    expect(agyRequestModel("gemini-api://gemini-2.5-flash-lite")).toBe("gemini-2.5-flash-lite");
    expect(agyRequestModel("gemini-api://host:1/models/gemini-2.5-flash-lite")).toBe("gemini-2.5-flash-lite");
    // The short form is requested with its prefix, so it names no listed model.
    expect(agyRequestModel("gemini-api:gemini-2.5-flash-lite")).toBe("gemini-api:gemini-2.5-flash-lite");
    expect(agyRequestModel("gemini-api://")).toBeNull();
    expect(agyRequestModel(undefined)).toBeNull();
    expect(agyRequestModel("")).toBeNull();
  });

  test("thinking can be turned off only on a provider-override run or check, on a model that takes a budget", () => {
    expect(agyNoneFallback("gemini-2.5-flash-lite", true, "run")).toBeNull();
    expect(agyNoneFallback("gemini-api://host:1/models/gemini-2.5-flash-lite", true, "check")).toBeNull();
    expect(agyNoneFallback("gemini-api:gemini-2.5-flash-lite", true, "check")).toContain("could not be turned off");
    // agy's own login has no meter in front of it.
    expect(agyNoneFallback("gemini-2.5-flash-lite", false, "run")).toContain("on its own login");
    // No meter runs for a session or the TUI, or when the caller names no launch.
    for (const launch of ["session", "tui", undefined] as const) {
      expect(agyNoneFallback("gemini-2.5-flash-lite", true, launch)).toContain("run and check only");
    }
    // A level family's lowest level still thinks; the default model is unknown.
    expect(agyNoneFallback("gemini-4-hydrogen", true, "run")).toContain("could not be turned off on model 'gemini-4-hydrogen'");
    expect(agyNoneFallback(undefined, true, "run")).toContain("model 'default'");
    expect(agyThinkingOffModels("none", "gemini-api://gemini-2.5-flash-lite", true)).toEqual(["gemini-2.5-flash-lite"]);
    expect(agyThinkingOffModels("low", "gemini-2.5-flash-lite", true)).toBeNull();
    expect(agyThinkingOffModels("none", "gemini-2.5-flash-lite", false)).toBeNull();
    expect(agyThinkingOffModels("none", "gemini-4-hydrogen", true)).toBeNull();
  });

  test("the meter replaces the request's thinking setting with a budget of 0, for a listed model only", () => {
    expect(geminiPathModel("/v1beta/models/gemini-2.5-flash-lite:streamGenerateContent")).toBe("gemini-2.5-flash-lite");
    expect(geminiPathModel("/v1beta/models/host:1/models/gemini-2.5-flash-lite:generateContent")).toBe("gemini-2.5-flash-lite");
    // The method suffix is the last colon's: the short model form keeps its prefix and matches nothing listed.
    expect(geminiPathModel("/v1beta/models/gemini-api:gemini-2.5-flash-lite:streamGenerateContent")).toBe("gemini-api:gemini-2.5-flash-lite");
    expect(geminiPathModel("/v1/chat/completions")).toBeNull();
    const path = "/v1beta/models/gemini-2.5-flash-lite:streamGenerateContent";
    // The two shapes agy sent live on 2026-12-13: a dynamic budget and a level, each with includeThoughts.
    for (const sent of [{ includeThoughts: true, thinkingBudget: -1 }, { includeThoughts: true, thinkingLevel: "MEDIUM" }]) {
      const body = { contents: [], generationConfig: { maxOutputTokens: 65536, thinkingConfig: sent } };
      expect(applyGeminiThinkingOff("gemini", body, path, ["gemini-2.5-flash-lite"])).toBe(true);
      expect(body.generationConfig).toEqual({ maxOutputTokens: 65536, thinkingConfig: { thinkingBudget: 0 } } as never);
    }
    // A request with no generation config gets one.
    const bare: Record<string, unknown> = { contents: [] };
    expect(applyGeminiThinkingOff("gemini", bare, path, ["gemini-2.5-flash-lite"])).toBe(true);
    expect(bare.generationConfig).toEqual({ thinkingConfig: { thinkingBudget: 0 } });
    // Another model of the same run, another wire, or a path with no model is left alone.
    const other = { generationConfig: { thinkingConfig: { thinkingLevel: "LOW" } } };
    expect(applyGeminiThinkingOff("gemini", other, "/v1beta/models/gemini-4-hydrogen:streamGenerateContent", ["gemini-2.5-flash-lite"])).toBe(false);
    expect(applyGeminiThinkingOff("openai-chat", other, path, ["gemini-2.5-flash-lite"])).toBe(false);
    expect(applyGeminiThinkingOff("gemini", other, "/v1beta/cachedContents", ["gemini-2.5-flash-lite"])).toBe(false);
    expect(other.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "LOW" });
  });

  test("the adapter declares none, sends no effort flag for it, and names the meter's models", () => {
    const dir = home();
    try {
      const overridden = new AgyAdapter({ HOME: dir, ...OVERRIDE });
      const own = new AgyAdapter({ HOME: dir });
      expect(own.capabilities().effortLevels).toContain("none");
      expect(own.mapEffort("none")).toEqual([]);
      expect(own.mapEffort("low")).toEqual(["--effort=low"]);
      const request: RunRequest = { agent: "agy", prompt: "p", model: "gemini-api://gemini-2.5-flash-lite", effort: "none" };
      expect(overridden.buildRunCommand(request).some((argument) => argument.startsWith("--effort"))).toBe(false);
      expect(overridden.meterThinkingOffModels(request)).toEqual(["gemini-2.5-flash-lite"]);
      expect(overridden.meterThinkingOffModels({ ...request, effort: "high" })).toBeNull();
      expect(own.meterThinkingOffModels(request)).toBeNull();
      expect(overridden.nativeNoneFallback(request.model, undefined, undefined, "run")).toBeNull();
      expect(overridden.nativeNoneFallback(request.model, undefined, undefined, "tui")).not.toBeNull();
      expect(own.nativeNoneFallback(request.model, undefined, undefined, "run")).not.toBeNull();
      // Without -m the override's own model decides (CODEMUX_AGY_PROVIDER_MODEL).
      const byEnv = new AgyAdapter({ HOME: dir, ...OVERRIDE, CODEMUX_AGY_PROVIDER_MODEL: "gemini-api://gemini-2.5-flash-lite" });
      expect(byEnv.nativeNoneFallback(undefined, undefined, undefined, "run")).toBeNull();
      expect(byEnv.meterThinkingOffModels({ agent: "agy", prompt: "p", effort: "none" })).toEqual(["gemini-2.5-flash-lite"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a launch with no meter refuses none on a model the meter would have served; without none it launches unmetered", () => {
    const dir = home();
    try {
      const adapter = () => new AgyAdapter({ HOME: dir, ...OVERRIDE, CODEMUX_AGY_PROVIDER_MODEL: "gemini-2.5-flash-lite" });
      const none: RunRequest = { agent: "agy", prompt: "p", effort: "none" };
      expect(() => openRunMeter(adapter(), none, { networkRestricted: true, printOnly: false }))
        .toThrow("agy carries --effort none through codemux's provider meter");
      expect(() => openRunMeter(adapter(), { ...none, experimentMcp: join(dir, "spec.json") }, { networkRestricted: false, printOnly: false }))
        .toThrow("agy carries --effort none through codemux's provider meter");
      expect(openRunMeter(adapter(), { agent: "agy", prompt: "p", effort: "low" }, { networkRestricted: true, printOnly: false })).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the CLI keeps none where the meter can turn thinking off, and elsewhere sends no effort and warns once", () => {
    const dir = home();
    try {
      const overridden = new AgyAdapter({ HOME: dir, ...OVERRIDE });
      const own = new AgyAdapter({ HOME: dir });
      const caps = own.capabilities();
      const warned: string[] = [];
      const warn = (line: string) => { warned.push(line); };
      expect(resolveEffortForAdapter("agy", caps, "none", { adapter: overridden, model: "gemini-2.5-flash-lite", launch: "run", warn })).toBe("none");
      expect(warned).toEqual([]);
      expect(resolveEffortForAdapter("agy", caps, "none", { adapter: own, model: "gemini-2.5-flash-lite", launch: "run", warn })).toBeUndefined();
      expect(resolveEffortForAdapter("agy", caps, "none", { adapter: overridden, model: "gemini-4-hydrogen", launch: "run", warn })).toBeUndefined();
      expect(resolveEffortForAdapter("agy", caps, "none", { adapter: overridden, model: "gemini-2.5-flash-lite", launch: "session", warn })).toBeUndefined();
      expect(warned).toHaveLength(3);
      for (const line of warned) expect(line).toMatch(/^Warning: agy --effort none: .*; no effort setting was sent$/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
