import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { OpenHandsAdapter } from "../src/adapters/openhands.js";
import { PLAYWRIGHT_MCP_AGENTS } from "../src/mcp.js";
import {
  openhandsMcpConfigPath,
  plantOpenhandsPlaywrightMcp,
} from "../src/openhands-mcp.js";

// run.playwright-mcp for openhands: no argv flag exists at 1.16.0, so
// the carrier is the persistence dir's mcp.json (locations.py
// MCP_CONFIG_FILE under the env-relocatable persistence dir, read
// 2026-11-09), planted into the private home a hermetic run owns.
describe("openhands playwright MCP carrier", () => {
  const overrideEnv = {
    CODEMUX_OPENHANDS_PROVIDER_BASE_URL: "https://api.example/v1",
    CODEMUX_OPENHANDS_PROVIDER_API_KEY: "key-1",
    CODEMUX_OPENHANDS_PROVIDER_MODEL: "provider-model",
  };

  function fakePlaywrightRoot(): string {
    const root = mkdtempSync(join(tmpdir(), "codemux-openhands-mcp-"));
    const binary = join(root, "playwright-mcp");
    writeFileSync(binary, "#!/bin/sh\nexit 0\n");
    chmodSync(binary, 0o755);
    return root;
  }

  test("plants the trust-checked server at the mcp.json path", () => {
    const root = fakePlaywrightRoot();
    const home = mkdtempSync(join(tmpdir(), "codemux-openhands-persist-")), dir = join(home, ".openhands");
    try {
      const planted = plantOpenhandsPlaywrightMcp(dir, {
        pathEnv: `${root}:${process.env.PATH ?? ""}`,
        forbiddenRoot: home,
        autonomy: "high",
      });
      expect(planted.path).toBe(join(dir, "mcp.json"));
      expect(openhandsMcpConfigPath(dir)).toBe(planted.path);
      const config = JSON.parse(readFileSync(planted.path, "utf8")) as {
        mcpServers: { playwright: { command: string } };
      };
      expect(config.mcpServers.playwright.command)
        .toBe(realpathSync(join(root, "playwright-mcp")));
      expect(planted.check).not.toBeNull();
      // A reused dir with an existing mcp.json fails loudly, never merges.
      expect(() => plantOpenhandsPlaywrightMcp(dir, {
        pathEnv: `${root}:${process.env.PATH ?? ""}`, forbiddenRoot: home,
      })).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("the adapter refuses the flag without --hermetic", () => {
    const adapter = new OpenHandsAdapter({ HOME: "/h" });
    // The shared gate lists openhands; the adapter's own rule is that the
    // persistence dir a plant needs is private only under --hermetic.
    expect(PLAYWRIGHT_MCP_AGENTS).toContain("openhands");
    expect(() => adapter.validateRunRequest({
      agent: "openhands", prompt: "p", sandboxed: true, enablePlaywrightMcp: true,
    })).toThrow("openhands --enable-playwright-mcp requires --hermetic");
    // With tools removed there is nothing to call the server with.
    expect(() => adapter.validateRunRequest({
      agent: "openhands", prompt: "p", sandboxed: true, enablePlaywrightMcp: true, hermetic: true, tools: "none",
    })).toThrow("--hermetic and --tools none cannot be combined with --enable-playwright-mcp");
    expect(() => adapter.validateTuiRequest(undefined, undefined, "low", undefined, [], true))
      .toThrow("--enable-playwright-mcp is not available in the openhands TUI: use run --hermetic");
  });

  test("a session turn replaces its own earlier plant and refuses a directory in its place", () => {
    const root = fakePlaywrightRoot();
    const home = mkdtempSync(join(tmpdir(), "codemux-openhands-session-")), dir = join(home, ".openhands");
    const options = { pathEnv: `${root}:${process.env.PATH ?? ""}`, forbiddenRoot: home, replace: true, autonomy: "high" as const };
    try {
      const first = plantOpenhandsPlaywrightMcp(dir, options);
      writeFileSync(first.path, "stale");
      const second = plantOpenhandsPlaywrightMcp(dir, options);
      expect(JSON.parse(readFileSync(second.path, "utf8")).mcpServers.playwright.command)
        .toBe(realpathSync(join(root, "playwright-mcp")));
      // A link left in place is removed, never written through.
      const outside = join(root, "outside.json");
      writeFileSync(outside, "untouched");
      rmSync(second.path);
      symlinkSync(outside, second.path);
      plantOpenhandsPlaywrightMcp(dir, options);
      expect(readFileSync(outside, "utf8")).toBe("untouched");
      expect(lstatSync(second.path).isSymbolicLink()).toBe(false);
      rmSync(second.path);
      mkdirSync(second.path);
      expect(() => plantOpenhandsPlaywrightMcp(dir, options)).toThrow("cannot replace the directory");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a hermetic prepareRun plants mcp.json in the private persistence dir", () => {
    const root = fakePlaywrightRoot();
    const home = mkdtempSync(join(tmpdir(), "codemux-openhands-home-"));
    const cwd = mkdtempSync(join(tmpdir(), "codemux-openhands-cwd-"));
    const adapter = new OpenHandsAdapter({
      HOME: home, PATH: `${root}:${process.env.PATH ?? ""}`, ...overrideEnv,
    });
    try {
      const context = adapter.prepareRun({
        agent: "openhands", prompt: "p", hermetic: true, sandboxed: true,
        enablePlaywrightMcp: true, cwd, autonomy: "high",
      });
      const persistence = join(context.openhandsHermeticHome!.home, ".openhands");
      const config = JSON.parse(
        readFileSync(openhandsMcpConfigPath(persistence), "utf8")
      ) as { mcpServers: { playwright: { command: string } } };
      expect(config.mcpServers.playwright.command)
        .toBe(realpathSync(join(root, "playwright-mcp")));
      expect(context.playwrightMcpCheck).not.toBeNull();
      // The env prefix pins the persistence dir at the same path, so the
      // run resolves the planted file and nothing else.
      const cmd = adapter.buildRunCommand(
        { agent: "openhands", prompt: "p", hermetic: true, model: "m", enablePlaywrightMcp: true },
        context
      );
      expect(cmd).toContain(`OPENHANDS_PERSISTENCE_DIR=${persistence}`);
      adapter.cleanupRunSync(context);
      expect(existsSync(persistence)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
