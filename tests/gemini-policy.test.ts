import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GeminiAdapter } from "../src/adapters/gemini.js";
import { geminiPolicyText, geminiToolPolicy, geminiWebGrant, GEMINI_WEB_GRANT_PATH, writeGeminiToolPolicy, GEMINI_POLICY_PRIORITY } from "../src/gemini-policy.js";
import type { RunRequest } from "../src/types.js";

describe("Gemini native policy delivery", () => {
  test("default tools need no policy, and none denies every tool in every mode", () => {
    expect(geminiToolPolicy({})).toBeNull();
    expect(geminiToolPolicy({ tools: "default", web: true })).toBeNull();
    const policy = Bun.TOML.parse(geminiToolPolicy({ tools: "none" })!) as { rule: unknown };
    expect(policy.rule).toEqual([{ toolName: "*", decision: "deny", priority: GEMINI_POLICY_PRIORITY }]);
  });

  test("no-web denies the native search and fetch names without denying file tools", () => {
    const policy = Bun.TOML.parse(geminiToolPolicy({ web: false })!) as { rule: unknown };
    expect(policy.rule).toEqual([
      { toolName: "google_web_search", decision: "deny", priority: 999 },
      { toolName: "web_fetch", decision: "deny", priority: 999 },
    ]);
    expect(geminiToolPolicy({ tools: "none", web: false })).toBe(geminiToolPolicy({ tools: "none" }));
  });

  // Web lane 2026-12-24: plan mode left web_fetch out of a headless read-only request.
  test("read-only and low allow web_fetch in their two modes alone, and only where the web is not turned off", () => {
    const grant = Bun.TOML.parse(geminiWebGrant({ autonomy: "read-only" })!) as { rule: unknown };
    expect(grant.rule).toEqual([{ toolName: "web_fetch", decision: "allow", priority: GEMINI_POLICY_PRIORITY, modes: ["plan", "default"] }]);
    for (const autonomy of ["medium", "high", undefined] as const) expect(geminiWebGrant({ autonomy })).toBeNull();
    expect(geminiWebGrant({ autonomy: "read-only", web: false })).toBeNull();
    expect(geminiWebGrant({ autonomy: "read-only", tools: "none" })).toBeNull();
    expect(geminiWebGrant({ autonomy: "read-only", experimentMcp: "spec.json" })).toBeNull();
    // The deny rules win: a launch never carries a deny and the grant together.
    expect(geminiPolicyText({ autonomy: "read-only", web: false })).toBe(geminiToolPolicy({ web: false }));
    expect(geminiPolicyText({ autonomy: "read-only" })).toBe(geminiWebGrant({ autonomy: "read-only" }));
    expect(geminiPolicyText({ autonomy: "medium" })).toBeNull();
  });

  test("a plain read-only run passes the grant file, with and without a private home", () => {
    const home = mkdtempSync(join(tmpdir(), "gemini-web-grant-"));
    const adapter = new GeminiAdapter({ HOME: home });
    try {
      const plain: RunRequest = { agent: "gemini", prompt: "p", autonomy: "read-only" };
      const context = adapter.prepareRun(plain);
      const argv = adapter.buildRunCommand(plain, context);
      const path = argv[argv.indexOf("--policy") + 1]!;
      expect(path).toBe(GEMINI_WEB_GRANT_PATH);
      // Nothing is written under the operator's Gemini directory.
      expect(existsSync(join(home, ".gemini"))).toBe(false);
      expect(readFileSync(path, "utf8")).toBe(geminiWebGrant(plain)!);
      expect(argv).toContain("plan");
      adapter.cleanupRunSync(context);
      const withHome: RunRequest = { ...plain, resultJson: true };
      const prepared = adapter.prepareRun(withHome);
      const command = adapter.buildRunCommand(withHome, prepared);
      const own = command[command.indexOf("--policy") + 1]!;
      expect(own.startsWith(prepared.geminiHermeticHome!.home)).toBe(true);
      expect(readFileSync(own, "utf8")).toBe(geminiWebGrant(withHome)!);
      adapter.cleanupRunSync(prepared);
      const low: RunRequest = { ...plain, autonomy: "medium" };
      const lowContext = adapter.prepareRun(low);
      expect(adapter.buildRunCommand(low, lowContext)).not.toContain("--policy");
      adapter.cleanupRunSync(lowContext);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("plain tools-none and no-web use private policy without rewriting operator settings", () => {
    const home = mkdtempSync(join(tmpdir(), "gemini-policy-"));
    const adapter = new GeminiAdapter({ HOME: home });
    try {
      for (const flags of [{ tools: "none" as const }, { web: false }]) {
        const request: RunRequest = { agent: "gemini", prompt: "secret prompt", ...flags };
        adapter.validateRunRequest(request);
        const context = adapter.prepareRun(request);
        const argv = adapter.buildRunCommand(request, context);
        if (request.tools === "none") {
          expect(argv[0]).toBe("env");
          const settings = JSON.parse(readFileSync(join(context.geminiHermeticHome!.geminiDir, "settings.json"), "utf8"));
          expect(settings.tools.core).toEqual([]);
        } else {
          expect(argv[0]).toBe("gemini");
          expect(argv.some((arg) => arg.startsWith("GEMINI_CLI_HOME="))).toBe(false);
        }
        const path = argv[argv.indexOf("--policy") + 1]!;
        expect(readFileSync(path, "utf8")).toBe(geminiToolPolicy(request)!);
        expect(statSync(path).mode & 0o777).toBe(0o600);
        expect(adapter.getRunEnv(request, context)).toEqual({});
        expect(argv).not.toContain("secret prompt");
        expect(adapter.getStdinInput(request)).toBe("secret prompt");
        adapter.cleanupRunSync(context);
        expect(existsSync(path)).toBe(false);
      }
      expect(writeGeminiToolPolicy(home, {})).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("stdin accepts long prompts without an argv limit", () => {
    const adapter = new GeminiAdapter({});
    const request: RunRequest = { agent: "gemini", prompt: "b".repeat(200_000) };
    expect(() => adapter.validateRunRequest(request)).not.toThrow();
    expect(adapter.getStdinInput(request)).toBe(request.prompt);
    expect(adapter.promptInArgv(request)).toBe(false);
    expect(adapter.buildRunCommand(request).at(-1)).toBe("");
  });

  test("context token caps refuse rather than silently disappearing", () => {
    const adapter = new GeminiAdapter({
      CODEMUX_GEMINI_PROVIDER_BASE_URL: "https://gateway.example",
      CODEMUX_GEMINI_PROVIDER_API_KEY: "test",
      CODEMUX_GEMINI_PROVIDER_MODEL: "gemini-model",
      CODEMUX_GEMINI_PROVIDER_MAX_CONTEXT_TOKENS: "8000",
    });
    expect(() => adapter.validateRunRequest({ agent: "gemini", prompt: "t" })).toThrow(/hard-coded tokenLimit/);
    expect(() => adapter.validateTuiRequest()).toThrow(/hard-coded tokenLimit/);
    expect(() => adapter.getRunEnv({ agent: "gemini", prompt: "t" })).toThrow(/hard-coded tokenLimit/);
  });
});
