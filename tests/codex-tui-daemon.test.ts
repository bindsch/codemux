import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CodexAdapter } from "../src/adapters/codex.js";
import { codexTuiDaemonArgs } from "../src/codex-tui-daemon.js";
import { AUTONOMY_LEVELS } from "../src/types.js";
import type { ExecutableCheck } from "../src/executable-security.js";

// Codex 0.172.0's TUI starts a shared background server unless
// `--no-daemon` is passed (src/codex-tui-daemon.ts). Every TUI command
// codemux builds carries the flag right after `codex`. A run command uses
// `codex exec`, which starts no daemon and has no such option.
describe("codex TUI commands run without the shared background server", () => {
  let root = "";
  let home = "";
  let binDir = "";
  let cwd = "";

  beforeAll(() => {
    const parent = join(process.cwd(), "scratch", "fix", "codex-tui-daemon");
    mkdirSync(parent, { recursive: true });
    root = mkdtempSync(join(parent, "case-"));
    home = join(root, "home");
    binDir = join(root, "bin");
    cwd = join(root, "project");
    for (const dir of [join(home, ".codex"), binDir, cwd]) mkdirSync(dir, { recursive: true });
    const playwright = join(binDir, "playwright-mcp");
    writeFileSync(playwright, "#!/bin/sh\nexit 0\n");
    chmodSync(playwright, 0o755);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const plain = () => new CodexAdapter({ PATH: binDir, HOME: home }, home);
  const overridden = () => new CodexAdapter({
    PATH: binDir,
    HOME: home,
    CODEMUX_CODEX_PROVIDER_BASE_URL: "https://codex.synthetic.invalid/v1",
    CODEMUX_CODEX_PROVIDER_API_KEY: "synthetic-tui-key",
    CODEMUX_CODEX_PROVIDER_MODEL: "synthetic-model",
  }, home);
  const expectFlag = (cmd: readonly string[]): void => {
    expect(cmd.slice(0, 2)).toEqual(["codex", "--no-daemon"]);
    expect(cmd.filter((arg) => arg === "--no-daemon")).toHaveLength(1);
  };

  test("the flag is Codex's own spelling, kept when the version is unknown", () => {
    for (const unknown of [undefined, null, "", "not a version"]) {
      expect(codexTuiDaemonArgs(unknown)).toEqual(["--no-daemon"]);
    }
  });

  test("the flag follows the installed version: absent below 0.156.0", () => {
    for (const older of ["0.146.0", "0.155.0", "0.155.9", "0.156.0-alpha.1"]) {
      expect(codexTuiDaemonArgs(older), older).toEqual([]);
    }
    for (const newer of ["0.156.0", "0.166.0", "0.172.0", "1.0.0"]) {
      expect(codexTuiDaemonArgs(newer), newer).toEqual(["--no-daemon"]);
    }
  });

  test("the adapter builds every TUI form by the version the launch handed it", () => {
    const build = (version: string | null, adapter = plain()) => {
      adapter.tuiHarnessVersion = version;
      return [
        adapter.buildTuiCommand("gpt-5.1", "high", "low"),
        adapter.buildTuiCommand("gpt-5.1", "low", undefined, true, false, cwd),
        adapter.buildTuiCommand("gpt-5.1", "high", undefined, true, true, cwd, []),
      ];
    };
    for (const cmd of [...build("0.155.0"), ...build("0.155.0", overridden())]) {
      expect(cmd[0]).toBe("codex");
      expect(cmd).not.toContain("--no-daemon");
    }
    for (const version of ["0.156.0", "0.172.0", null]) {
      for (const cmd of [...build(version), ...build(version, overridden())]) expectFlag(cmd);
    }
  });

  test("a plain TUI carries it at every autonomy, with and without model and effort", () => {
    expectFlag(plain().buildTuiCommand());
    for (const autonomy of AUTONOMY_LEVELS) {
      expectFlag(plain().buildTuiCommand(undefined, autonomy));
      expectFlag(plain().buildTuiCommand("gpt-5.1", autonomy, "low"));
    }
  });

  test("a sandboxed TUI carries it at every autonomy", () => {
    for (const autonomy of AUTONOMY_LEVELS) {
      const cmd = plain().buildTuiCommand("gpt-5.1", autonomy, "high", true, false, cwd);
      expectFlag(cmd);
      expect(cmd).toContain("--dangerously-bypass-approvals-and-sandbox");
    }
  });

  test("a provider-override TUI carries it, sandboxed or not", () => {
    for (const sandboxed of [false, true]) {
      const cmd = overridden().buildTuiCommand("synthetic-model", "low", undefined, sandboxed, false, cwd);
      expectFlag(cmd);
      expect(cmd).not.toContain("synthetic-model");
    }
  });

  test("a TUI with the Playwright server carries it ahead of the server override", () => {
    const checks: ExecutableCheck[] = [];
    const cmd = plain().buildTuiCommand("gpt-5.1", "high", "medium", true, true, cwd, checks);
    expectFlag(cmd);
    expect(checks).toHaveLength(1);
    expect(cmd.findIndex((arg) => arg.startsWith("mcp_servers.playwright.command="))).toBeGreaterThan(1);
  });

  test("a run command never carries it", () => {
    const cmd = plain().buildRunCommand({ agent: "codex", prompt: "p", autonomy: "low", cwd });
    expect(cmd).toContain("exec");
    expect(cmd).not.toContain("--no-daemon");
  });
});
