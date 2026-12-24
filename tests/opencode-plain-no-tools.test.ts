import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OpencodeAdapter } from "../src/adapters/opencode.js";
import { opencodeNoToolsConfig } from "../src/opencode-launch-config.js";
import { RUN_DECLARATIONS } from "../src/parity/declarations-run.js";
import type { AutonomyLevel, RunRequest } from "../src/types.js";

// A plain `--tools none` OpenCode run. The global OPENCODE_PERMISSION deny
// does not hold alone: an operator's per-agent rules are appended after the
// global ones and the last matching rule wins (the h2 review reproduced it
// live at 1.18.18 with `agent.build.permission.bash = "allow"`). So the run
// starts as an agent created for it, whose own `*` deny is the last rule
// appended to that agent; no operator entry can name it. This is the carrier
// `--no-web` already uses on plain runs.
const fixtures: string[] = [];
afterEach(() => { for (const path of fixtures.splice(0)) rmSync(path, { recursive: true, force: true }); });

function fixture() {
  mkdirSync(join(import.meta.dir, "../scratch/fix"), { recursive: true });
  const home = mkdtempSync(join(import.meta.dir, "../scratch/fix/opencode-plain-no-tools-"));
  fixtures.push(home);
  const cwd = join(home, "work");
  mkdirSync(cwd);
  return { home, cwd, adapter: new OpencodeAdapter({ HOME: home, PATH: "" }, home) };
}

const assignment = (command: string[], name: string) =>
  command.find((value) => value.startsWith(`${name}=`))?.slice(name.length + 1);
const valueOf = (command: string[], flag: string) => command[command.indexOf(flag) + 1]!;

describe("OpenCode plain tools-none", () => {
  test("the agent is fresh per launch and its only rule denies every tool", () => {
    const first = opencodeNoToolsConfig(), second = opencodeNoToolsConfig();
    expect(first.agent).toMatch(/^codemux_notools_[a-f0-9]{32}$/);
    expect(second.agent).not.toBe(first.agent);
    expect(first.config).toEqual({ agent: { [first.agent]: { mode: "primary", permission: { "*": "deny" } } } });
  });

  test.each(["read-only", "low", "medium", "high"] as AutonomyLevel[])(
    "a plain run at %s carries the global deny and runs as the denying agent", (autonomy) => {
      const { adapter, cwd } = fixture();
      const request: RunRequest = { agent: "opencode", prompt: "p", cwd, tools: "none", autonomy };
      expect(() => adapter.validateRunRequest(request)).not.toThrow();
      const command = adapter.buildRunCommand(request);
      expect(assignment(command, "OPENCODE_PERMISSION")).toBe('{"*":"deny"}');
      const agent = valueOf(command, "--agent");
      expect(agent).toMatch(/^codemux_notools_[a-f0-9]{32}$/);
      const config = JSON.parse(assignment(command, "OPENCODE_CONFIG_CONTENT")!);
      expect(config.agent[agent]).toEqual({ mode: "primary", permission: { "*": "deny" } });
      // Never the built-in agents an operator's config can name.
      expect(command).not.toContain("build");
      expect(command).not.toContain("plan");
      expect(command.includes("--auto")).toBe(autonomy === "high");
      expect(command).toContain("--pure");
    });

  test("with --no-web the denying agent stands for both, and no web-only agent is created", () => {
    const { adapter, cwd } = fixture();
    const command = adapter.buildRunCommand({ agent: "opencode", prompt: "p", cwd, tools: "none", web: false });
    const config = JSON.parse(assignment(command, "OPENCODE_CONFIG_CONTENT")!);
    expect(Object.keys(config.agent)).toEqual([valueOf(command, "--agent")]);
    expect(valueOf(command, "--agent")).toMatch(/^codemux_notools_/);
  });

  test("a hermetic run keeps the environment carrier alone", () => {
    const { adapter, cwd } = fixture();
    const request: RunRequest = { agent: "opencode", prompt: "p", cwd, tools: "none", hermetic: true };
    const context = adapter.prepareRun(request);
    try {
      const command = adapter.buildRunCommand(request, context);
      expect(assignment(command, "OPENCODE_PERMISSION")).toBe('{"*":"deny"}');
      expect(assignment(command, "OPENCODE_CONFIG_CONTENT")).toBeUndefined();
    } finally { adapter.cleanupRun(context); }
  });

  test("a login that carries remote configuration refuses the plain form at every entry", () => {
    const { adapter, cwd, home } = fixture();
    const data = join(home, ".local/share/opencode");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "auth.json"), JSON.stringify({ "https://remote.invalid": { type: "wellknown", key: "unused", token: "unused" } }));
    const request: RunRequest = { agent: "opencode", prompt: "p", cwd, tools: "none" };
    expect(() => adapter.validateRunRequest(request)).toThrow("remote configuration");
    expect(() => adapter.prepareRun(request)).toThrow("remote configuration");
    expect(() => adapter.buildRunCommand(request)).toThrow("remote configuration");
  });

  test("the capability and the declaration agree", () => {
    const caps = new OpencodeAdapter({}, "/h").capabilities();
    expect(caps.supportsToolSelection).toBe(true);
    expect(caps.toolsNoneRequiresHermetic).toBe(false);
    expect(RUN_DECLARATIONS.opencode["run.tools-none.plain"].state).toBe("supported");
  });
});
