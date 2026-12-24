import { afterEach, describe, expect, test } from "bun:test";
import { ownServerEntry } from "./helpers/playwright-entry.js";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgyAdapter } from "../src/adapters/agy.js";
import { agySharedStateEntries } from "../src/adapters/agy-shared-state.js";
import { AGY_PLAYWRIGHT_GRANT, agyMcpConfigPath, plantAgyPlaywrightMcpConfig } from "../src/agy-playwright-mcp.js";
import { PLAYWRIGHT_MCP_AGENTS } from "../src/mcp.js";
import { resolveSessionRequest, type SessionCommandOptions } from "../src/session/cli-request.js";
import { getDefaultConfig } from "../src/config.js";
import { refusingCall } from "./helpers/session-cli-hermetic.js";
import type { RunRequest } from "../src/types.js";

// The activation of agy's Playwright carrier on a plain sandboxed launch:
// the run's private home owns its config directory and its settings, so
// nothing is written into the operator's, the operator's own servers stay
// beside the planted one, and the server's tools are allowed.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });

function fixture(operator: { servers?: unknown; settings?: unknown; extraConfig?: boolean } = {}) {
  mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
  const base = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/agy-playwright-run-")));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home"), bin = join(base, "bin"), cwd = join(base, "work");
  for (const dir of [join(home, ".gemini/antigravity-cli"), bin, cwd]) mkdirSync(dir, { recursive: true });
  const binary = join(bin, "playwright-mcp");
  writeFileSync(binary, "#!/bin/sh\nexit 0\n");
  chmodSync(binary, 0o755);
  const config = join(home, ".gemini/config");
  if (operator.servers !== undefined || operator.extraConfig) mkdirSync(config, { recursive: true });
  if (operator.servers !== undefined) {
    writeFileSync(join(config, "mcp_config.json"), typeof operator.servers === "string" ? operator.servers : JSON.stringify(operator.servers));
  }
  if (operator.extraConfig) writeFileSync(join(config, "other.json"), "{}");
  if (operator.settings !== undefined) writeFileSync(join(home, ".gemini/antigravity-cli/settings.json"), JSON.stringify(operator.settings));
  const adapter = new AgyAdapter({ HOME: home, GEMINI_API_KEY: "synthetic-api-key", PATH: `${bin}:/usr/bin:/bin` });
  const request: RunRequest = { agent: "agy", prompt: "test", cwd, autonomy: "low", sandboxed: true, enablePlaywrightMcp: true };
  return { home, binary, adapter, request, config };
}

describe("agy Playwright MCP on a plain sandboxed run", () => {
  test("agy is in the shared agent list", () => {
    expect(PLAYWRIGHT_MCP_AGENTS).toContain("agy");
  });

  test("the private home owns the config directory, keeps the operator's servers and allows the server's tools", () => {
    const servers = { mcpServers: { mine: { command: "/usr/bin/true" }, playwright: { command: "/operator/own" } } };
    const { home, binary, adapter, request, config } = fixture({ servers, extraConfig: true,
      settings: { model: "saved", permissions: { allow: ["read_url(example.com)"], deny: ["command(rm)"] } } });
    const before = readFileSync(join(config, "mcp_config.json"), "utf8");
    adapter.validateRunRequest(request);
    const context = adapter.prepareRun(request);
    cleanup.push(() => adapter.cleanupRun(context));
    const privateHome = context.agyProbe!.home!;
    const privateConfig = join(privateHome, ".gemini/config");
    // A directory of the run's own, never a link into the operator's.
    expect(lstatSync(privateConfig).isDirectory()).toBe(true);
    expect(lstatSync(privateConfig).isSymbolicLink()).toBe(false);
    expect(lstatSync(join(privateConfig, "other.json")).isSymbolicLink()).toBe(true);
    const planted = agyMcpConfigPath(privateHome);
    expect(lstatSync(planted).isFile()).toBe(true);
    expect(lstatSync(planted).mode & 0o777).toBe(0o600);
    const written = JSON.parse(readFileSync(planted, "utf8")) as { mcpServers: Record<string, { command: string }> };
    expect(Object.keys(written.mcpServers).sort()).toEqual(["mine", "playwright"]);
    expect(written.mcpServers.mine).toEqual({ command: "/usr/bin/true" });
    // The trust-checked entry wins over an operator server of the same name.
    // Below medium codemux's tool filter is in front of it (src/playwright-code-filter.ts).
    expect(ownServerEntry(written.mcpServers.playwright as { command: string; args: string[] })).toMatchObject({ command: binary, filtered: true });
    expect(context.playwrightMcpCheck?.path).toBe(binary);
    // The operator's directory is unchanged.
    expect(readFileSync(join(config, "mcp_config.json"), "utf8")).toBe(before);
    expect(readdirSync(config).sort()).toEqual(["mcp_config.json", "other.json"]);
    // Private settings: the operator's rules plus the server grant, and no command grant at low.
    // Review 22: low grants no shell, so the server's code-execution tools are denied beside the grant.
    const settingsPath = join(privateHome, ".gemini/antigravity-cli/settings.json");
    expect(lstatSync(settingsPath).isSymbolicLink()).toBe(false);
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      model: "saved", permissions: { allow: ["read_url(example.com)", AGY_PLAYWRIGHT_GRANT],
        deny: ["command(rm)", "mcp(playwright/browser_run_code*)", "mcp(playwright/browser_run_code_unsafe)", "mcp(playwright/browser_run_code)"] },
    });
    expect(AGY_PLAYWRIGHT_GRANT).toBe("mcp(playwright/*)");
    expect(existsSync(join(home, ".gemini/antigravity-cli/settings.json"))).toBe(true);
  });

  test("an operator without a config directory gets nothing created in the real home", () => {
    const { home, adapter, request } = fixture();
    const context = adapter.prepareRun(request);
    cleanup.push(() => adapter.cleanupRun(context));
    expect(existsSync(join(home, ".gemini/config"))).toBe(false);
    const written = JSON.parse(readFileSync(agyMcpConfigPath(context.agyProbe!.home!), "utf8")) as { mcpServers: object };
    expect(Object.keys(written.mcpServers)).toEqual(["playwright"]);
  });

  test("the empty server file agy itself creates counts as no servers", () => {
    const { adapter, request } = fixture({ servers: "" });
    const context = adapter.prepareRun(request);
    cleanup.push(() => adapter.cleanupRun(context));
    const written = JSON.parse(readFileSync(agyMcpConfigPath(context.agyProbe!.home!), "utf8")) as { mcpServers: object };
    expect(Object.keys(written.mcpServers)).toEqual(["playwright"]);
  });

  test("medium keeps its command grant beside the server grant", () => {
    const { adapter, request } = fixture();
    const context = adapter.prepareRun({ ...request, autonomy: "medium" });
    cleanup.push(() => adapter.cleanupRun(context));
    const settings = JSON.parse(readFileSync(join(context.agyProbe!.home!, ".gemini/antigravity-cli/settings.json"), "utf8"));
    expect(settings.permissions.allow).toEqual(["command(*)", AGY_PLAYWRIGHT_GRANT]);
  });

  test.each([["not json", "cannot read agy MCP configuration"], [JSON.stringify([]), "invalid agy MCP configuration"],
    [JSON.stringify({ mcpServers: [] }), "invalid agy MCP configuration"]])(
    "a malformed operator server file refuses and leaves no private home: %s", (servers, message) => {
      const { home, adapter, request } = fixture({ servers });
      expect(() => adapter.prepareRun(request)).toThrow(message);
      const probes = join(home, ".gemini/.codemux-isolation-probes");
      expect(existsSync(probes) ? readdirSync(probes) : []).toEqual([]);
    });

  test("a missing playwright-mcp binary refuses and leaves no private home", () => {
    const { home, binary, adapter, request } = fixture();
    rmSync(binary);
    expect(() => adapter.prepareRun(request)).toThrow("--enable-playwright-mcp requires a locally installed playwright-mcp binary");
    const probes = join(home, ".gemini/.codemux-isolation-probes");
    expect(existsSync(probes) ? readdirSync(probes) : []).toEqual([]);
  });

  test("the shared entries leave out the operator's server file and the config directory itself", () => {
    const { home, config } = fixture({ servers: { mcpServers: {} }, extraConfig: true });
    const plain = agySharedStateEntries(home, false).map((entry) => entry.relative);
    expect(plain).toContain(".gemini/config");
    const playwright = agySharedStateEntries(home, true, true);
    expect(playwright.map((entry) => entry.relative)).toContain(".gemini/config/other.json");
    expect(playwright.map((entry) => entry.relative)).not.toContain(".gemini/config");
    expect(playwright.map((entry) => entry.source)).not.toContain(join(config, "mcp_config.json"));
  });

  test("the plant without an operator file writes the server alone", () => {
    const { home, binary } = fixture();
    const target = join(home, "probe");
    const planted = plantAgyPlaywrightMcpConfig(target, { pathEnv: join(binary, ".."), forbiddenRoot: join(home, ".gemini"),
      operatorConfig: join(home, "absent.json"), autonomy: "high" });
    expect(JSON.parse(readFileSync(planted.path, "utf8")).mcpServers.playwright.command).toBe(binary);
  });

  test("hermetic, tools-none, unsandboxed and TUI launches refuse the option", () => {
    const { adapter, request } = fixture();
    expect(() => adapter.validateRunRequest({ ...request, hermetic: true }))
      .toThrow("--hermetic and --tools none cannot be combined with --enable-playwright-mcp");
    expect(() => adapter.validateRunRequest({ ...request, tools: "none" }))
      .toThrow("--hermetic and --tools none cannot be combined with --enable-playwright-mcp");
    expect(() => adapter.validateRunRequest({ ...request, sandboxed: false })).toThrow("--enable-playwright-mcp requires --sandbox");
    expect(() => adapter.validateTuiRequest(undefined, request.cwd, "low", undefined, [], true))
      .toThrow("--enable-playwright-mcp is not available in the agy TUI: use run");
  });
});

describe("agy Playwright MCP in a session", () => {
  const resolve = (options: Record<string, unknown>) => refusingCall(() => resolveSessionRequest(
    { agent: "agy", sandbox: true, enablePlaywrightMcp: true, ...options } as SessionCommandOptions, getDefaultConfig()));

  test("a low sandboxed session passes the Playwright gates", () => {
    const outcome = resolve({ auto: "low", cwd: fixture().request.cwd });
    expect(outcome.message).not.toContain("--enable-playwright-mcp");
    if (outcome.value !== undefined) expect(outcome.value.runLike.enablePlaywrightMcp).toBe(true);
  });

  test("medium autonomy and hermetic sessions refuse it", () => {
    const cwd = fixture().request.cwd;
    const medium = resolve({ auto: "medium", cwd });
    expect(medium.code).toBe(64);
    expect(medium.message).toContain("--enable-playwright-mcp requires --auto low for sessions");
    const hermetic = resolve({ auto: "low", cwd, hermetic: true });
    expect(hermetic.code).toBe(64);
    expect(hermetic.message).toContain("--enable-playwright-mcp cannot be combined with --hermetic --experiment-project-settings");
  });
});
