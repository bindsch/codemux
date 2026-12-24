import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CursorAdapter } from "../src/adapters/cursor.js";
import { CURSOR_MCP_CONFIG_ENV, cursorEnterpriseMcpConfigPath, cursorMcpToml, writeCursorPlaywrightMcp } from "../src/cursor-mcp.js";
import { PLAYWRIGHT_MCP_AGENTS, PLAYWRIGHT_MCP_SERVER, playwrightMcpRidesHermetic } from "../src/mcp.js";

// The Playwright MCP carrier for Cursor: a per-run TOML file named by
// CURSOR_PRIVATE_INFERENCE_CONFIG, approved with --approve-mcps.

function scratch(): { root: string; brand: string; cwd: string; bin: string } {
  const root = mkdtempSync(join(tmpdir(), "codemux-cursor-mcp-"));
  const brand = join(root, "home", ".cursor");
  const cwd = join(root, "work");
  const bin = join(root, "bin");
  for (const path of [brand, cwd, bin]) mkdirSync(path, { recursive: true });
  writeFileSync(join(bin, "playwright-mcp"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "playwright-mcp"), 0o755);
  writeFileSync(join(bin, "cursor-agent"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "cursor-agent"), 0o755);
  return { root, brand, cwd, bin };
}

const absent = "/nonexistent/private-inference.toml";

describe("cursor MCP file", () => {
  test("one stdio server table, with strings escaped", () => {
    expect(cursorMcpToml("playwright", { command: "/a b/\"x\"", args: ["--isolated", "p\\q"], env: { A_B: "1" } })).toBe(
      '[mcp_servers.playwright]\ncommand = "/a b/\\"x\\""\nargs = ["--isolated", "p\\\\q"]\n\n[mcp_servers.playwright.env]\n"A_B" = "1"\n');
    expect(() => cursorMcpToml("bad name", { command: "x" })).toThrow("not a bare TOML key");
  });

  test("the file is written in a per-run directory under the brand home and removed by finalize", () => {
    const s = scratch();
    try {
      const config = writeCursorPlaywrightMcp(s.brand, { pathEnv: s.bin, forbiddenRoot: s.cwd, cwd: s.cwd, enterprisePath: absent });
      expect(config.path.startsWith(join(s.brand, ".codemux", "run-"))).toBe(true);
      expect(config.path.endsWith(".toml")).toBe(true);
      const text = readFileSync(config.path, "utf8");
      expect(text).toContain(`[mcp_servers.${PLAYWRIGHT_MCP_SERVER}]`);
      expect(text).toContain("playwright-mcp");
      expect(config.check).not.toBeNull();
      config.finalize();
      expect(existsSync(dirname(config.path))).toBe(false);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("the last run to end removes the empty .codemux parent; an earlier one leaves it", () => {
    const s = scratch();
    try {
      const options = { pathEnv: s.bin, forbiddenRoot: s.cwd, cwd: s.cwd, enterprisePath: absent };
      const parent = join(s.brand, ".codemux");
      const first = writeCursorPlaywrightMcp(s.brand, options);
      const second = writeCursorPlaywrightMcp(s.brand, options);
      first.finalize();
      // The second run's directory is still there, so the parent stays.
      expect(existsSync(parent)).toBe(true);
      expect(existsSync(second.path)).toBe(true);
      second.finalize();
      expect(existsSync(parent)).toBe(false);
      // A later run makes the parent again.
      const third = writeCursorPlaywrightMcp(s.brand, options);
      expect(existsSync(third.path)).toBe(true);
      third.finalize();
      expect(existsSync(parent)).toBe(false);
      expect(existsSync(s.brand)).toBe(true);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("a machine-wide file or a server of the same name refuses the launch", () => {
    const s = scratch();
    try {
      const enterprise = join(s.root, "private-inference.toml");
      writeFileSync(enterprise, "");
      expect(() => writeCursorPlaywrightMcp(s.brand, { pathEnv: s.bin, forbiddenRoot: s.cwd, cwd: s.cwd, enterprisePath: enterprise }))
        .toThrow(`Cursor then ignores ${CURSOR_MCP_CONFIG_ENV}`);
      writeFileSync(join(s.brand, "mcp.json"), JSON.stringify({ mcpServers: { [PLAYWRIGHT_MCP_SERVER]: { command: "x" } } }));
      expect(() => writeCursorPlaywrightMcp(s.brand, { pathEnv: s.bin, forbiddenRoot: s.cwd, cwd: s.cwd, enterprisePath: absent }))
        .toThrow("which Cursor would start instead");
      writeFileSync(join(s.brand, "mcp.json"), "not json");
      expect(() => writeCursorPlaywrightMcp(s.brand, { pathEnv: s.bin, forbiddenRoot: s.cwd, cwd: s.cwd, enterprisePath: absent }))
        .toThrow("which Cursor would start instead");
      expect(existsSync(join(s.brand, ".codemux"))).toBe(false);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("the machine-wide path follows the platform", () => {
    expect(cursorEnterpriseMcpConfigPath("darwin")).toBe("/Library/Application Support/Cursor/private-inference.toml");
    expect(cursorEnterpriseMcpConfigPath("linux")).toBe("/etc/cursor/private-inference.toml");
  });
});

describe("cursor adapter Playwright launch", () => {
  test("cursor is a Playwright agent whose server rides a plain run", () => {
    expect(PLAYWRIGHT_MCP_AGENTS).toContain("cursor");
    expect(playwrightMcpRidesHermetic("cursor")).toBe(false);
  });

  test("the run names the file in its environment and approves the server", () => {
    const s = scratch();
    try {
      const adapter = new CursorAdapter((name) => (name === "cursor-agent" ? join(s.bin, "cursor-agent") : null),
        { HOME: join(s.root, "home"), PATH: s.bin });
      const request = { agent: "cursor" as const, prompt: "p", sandboxed: true, enablePlaywrightMcp: true, cwd: s.cwd, autonomy: "high" as const };
      const sandbox: { playwrightSocketDir?: string } = {};
      const preview = adapter.prepareRun(request, undefined, sandbox, { printOnly: true });
      expect(existsSync(join(s.brand, ".codemux"))).toBe(false);
      // The socket directory is named for the sandbox grant and not created by a preview.
      expect(sandbox.playwrightSocketDir).toBe(preview.playwrightSocketDir!.path);
      expect(existsSync(sandbox.playwrightSocketDir!)).toBe(false);
      expect(adapter.getRunEnv(request, preview)[CURSOR_MCP_CONFIG_ENV]).toBe(join(s.brand, ".codemux", "preview", "private-inference.toml"));
      expect(adapter.buildRunCommand(request)).toContain("--approve-mcps");
      expect(adapter.buildRunCommand({ ...request, enablePlaywrightMcp: false })).not.toContain("--approve-mcps");
      expect(() => adapter.getRunEnv(request, {})).toThrow("was not prepared before launch");
      expect(adapter.getRunEnv({ ...request, enablePlaywrightMcp: false }, {})[CURSOR_MCP_CONFIG_ENV]).toBeUndefined();
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("a real launch creates the socket directory and the file, and cleanup removes both", () => {
    const s = scratch();
    try {
      const adapter = new CursorAdapter((name) => (name === "cursor-agent" ? join(s.bin, "cursor-agent") : null),
        { HOME: join(s.root, "home"), PATH: s.bin });
      const request = { agent: "cursor" as const, prompt: "p", sandboxed: true, enablePlaywrightMcp: true, cwd: s.cwd, autonomy: "high" as const };
      const sandbox: { playwrightSocketDir?: string } = {};
      const context = adapter.prepareRun(request, undefined, sandbox);
      const socketDir = context.playwrightSocketDir!.path;
      const file = context.cursorMcpConfig!.path;
      expect(sandbox.playwrightSocketDir).toBe(socketDir);
      expect(existsSync(socketDir)).toBe(true);
      // The sandbox launch options of the other carriers: an in-memory
      // profile, no window, no nested Chromium sandbox, sockets in the grant.
      const text = readFileSync(file, "utf8");
      expect(text).toContain('args = ["--isolated", "--headless", "--no-sandbox"]');
      expect(text).toContain(`"PWTEST_SOCKETS_DIR" = "${socketDir}"`);
      adapter.cleanupRunSync(context);
      expect(existsSync(socketDir)).toBe(false);
      expect(existsSync(file)).toBe(false);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("a level below high is refused: a headless run rejects the MCP call itself", () => {
    const s = scratch();
    try {
      const adapter = new CursorAdapter((name) => (name === "cursor-agent" ? join(s.bin, "cursor-agent") : null),
        { HOME: join(s.root, "home"), PATH: s.bin });
      const request = { agent: "cursor" as const, prompt: "p", sandboxed: true, enablePlaywrightMcp: true, cwd: s.cwd };
      for (const autonomy of ["read-only", "low", "medium"] as const) {
        expect(() => adapter.validateRunRequest({ ...request, autonomy })).toThrow("cursor --enable-playwright-mcp requires --auto high");
      }
      expect(() => adapter.validateRunRequest({ ...request, autonomy: "high" })).not.toThrow();
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });
});
