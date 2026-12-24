import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DroidAdapter } from "../src/adapters/droid.js";
import { droidMcpConfigPath, DROID_PLAYWRIGHT_SELECTOR, plantDroidPlaywrightMcp, removeDroidPlaywrightMcp } from "../src/droid-mcp.js";
import { playwrightMcpRidesHermetic, supportsPlaywrightMcpAgent } from "../src/mcp.js";
import { buildDroidSessionCommand } from "../src/session/droid-session.js";

// run.playwright-mcp and session.playwright-mcp for droid: 0.221.0 has no
// server flag; it reads <brand home>/mcp.json, and a hermetic run owns a
// private brand home (src/droid-mcp.ts).
describe("droid playwright MCP carrier", () => {
  function fixture(): { root: string; home: string; pathEnv: string; done: () => void } {
    const root = mkdtempSync(join(tmpdir(), "codemux-droid-mcp-"));
    const binary = join(root, "playwright-mcp");
    writeFileSync(binary, "#!/bin/sh\nexit 0\n");
    chmodSync(binary, 0o755);
    const home = mkdtempSync(join(tmpdir(), "codemux-droid-home-"));
    return {
      root, home, pathEnv: `${root}:${process.env.PATH ?? ""}`,
      done: () => { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); },
    };
  }

  test("writes one stdio server into the private brand home's mcp.json", () => {
    const f = fixture();
    try {
      const planted = plantDroidPlaywrightMcp(f.home, { pathEnv: f.pathEnv, forbiddenRoot: f.home, autonomy: "high" });
      expect(planted.path).toBe(droidMcpConfigPath(join(f.home, ".factory")));
      const config = JSON.parse(readFileSync(planted.path, "utf8")) as { mcpServers: Record<string, { type: string; command: string; args: string[]; disabled: boolean }> };
      expect(Object.keys(config.mcpServers)).toEqual(["playwright"]);
      expect(config.mcpServers.playwright).toMatchObject({ type: "stdio", command: realpathSync(join(f.root, "playwright-mcp")), disabled: false });
      expect(planted.check).not.toBeNull();
      // A second turn replaces its own earlier file.
      expect(plantDroidPlaywrightMcp(f.home, { pathEnv: f.pathEnv, forbiddenRoot: f.home }).path).toBe(planted.path);
    } finally { f.done(); }
  });

  test("a turn without the option removes the file an earlier turn wrote", () => {
    const f = fixture();
    try {
      const planted = plantDroidPlaywrightMcp(f.home, { pathEnv: f.pathEnv, forbiddenRoot: f.home });
      removeDroidPlaywrightMcp(f.home);
      expect(existsSync(planted.path)).toBe(false);
      removeDroidPlaywrightMcp(f.home); // nothing left: no error
    } finally { f.done(); }
  });

  test("a linked brand home or a directory in the file's place is refused", () => {
    const f = fixture();
    const elsewhere = mkdtempSync(join(tmpdir(), "codemux-droid-else-"));
    try {
      symlinkSync(elsewhere, join(f.home, ".factory"));
      expect(() => plantDroidPlaywrightMcp(f.home, { pathEnv: f.pathEnv, forbiddenRoot: f.home })).toThrow(/other than a real directory/);
      expect(() => removeDroidPlaywrightMcp(f.home)).toThrow(/other than a real directory/);
      expect(existsSync(join(elsewhere, "mcp.json"))).toBe(false);
      rmSync(join(f.home, ".factory"));
      mkdirSync(join(f.home, ".factory", "mcp.json"), { recursive: true });
      expect(() => plantDroidPlaywrightMcp(f.home, { pathEnv: f.pathEnv, forbiddenRoot: f.home })).toThrow(/holds a directory/);
    } finally { f.done(); rmSync(elsewhere, { recursive: true, force: true }); }
  });

  test("a print-only preview writes nothing", () => {
    const f = fixture();
    try {
      const planted = plantDroidPlaywrightMcp(f.home, { pathEnv: f.pathEnv, forbiddenRoot: f.home, printOnly: true });
      expect(existsSync(planted.path)).toBe(false);
    } finally { f.done(); }
  });

  test("the shared gates list droid, and only with --hermetic", () => {
    expect(supportsPlaywrightMcpAgent("droid")).toBe(true);
    expect(playwrightMcpRidesHermetic("droid")).toBe(true);
    const cwd = mkdtempSync(join(tmpdir(), "codemux-droid-cwd-"));
    try {
      const adapter = new DroidAdapter({ HOME: cwd });
      const request = { agent: "droid" as const, prompt: "x", cwd, sandboxed: true, enablePlaywrightMcp: true, autonomy: "medium" as const };
      expect(() => adapter.validateRunRequest(request)).toThrow("droid --enable-playwright-mcp requires --hermetic");
      expect(() => adapter.validateRunRequest({ ...request, hermetic: true })).not.toThrow();
      expect(() => adapter.validateRunRequest({ ...request, hermetic: true, sandboxed: false })).toThrow("--enable-playwright-mcp requires --sandbox");
      expect(() => adapter.validateTuiRequest(undefined, cwd, "low", undefined, [], true)).toThrow("not available in the droid TUI");
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  test("the run command adds the server's tools by selector", () => {
    const adapter = new DroidAdapter({ HOME: "/h" });
    const base = { agent: "droid" as const, prompt: "x", cwd: "/w", sandboxed: true, hermetic: true, autonomy: "medium" as const };
    const withServer = adapter.buildRunCommand({ ...base, enablePlaywrightMcp: true });
    expect(withServer.slice(withServer.indexOf("--add-tools"), withServer.indexOf("--add-tools") + 2)).toEqual(["--add-tools", DROID_PLAYWRIGHT_SELECTOR]);
    expect(adapter.buildRunCommand(base)).not.toContain("--add-tools");
  });

  test("a session turn carries the selector only when its command asks for the server", () => {
    const on = buildDroidSessionCommand({ autonomy: "medium", playwrightMcp: true });
    expect(on.slice(on.indexOf("--add-tools"), on.indexOf("--add-tools") + 2)).toEqual(["--add-tools", "MCP:playwright"]);
    expect(buildDroidSessionCommand({ autonomy: "medium" })).not.toContain("--add-tools");
  });
});
