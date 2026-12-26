import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GeminiAdapter } from "../src/adapters/gemini.js";
import { GEMINI_NONE_MODELS, assertGeminiNoneModel, geminiSettingsWithEffort, geminiThinkingConfig } from "../src/gemini-settings.js";
import { getDefaultConfig } from "../src/config.js";
import { RUN_DECLARATIONS } from "../src/parity/declarations-run.js";
import { TUI_DECLARATIONS } from "../src/parity/declarations-tui.js";
import { resolveSessionRequest } from "../src/session/cli-request.js";
import { withHarnessInstalled } from "./helpers/harness-installed.js";
import type { RunRequest } from "../src/types.js";

// `--effort` on gemini 0.60.0 rides modelConfigs.customOverrides in the
// run's private settings file. Live on 2026-12-11 against a stand-in
// provider that recorded the requests: no flag sent thinkingLevel HIGH,
// `--effort low` sent LOW, `--effort medium` on gemini-2.5-pro sent
// thinkingBudget 8192, and on a non-Gemini model name sent MEDIUM.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });

function fixture(settings?: unknown) {
  mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
  const base = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/gemini-effort-")));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home"), cwd = join(base, "work");
  mkdirSync(join(home, ".gemini"), { recursive: true }); mkdirSync(cwd);
  if (settings !== undefined) writeFileSync(join(home, ".gemini", "settings.json"), JSON.stringify(settings));
  const adapter = new GeminiAdapter({ HOME: home, PATH: "/usr/bin:/bin" });
  const request: RunRequest = { agent: "gemini", prompt: "p", sandboxed: true, cwd, autonomy: "read-only" };
  return { home, cwd, adapter, request };
}

const override = (model: string, thinkingConfig: unknown) =>
  ({ match: { model }, modelConfig: { generateContentConfig: { thinkingConfig } } });

describe("gemini --effort", () => {
  test("run effort, native none and TUI effort are declared supported", () => {
    expect(RUN_DECLARATIONS.gemini["run.effort"].state).toBe("supported");
    expect(RUN_DECLARATIONS.gemini["run.effort.none-native"].state).toBe("supported");
    expect(TUI_DECLARATIONS.gemini["tui.effort"].state).toBe("supported");
    const adapter = new GeminiAdapter({});
    expect(adapter.capabilities().effortLevels).toEqual(["none", "low", "medium", "high"]);
    expect(adapter.supportsTuiEffort()).toBe(true);
  });

  test("a level for the Gemini 3 aliases, a budget for the Gemini 2.5 aliases", () => {
    expect(geminiThinkingConfig("low", false)).toEqual({ thinkingLevel: "LOW" });
    expect(geminiThinkingConfig("high", true)).toEqual({ thinkingBudget: 24576 });
    expect(geminiSettingsWithEffort({}, "medium")).toEqual({ modelConfigs: { customOverrides: [
      override("chat-base-3", { thinkingLevel: "MEDIUM" }), override("chat-base-2.5", { thinkingBudget: 8192 }),
    ] } });
  });

  test("the operator's overrides stay first, and only a non-Gemini model name gets an override of its own", () => {
    const mine = { match: { overrideScope: "core" }, modelConfig: { generateContentConfig: { temperature: 0 } } };
    const settings = geminiSettingsWithEffort({ ui: { theme: "x" }, modelConfigs: { customAliases: { a: {} }, customOverrides: [mine] } }, "low", "vendor-model");
    expect(settings.ui).toEqual({ theme: "x" });
    const configs = settings.modelConfigs as { customAliases: unknown; customOverrides: unknown[] };
    expect(configs.customAliases).toEqual({ a: {} });
    expect(configs.customOverrides).toEqual([mine, override("chat-base-3", { thinkingLevel: "LOW" }),
      override("chat-base-2.5", { thinkingBudget: 1024 }), override("vendor-model", { thinkingLevel: "LOW" })]);
    for (const model of ["gemini-2.5-pro", "gemini-3-pro-preview", "auto", "chat-base-3"]) {
      expect((geminiSettingsWithEffort({}, "low", model).modelConfigs as { customOverrides: unknown[] }).customOverrides).toHaveLength(2);
    }
  });

  test("a plain run writes the overrides into a private settings file that keeps the operator's settings", () => {
    const { home, adapter, request } = fixture({ ui: { theme: "x" } });
    const run: RunRequest = { ...request, effort: "low" };
    adapter.validateRunRequest(run);
    const context = adapter.prepareRun(run);
    cleanup.push(() => adapter.cleanupRunSync(context));
    const privateHome = context.geminiHermeticHome!.home;
    const settings = JSON.parse(readFileSync(join(privateHome, ".gemini", "settings.json"), "utf8"));
    expect(settings.ui).toEqual({ theme: "x" });
    expect(settings.modelConfigs.customOverrides[0]).toEqual(override("chat-base-3", { thinkingLevel: "LOW" }));
    expect(adapter.buildRunCommand(run, context).slice(0, 3)).toEqual(["env", `GEMINI_CLI_HOME=${privateHome}`, "gemini"]);
    expect(JSON.parse(readFileSync(join(home, ".gemini", "settings.json"), "utf8"))).toEqual({ ui: { theme: "x" } });
    // Without the option the run starts gemini on the operator's own home.
    const plain = adapter.prepareRun(request);
    cleanup.push(() => adapter.cleanupRunSync(plain));
    expect(plain.geminiHermeticHome).toBeUndefined();
  });

  test("a session accepts an effort value: a plain turn rides the run's private home (tests/session-effort.test.ts)", () => {
    const { cwd } = fixture();
    expect(withHarnessInstalled(() => resolveSessionRequest({ agent: "gemini", sandbox: true, auto: "high", cwd, effort: "low" }, getDefaultConfig())).effort).toBe("low");
  });

  // Live on 2026-12-11 against the stand-in provider: `-m gemini-2.5-flash-lite
  // --effort none` sent thinkingBudget 0 to gemini-2.5-flash-lite (run, exit 0);
  // a request for gemini-2.5-flash went to gemini-3.5-flash with thinkingLevel
  // HIGH, which is why that model is not on the list.
  test("none is thinkingBudget 0, for the one model that can turn thinking off", () => {
    expect(GEMINI_NONE_MODELS).toEqual(["gemini-2.5-flash-lite"]);
    expect(geminiSettingsWithEffort({}, "none", "gemini-2.5-flash-lite")).toEqual({ modelConfigs: { customOverrides: [
      override("chat-base-2.5", { thinkingBudget: 0 }),
    ] } });
    const { adapter, request } = fixture();
    expect(() => adapter.validateRunRequest({ ...request, effort: "none", model: "gemini-2.5-flash-lite" })).not.toThrow();
    expect(adapter.nativeNoneFallback("gemini-2.5-flash-lite")).toBeNull();
    for (const model of [undefined, "gemini-2.5-flash", "gemini-2.5-pro", "gemini-3-pro-preview", "auto", "vendor-model"]) {
      expect(() => adapter.validateRunRequest({ ...request, effort: "none", model }))
        .toThrow("gemini --effort none requires a model that can turn thinking off (gemini-2.5-flash-lite)");
      expect(() => adapter.validateTuiRequest(model, request.cwd, "read-only", "none")).toThrow("always thinks");
      expect(() => assertGeminiNoneModel("low", model)).not.toThrow();
      // The CLI asks first and sends no effort setting there (tests/effort-none-native-cli.test.ts).
      expect(adapter.nativeNoneFallback(model)).toBe(`thinking could not be turned off on model '${model ?? "default"}'`);
    }
  });

  // Live on 2026-12-11: `check --tui -a gemini -s --auto high --effort low`
  // answered the probe and its request carried thinkingLevel LOW; without
  // the flag, HIGH.
  test("a TUI launch carries the level in a private home that lives until finalize", () => {
    const { home, adapter } = fixture({ ui: { theme: "x" } });
    const plain = adapter.prepareTuiEnvironment(undefined, "read-only", undefined, true);
    expect(plain.env.GEMINI_CLI_HOME).toBeUndefined();
    const prepared = adapter.prepareTuiEnvironment(undefined, "read-only", "low", true);
    cleanup.push(prepared.finalize);
    const privateHome = prepared.env.GEMINI_CLI_HOME!;
    expect(privateHome.startsWith(join(home, ".gemini"))).toBe(true);
    const settings = JSON.parse(readFileSync(join(privateHome, ".gemini", "settings.json"), "utf8"));
    expect(settings.ui).toEqual({ theme: "x" });
    expect(settings.modelConfigs.customOverrides[0]).toEqual(override("chat-base-3", { thinkingLevel: "LOW" }));
    prepared.finalize();
    expect(existsSync(privateHome)).toBe(false);
    expect(JSON.parse(readFileSync(join(home, ".gemini", "settings.json"), "utf8"))).toEqual({ ui: { theme: "x" } });
    const preview = adapter.prepareTuiEnvironment(undefined, "read-only", "low", true, [], true);
    expect(existsSync(preview.env.GEMINI_CLI_HOME!)).toBe(false);
  });
});
