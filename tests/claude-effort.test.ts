import { afterAll, describe, expect, test } from "bun:test";
import { ClaudeAdapter } from "../src/adapters/claude.js";
import { ZaiAdapter } from "../src/adapters/zai.js";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_NONE_MODELS, claudeEffortFlags, claudeModelOverridesFile, claudeSettingsFiles, validateClaudeEffort } from "../src/claude-effort.js";
import { RUN_DECLARATIONS } from "../src/parity/declarations-run.js";
import { claudeProviderPickerSettings } from "../src/claude-family.js";
import { buildClaudeSessionCommand } from "../src/session/claude-session.js";

const MESSAGE = "requires a verified thinking-disable model";
const MODEL = "claude-sonnet-5";
// A directory without Claude settings; the adapters below get a HOME without any either.
mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const CLEAN = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/claude-effort-")));
afterAll(() => rmSync(CLEAN, { recursive: true, force: true }));

describe("Claude native thinking disable", () => {
  test("maps native none independently of the token budget and preserves other effort flags", () => {
    expect(claudeEffortFlags("none")).toEqual(["--thinking", "disabled"]);
    for (const level of ["low", "medium", "high", "xhigh", "max"] as const) {
      expect(claudeEffortFlags(level)).toEqual(["--effort", level]);
    }
    for (const model of CLAUDE_NONE_MODELS) {
      expect(() => validateClaudeEffort({ agent: "claude", model, effort: "none" })).not.toThrow();
    }
    expect(() => validateClaudeEffort({ agent: "claude" })).not.toThrow();
    expect(() => validateClaudeEffort({ agent: "claude", effort: "high" })).not.toThrow();
  });

  test("refuses unresolved aliases, always-on models, and unverified native spellings", () => {
    for (const model of [undefined, "opus", "sonnet", "haiku", "fable", "mythos", "default", "auto",
      "opus[1m]", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5",
      "claude-fable-5", "claude-mythos-5", "claude-sonnet-5-20261001", "Claude-sonnet-5", "unknown"]) {
      expect(() => validateClaudeEffort({ agent: "claude", effort: "none", model })).toThrow(MESSAGE);
    }
  });

  test("requires the exact owned picker for a provider model and prevents native picker bypasses", () => {
    const model = "vendor/model";
    const providerSettings = claudeProviderPickerSettings(model);
    expect(() => validateClaudeEffort({ agent: "zai", effort: "none", model, providerSettings })).not.toThrow();
    for (const invalid of [undefined, "{}", claudeProviderPickerSettings("another-model")]) {
      expect(() => validateClaudeEffort({ agent: "zai", effort: "none", model, providerSettings: invalid })).toThrow(MESSAGE);
    }
    for (const unsafe of ["claude-fable-5", "Claude-opus-5-5", "opus", "fable"]) {
      expect(() => validateClaudeEffort({ agent: "claude", effort: "none", model: unsafe,
        providerSettings: claudeProviderPickerSettings(unsafe) })).toThrow(MESSAGE);
    }
  });

  test("refuses explicit transport/body overrides and allows budget passthrough", () => {
    for (const name of ["CLAUDE_CODE_EXTRA_BODY", "CLAUDE_CODE_MODEL_CATALOG", "CLAUDE_CODE_DISABLE_THINKING",
      "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
      "CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD", "CLAUDE_CODE_USE_MANTLE"]) {
      expect(() => validateClaudeEffort({ agent: "claude", effort: "none", model: MODEL,
        passthroughEnv: [name] })).toThrow(`--pass-env ${name}`);
    }
    expect(() => validateClaudeEffort({ agent: "claude", effort: "none", model: MODEL,
      passthroughEnv: ["MAX_THINKING_TOKENS"] })).not.toThrow();
  });

  for (const agent of ["claude", "zai"] as const) {
    const adapter = agent === "claude" ? new ClaudeAdapter({ MAX_THINKING_TOKENS: "12000", HOME: CLEAN })
      : new ZaiAdapter({ ZAI_API_KEY: "synthetic-key", MAX_THINKING_TOKENS: "12000", HOME: CLEAN });
    // Live on 2026-12-11 (Linux, Claude Code 2.1.317, provider override on a
    // stand-in that recorded the requests): `--effort none` sent thinking
    // type disabled (claude with claude-sonnet-5, zai with glm-5.3); without it, and with `--effort high`, adaptive.
    test(`${agent} declares native none and its builders carry the native mode`, () => {
      expect(adapter.capabilities().effortLevels).toContain("none");
      expect(RUN_DECLARATIONS[agent]["run.effort.none-native"].state).toBe("supported");
      // The adapter refuses an unverified direct request; the CLI never sends
      // one (nativeNoneFallback, tests/effort-none-native-cli.test.ts).
      expect(adapter.nativeNoneFallback(MODEL, undefined, CLEAN)).toBeNull();
      expect(adapter.nativeNoneFallback("claude-opus-5-5", undefined, CLEAN)).toBe("thinking could not be turned off on model 'claude-opus-5-5'");
      expect(() => adapter.validateRunRequest({ agent, prompt: "x", model: MODEL, effort: "none", cwd: CLEAN })).not.toThrow();
      expect(() => adapter.validateTuiRequest(MODEL, CLEAN, undefined, "none")).not.toThrow();
      const commands = [{}, { hermetic: true }, { resultJson: true }].map((extra) =>
        adapter.buildRunCommand({ agent, prompt: "x", model: MODEL, effort: "none", ...extra }));
      commands.push(adapter.buildTuiCommand(MODEL, undefined, "none"));
      commands.push(buildClaudeSessionCommand({ agent, autonomy: "low", model: MODEL,
        effort: "none", pathEnv: "" }).argv);
      for (const argv of commands) {
        expect(argv.filter((value) => value === "--thinking")).toHaveLength(1);
        expect(argv[argv.indexOf("--thinking") + 1]).toBe("disabled");
        expect(argv).not.toContain("--effort");
        expect(argv).not.toContain("--max-thinking-tokens");
      }
    });

    test(`${agent} refuses invalid none before direct builds or request validation`, () => {
      // The default is an alias on both (zai's `opus` maps to a GLM model the endpoint picks).
      expect(() => adapter.validateRunRequest({ agent, prompt: "x", effort: "none", cwd: CLEAN })).toThrow(MESSAGE);
      expect(() => adapter.validateTuiRequest(undefined, CLEAN, undefined, "none")).toThrow(MESSAGE);
      expect(() => adapter.buildRunCommand({ agent, prompt: "x", effort: "none" })).toThrow(MESSAGE);
      expect(() => adapter.buildTuiCommand(undefined, undefined, "none")).toThrow(MESSAGE);
      // A GLM id rides codemux's own picker settings, so zai takes none on it.
      if (agent === "zai") {
        expect(() => adapter.validateRunRequest({ agent, prompt: "x", model: "glm-5.3", effort: "none", cwd: CLEAN })).not.toThrow();
        expect(adapter.buildRunCommand({ agent, prompt: "x", model: "glm-5.3", effort: "none" }).join(" ")).toContain("--thinking disabled");
      }
      expect(() => adapter.validateRunRequest({ agent, prompt: "x", model: "claude-opus-5-5", effort: "none", cwd: CLEAN })).toThrow(MESSAGE);
      expect(() => adapter.validateRunRequest({ agent, prompt: "x", model: MODEL, effort: "none", cwd: CLEAN,
        passthroughEnv: ["CLAUDE_CODE_EXTRA_BODY"] })).toThrow("--pass-env CLAUDE_CODE_EXTRA_BODY");
      expect(() => adapter.validateTuiRequest(MODEL, CLEAN, undefined, "none", ["CLAUDE_CODE_USE_VERTEX"]))
        .toThrow("--pass-env CLAUDE_CODE_USE_VERTEX");
    });

    test(`${agent} refuses none when a settings file the launch may load remaps model ids`, () => {
      const project = mkdtempSync(join(CLEAN, "remap-"));
      mkdirSync(join(project, ".claude"));
      const file = join(project, ".claude", "settings.local.json");
      writeFileSync(file, JSON.stringify({ modelOverrides: { [MODEL]: "claude-opus-5-5" } }));
      expect(() => adapter.validateRunRequest({ agent, prompt: "x", model: MODEL, effort: "none", cwd: project }))
        .toThrow(`${agent} --effort none cannot be verified: ${file} sets modelOverrides`);
      expect(() => adapter.validateTuiRequest(MODEL, project, undefined, "none")).toThrow("sets modelOverrides");
      expect(() => adapter.validateRunRequest({ agent, prompt: "x", model: MODEL, effort: "high", cwd: project })).not.toThrow();
      // An empty map and an unparsable file remap nothing.
      writeFileSync(file, JSON.stringify({ modelOverrides: {} }));
      writeFileSync(join(project, ".claude", "settings.json"), "{ not json");
      expect(() => adapter.validateRunRequest({ agent, prompt: "x", model: MODEL, effort: "none", cwd: project })).not.toThrow();
      expect(claudeSettingsFiles({ HOME: "/h", CLAUDE_CONFIG_DIR: "/c" }, "/w").slice(0, 4))
        .toEqual(["/c/settings.json", "/h/.claude/settings.json", "/w/.claude/settings.json", "/w/.claude/settings.local.json"]);
      expect(claudeModelOverridesFile([join(project, "absent.json"), file])).toBeNull();
    });

    test(`${agent} keeps omitted effort unchanged and carries an owned provider picker`, () => {
      const plain = adapter.buildRunCommand({ agent, prompt: "x" });
      expect(plain).not.toContain("--thinking");
      expect(plain).not.toContain("--effort");
      const provider = adapter.buildRunCommand({ agent, prompt: "x", model: "vendor/model", effort: "none" });
      expect(provider[provider.indexOf("--settings") + 1]).toBe(claudeProviderPickerSettings("vendor/model"));
      expect(provider).toContain("--thinking");
      expect(adapter.buildTuiCommand("vendor/model", undefined, "none")).toContain("--thinking");
    });
  }

  test("provider override fallback supplies a compatible model without a request model", () => {
    for (const agent of ["claude", "zai"] as const) {
      const environment = {
        [`CODEMUX_${agent.toUpperCase()}_PROVIDER_BASE_URL`]: "https://provider.test/v1",
        [`CODEMUX_${agent.toUpperCase()}_PROVIDER_API_KEY`]: "synthetic-key",
        [`CODEMUX_${agent.toUpperCase()}_PROVIDER_MODEL`]: "vendor/model",
      };
      const adapter = agent === "claude" ? new ClaudeAdapter(environment) : new ZaiAdapter(environment);
      expect(adapter.buildRunCommand({ agent, prompt: "x", effort: "none" })).toContain("--thinking");
    }
  });

  test("session builders verify provider settings and refuse unproven resume models", () => {
    const command = { agent: "claude" as const, autonomy: "low" as const, effort: "none" as const,
      model: "vendor/model", pathEnv: "", resumeId: "synthetic-session" };
    expect(() => buildClaudeSessionCommand(command)).toThrow(MESSAGE);
    const argv = buildClaudeSessionCommand({ ...command,
      providerSettings: claudeProviderPickerSettings(command.model) }).argv;
    expect(argv).toContain("--resume");
    expect(argv).toContain("--thinking");
    expect(() => buildClaudeSessionCommand({ ...command, model: MODEL,
      passthroughEnv: ["CLAUDE_CODE_EXTRA_BODY"] })).toThrow("--pass-env CLAUDE_CODE_EXTRA_BODY");
  });
});
