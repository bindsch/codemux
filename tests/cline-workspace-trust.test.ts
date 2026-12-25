// Cline 3.0.77 refuses a headless prompt in a folder that is not on its
// trusted list unless CLINE_TRUST_WORKSPACE=1 (live gate 2026-12-25: every
// Cline row failed with "... is not a trusted folder"). These tests pin
// the carrier: every headless run sets the variable, the TUI does not, and
// a hermetic run still refuses the project's instruction paths, which the
// variable does not change.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClineAdapter, CLINE_WORKSPACE_TRUST_ENV } from "../src/adapters/cline.js";
import { prepareClineTuiLaunch } from "../src/cline-tui.js";
import { createFakeBinaryEnv, runCli } from "./helpers/cli.js";

const PROVIDER = {
  CODEMUX_CLINE_PROVIDER_BASE_URL: "https://gateway.example/v1",
  CODEMUX_CLINE_PROVIDER_API_KEY: "fixture-key",
  CODEMUX_CLINE_PROVIDER_MODEL: "fixture-model",
};

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "codemux-cline-trust-"));
  mkdirSync(join(root, "home"), { mode: 0o700 });
  mkdirSync(join(root, "cwd"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A fake cline with 3.0.77's start gate: no variable, no run. */
const GATED_CLINE = [
  `if [ "$1" = "--version" ]; then printf '3.0.77\\n'; exit 0; fi`,
  "cat >/dev/null",
  'if [ "${CLINE_TRUST_WORKSPACE-}" != "1" ]; then',
  `  printf '{"type":"error","message":"%s is not a trusted folder. Run \`cline\` there in a terminal to trust it, or set CLINE_TRUST_WORKSPACE=1."}\\n' "$PWD" >&2`,
  "  exit 1",
  "fi",
  `printf '{"type":"run_start","sessionId":"trust"}\\n'`,
  `printf '{"type":"run_result","finishReason":"completed","text":"trusted-run"}\\n'`,
].join("\n");

describe("cline workspace trust", () => {
  test("a plain run's environment carries the variable", () => {
    expect(CLINE_WORKSPACE_TRUST_ENV).toEqual({ CLINE_TRUST_WORKSPACE: "1" });
    expect(new ClineAdapter({}).getRunEnv({ agent: "cline", prompt: "p" })).toEqual({ CLINE_TRUST_WORKSPACE: "1" });
  });

  test("provider-override and hermetic runs carry it beside their private configuration", () => {
    const adapter = new ClineAdapter({ ...PROVIDER, HOME: join(root, "home") });
    for (const hermetic of [false, true]) {
      const request = { agent: "cline" as const, prompt: "p", cwd: join(root, "cwd"), hermetic };
      adapter.validateRunRequest(request);
      const context = adapter.prepareRun(request);
      try {
        const variables = adapter.getRunEnv(request, context);
        expect(variables.CLINE_TRUST_WORKSPACE).toBe("1");
        expect(variables.CLINE_PROVIDER_SETTINGS_PATH).toBeDefined();
        expect(variables.HOME === undefined).toBe(!hermetic);
      } finally { adapter.cleanupRunSync(context); }
    }
  });

  test("the variable does not open a hermetic run to project instructions", () => {
    const adapter = new ClineAdapter({ ...PROVIDER, HOME: join(root, "home") });
    const cwd = join(root, "project");
    mkdirSync(join(cwd, ".clinerules"), { recursive: true });
    writeFileSync(join(cwd, ".clinerules", "rule.md"), "project rule\n");
    expect(() => adapter.validateRunRequest({ agent: "cline", prompt: "p", cwd, hermetic: true })).toThrow(".clinerules");
  });

  test("the TUI does not set it: Cline asks the person there", () => {
    expect(new ClineAdapter({}).prepareTuiEnvironment().env).toEqual({});
    const prepared = new ClineAdapter({ ...PROVIDER, HOME: join(root, "home") }).prepareTuiEnvironment();
    try { expect(prepared.env.CLINE_TRUST_WORKSPACE).toBeUndefined(); } finally { prepared.finalize(); }
  });

  // Review round 1 of release 2.3.0 (major): the Playwright-MCP TUI built
  // its environment from getRunEnv, so `codemux tui -a cline
  // --enable-playwright-mcp` carried the variable and Cline never asked.
  test("the Playwright-MCP TUI launch does not set it either, with or without a provider override", () => {
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const binary = join(bin, "playwright-mcp");
    writeFileSync(binary, "#!/bin/sh\nexit 0\n");
    chmodSync(binary, 0o700);
    const input = { cwd: join(root, "cwd"), sandboxed: true, enablePlaywrightMcp: true };
    for (const environment of [{}, PROVIDER]) {
      for (const printOnly of [false, true]) {
        const adapter = new ClineAdapter({ ...environment, HOME: join(root, "home"), PATH: bin });
        const launch = prepareClineTuiLaunch(adapter, { ...input, printOnly }, { trust: "standard" });
        try {
          expect(launch.command).toContain("--tui");
          // The launch is the prepared one (its private MCP settings are there) ...
          expect(launch.env.CLINE_MCP_SETTINGS_PATH).toBeDefined();
          // ... and nothing in it answers Cline's trust question.
          expect(Object.keys(launch.env).filter((name) => /TRUST/i.test(name))).toEqual([]);
          expect(launch.env.CLINE_TRUST_WORKSPACE).toBeUndefined();
        } finally { launch.cleanup(); }
      }
    }
  });

  test("only the headless run environment names the variable", () => {
    // The constant has one use, getRunEnv; no TUI module can pick it up.
    const src = join(import.meta.dir, "../src");
    const users = (readdirSync(src, { recursive: true }) as string[])
      .filter((name) => name.endsWith(".ts"))
      .filter((name) => /CLINE_WORKSPACE_TRUST_ENV|CLINE_TRUST_WORKSPACE/.test(readFileSync(join(src, name), "utf8")));
    expect(users).toEqual(["adapters/cline.ts"]);
    const adapterSource = readFileSync(join(src, "adapters/cline.ts"), "utf8");
    expect(adapterSource.match(/\.\.\.CLINE_WORKSPACE_TRUST_ENV/g)).toHaveLength(1);
    expect(readFileSync(join(src, "cline-tui.ts"), "utf8")).not.toContain("getRunEnv(");
  });

  test("codemux run starts a 3.0.77-style cline in a folder that is not on its trusted list", async () => {
    const fake = createFakeBinaryEnv({ cline: GATED_CLINE });
    const cwd = mkdtempSync(join(tmpdir(), "codemux-cline-untrusted-"));
    try {
      const result = await runCli(["run", "--no-sandbox", "--auto", "high", "-a", "cline", "--cwd", cwd, "-p", "say ok"], fake.env);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout.trimEnd()).toBe("trusted-run");
      expect(result.stderr).not.toContain("is not a trusted folder");
    } finally {
      fake.cleanup();
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 60_000);
});
