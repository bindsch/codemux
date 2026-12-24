/** Review 22, security 2 and 3, and the uniform rule that followed.
 *
 * The Playwright server's `browser_run_code*` tools run caller-supplied
 * code in the server's own process. One rule holds for every harness and
 * every surface (src/playwright-code-tools.ts): at `read-only` and `low`
 * the server is attached without those tools, at `medium` and `high`
 * with them. Below `medium` the server command is codemux's MCP tool
 * filter in front of the server (src/playwright-code-filter.ts).
 *
 * This file builds each agent's launch on each surface (run, session
 * turn, TUI) at each level and reads what the launch would start: the
 * command line and every file written into a fresh home. No harness is
 * started. The filter itself is tested in mcp-tool-filter.test.ts. */
import { goosePlaywrightMcpServers } from "../src/session/goose-acp.js";
import { gooseCommandAsks } from "../src/session/goose-session.js";
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import type { ClineAdapter } from "../src/adapters/cline.js";
import type { GeminiAdapter } from "../src/adapters/gemini.js";
import type { KimiAdapter } from "../src/adapters/kimi.js";
import type { PiAdapter } from "../src/adapters/pi.js";
import { headlessSettings } from "../src/adapters/agy-settings.js";
import { AGY_PLAYWRIGHT_GRANT, agyPlaywrightDenies } from "../src/agy-playwright-mcp.js";
import { AiderPlaywrightTools, isPlaywrightCodeTool as aiderCodeTool } from "../src/aider-playwright.js";
import { prepareClineTuiLaunch } from "../src/cline-tui.js";
import { codexPlaywrightMcpOverrides } from "../src/codex-playwright-mcp.js";
import { writeCursorPlaywrightMcp } from "../src/cursor-mcp.js";
import { plantDroidPlaywrightMcp } from "../src/droid-mcp.js";
import { executableCheck } from "../src/executable-security.js";
import { prepareGeminiTuiLaunch } from "../src/gemini-tui.js";
import { prepareKimiPlaywright } from "../src/kimi-run-policy.js";
import { prepareKimiTuiLaunch } from "../src/kimi-tui-launch.js";
import { buildPlaywrightSandboxMcp, PLAYWRIGHT_MCP_AGENTS, PLAYWRIGHT_MCP_CODE_TOOLS } from "../src/mcp.js";
import { installPiMcpExtension, type PiMcpTool, type PiMcpTransport } from "../src/pi-mcp-extension.js";
import { preparePiTuiLaunch } from "../src/pi-launch.js";
import { filteredServerCommand, MCP_TOOL_FILTER_SCRIPT } from "../src/playwright-code-filter.js";
import { deniesPlaywrightCodeTools, isPlaywrightCodeTool, PLAYWRIGHT_CODE_TOOL_NAMES, PLAYWRIGHT_CODE_TOOL_PREFIX } from "../src/playwright-code-tools.js";
import type { RunContext } from "../src/run-context.js";
import { buildClaudeSessionCommand } from "../src/session/claude-session.js";
import { openClineSessionHome, prepareClineSessionSettings } from "../src/session/cline-settings.js";
import { buildCopilotSessionCommand } from "../src/session/copilot-session.js";
import { prepareGeminiSessionSettings } from "../src/session/gemini-settings.js";
import { GOOSE_DRIVER_PROFILE } from "../src/session/goose-driver.js";
import { buildOpenCodeTurnCommand } from "../src/session/opencode-command.js";
import { prepareOpenhandsSessionTurn } from "../src/session/openhands-turn.js";
import { buildQwenSessionCommand } from "../src/session/qwen-session.js";
import type { AgentId, AutonomyLevel, RunRequest } from "../src/types.js";
import { UsageRefusalError } from "../src/validation.js";

type Json = Record<string, any>;

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/fix/review22-playwright-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const binDir = join(root, "bin");
mkdirSync(binDir);
const BINARY = join(binDir, "playwright-mcp");
writeFileSync(BINARY, "#!/bin/sh\nexit 0\n");
chmodSync(BINARY, 0o755);
const fresh = (name: string): string => mkdtempSync(join(root, `${name}-`));
// Outside the repository: some adapters read the project files of the working directory and of every directory above it.
const cwd = realpathSync(mkdtempSync(join(tmpdir(), "review22-playwright-cwd-")));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

const LEVELS: readonly AutonomyLevel[] = ["read-only", "low", "medium", "high"];
const SESSION_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
/** The provider override some harnesses need for a hermetic launch. */
const provider = (agent: AgentId): Record<string, string> => {
  const upper = agent.toUpperCase();
  return { [`CODEMUX_${upper}_PROVIDER_BASE_URL`]: "https://synthetic.invalid/v1", [`CODEMUX_${upper}_PROVIDER_API_KEY`]: "synthetic", [`CODEMUX_${upper}_PROVIDER_MODEL`]: "synthetic-model" };
};
const NEEDS_PROVIDER: readonly AgentId[] = ["cline", "openhands", "droid", "zai"];
/** The agents whose server file lives in a private home: the option rides `--hermetic` there. */
const HERMETIC: readonly AgentId[] = ["openhands", "droid"];
const environment = (agent: AgentId, home: string): Record<string, string> =>
  ({ PATH: binDir, HOME: home, ZAI_API_KEY: "synthetic", ...(NEEDS_PROVIDER.includes(agent) ? provider(agent) : {}) });
const request = (agent: AgentId, autonomy: AutonomyLevel): RunRequest =>
  ({ agent, prompt: "p", cwd, sandboxed: true, enablePlaywrightMcp: true, autonomy, ...(HERMETIC.includes(agent) ? { hermetic: true } : {}) });

/** Every file under a directory, as one text. Files above 1 MiB are not settings. */
function filesText(directory: string): string {
  let text = "";
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) text += filesText(path);
    else if (entry.isFile() && statSync(path).size < 1024 * 1024) text += `${readFileSync(path, "utf8")}\n`;
  }
  return text;
}

/** What a launch would start as the Playwright server.
 * `filtered`: codemux's tool filter in front of the server.
 * `bare`: the server itself.
 * `absent`: the launch names no Playwright server.
 * `refused`: the launch is refused with a usage error (exit 64). */
type Verdict = "filtered" | "bare" | "absent" | { refused: string };

function verdictOf(text: string): Verdict {
  if (!text.includes(BINARY)) return "absent";
  return text.includes(MCP_TOOL_FILTER_SCRIPT) ? "filtered" : "bare";
}
function refusalOr(run: () => Verdict): Verdict {
  try { return run(); }
  catch (error) {
    if (error instanceof UsageRefusalError) return { refused: error.message };
    throw error;
  }
}
const expected = (level: AutonomyLevel): Verdict => level === "read-only" || level === "low" ? "filtered" : "bare";

function aider(level: AutonomyLevel): Verdict {
  const tools = new AiderPlaywrightTools({ cwd, autonomy: level, sandbox: {}, env: { PATH: binDir }, headless: true,
    socketDir: { path: "/nonexistent/cmx-pw-test", create: () => {}, finalize: () => {} } });
  return verdictOf(tools.serverWords().words.join("\n"));
}

/** A run: the adapter's own validation, preparation and command, in a fresh home. */
function run(agent: AgentId, level: AutonomyLevel): Verdict {
  if (agent === "aider") return aider(level);
  const home = fresh(`${agent}-run`);
  const adapter = getAdapter(agent, environment(agent, home));
  return refusalOr(() => {
    adapter.validateRunRequest(request(agent, level));
    const context = adapter.prepareRun(request(agent, level), undefined, {}, {});
    try { return verdictOf(`${adapter.buildRunCommand(request(agent, level), context).join("\n")}\n${filesText(home)}`); }
    finally { adapter.cleanupRunSync(context); }
  });
}

/** A TUI launch: the adapter's TUI validation, then the builder `codemux tui` uses for the agent. */
function tui(agent: AgentId, level: AutonomyLevel): Verdict {
  const home = fresh(`${agent}-tui`);
  const adapter = getAdapter(agent, environment(agent, home));
  const input = { cwd, autonomy: level, enablePlaywrightMcp: true, sandboxed: true };
  return refusalOr(() => {
    // Gemini's launch helper runs its own validation (src/tui-command.ts does the same).
    if (agent !== "gemini") adapter.validateTuiRequest(undefined, cwd, level, undefined, undefined, true);
    if (agent === "gemini" || agent === "pi" || agent === "cline" || agent === "kimi") {
      const launch = agent === "gemini" ? prepareGeminiTuiLaunch(adapter as GeminiAdapter, input)
        : agent === "pi" ? preparePiTuiLaunch(adapter as PiAdapter, input)
          : agent === "cline" ? prepareClineTuiLaunch(adapter as ClineAdapter, input, {})
            : prepareKimiTuiLaunch(adapter as KimiAdapter, input);
      try { return verdictOf(`${launch.command.join("\n")}\n${filesText(home)}`); }
      finally { launch.cleanup(); }
    }
    return verdictOf(adapter.buildTuiCommand(undefined, level, undefined, true, true, cwd, []).join("\n"));
  });
}

/** A session turn: the builder the session path uses for the agent, given the session's level. */
function session(agent: AgentId, level: AutonomyLevel): Verdict {
  const home = fresh(`${agent}-session`);
  const check = executableCheck(BINARY)!;
  switch (agent) {
    case "claude": case "zai":
      return verdictOf(buildClaudeSessionCommand({ agent, autonomy: level, sandboxed: true, enablePlaywrightMcp: true, pathEnv: binDir, cwd }).argv.join("\n"));
    case "copilot":
      return verdictOf(buildCopilotSessionCommand({ autonomy: level, sessionId: SESSION_ID, firstTurn: true, prompt: "p", playwrightMcp: true, sandboxed: true, cwd, pathEnv: binDir }).join("\n"));
    case "qwen":
      return verdictOf(buildQwenSessionCommand({ sessionId: SESSION_ID, firstTurn: true, autonomy: level, playwrightMcp: true, playwrightMcpPath: BINARY }).join("\n"));
    case "opencode":
      return verdictOf(buildOpenCodeTurnCommand({ autonomy: level, playwrightMcp: true, sandboxed: true, pathEnv: binDir, cwd, preview: true }).join("\n"));
    case "goose": {
      // The Goose turn command resolves the binary through the process PATH.
      const saved = process.env.PATH;
      process.env.PATH = binDir;
      // A low turn runs over ACP (acp-ask-mode.ts): the server is the `mcpServers` entry of the request that opens the session.
      try {
        const turn = GOOSE_DRIVER_PROFILE.buildTurnCommand({ text: "p", sessionId: null, firstTurn: true, hermeticHome: null, autonomy: level, playwrightMcp: true });
        return verdictOf([...turn, ...(gooseCommandAsks(turn) ? goosePlaywrightMcpServers({ playwrightMcp: true, autonomy: level, cwd }).flatMap((server) => [server["command"] as string, ...(server["args"] as string[])]) : [])].join("\n"));
      }
      finally { process.env.PATH = saved; }
    }
    case "codex":
      return verdictOf(codexPlaywrightMcpOverrides(true, { enabled: true, pathEnv: binDir, forbiddenRoot: cwd, autonomy: level }).overrides.join("\n"));
    case "kimi": {
      const kimiHome = join(home, ".kimi-code");
      mkdirSync(kimiHome, { mode: 0o700 });
      prepareKimiPlaywright({ agent: "kimi", prompt: "p", sandboxed: true, enablePlaywrightMcp: true, autonomy: level },
        { kimiHermeticHome: { kimiHome } } as unknown as RunContext, { pathEnv: binDir, forbiddenRoot: cwd });
      return verdictOf(filesText(home));
    }
    case "gemini":
      mkdirSync(join(home, ".gemini"));
      prepareGeminiSessionSettings({ request: request("gemini", level), prepared: { playwrightMcpCheck: check }, privateHome: home, override: null });
      return verdictOf(filesText(home));
    case "cline": {
      const privateHome = openClineSessionHome(home);
      const context = prepareClineSessionSettings({ request: { ...request("cline", level), hermetic: true }, prepared: { playwrightMcpCheck: check }, privateHome, environment: provider("cline") });
      try { return verdictOf(filesText(home)); }
      finally { context.clineConfig?.finalize(); }
    }
    case "droid":
      plantDroidPlaywrightMcp(home, { pathEnv: binDir, forbiddenRoot: cwd, autonomy: level });
      return verdictOf(filesText(home));
    case "openhands":
      prepareOpenhandsSessionTurn({ home, tools: undefined, model: "synthetic-model", playwright: { pathEnv: binDir, forbiddenRoot: cwd, autonomy: level } });
      return verdictOf(filesText(home));
    case "cursor": {
      const written = writeCursorPlaywrightMcp(join(home, ".cursor"), { pathEnv: binDir, forbiddenRoot: cwd, cwd, enterprisePath: join(home, "no-enterprise.json"), autonomy: level });
      try { return verdictOf(filesText(home)); }
      finally { written.finalize(); }
    }
    case "aider": return aider(level);
    // A Pi or Antigravity session turn prepares its launch through the adapter's run preparation.
    case "pi": case "agy": return run(agent, level);
  }
}

/** The launches that are refused, for a reason that is not the code
 * tools. Everything not listed attaches the server by the rule. */
const REFUSED: Record<"run" | "tui", Partial<Record<AgentId, { levels: readonly AutonomyLevel[]; why: RegExp }>>> = {
  run: {
    // A headless Cursor run rejects every MCP call that needs an approval, whatever the tool.
    cursor: { levels: ["read-only", "low", "medium"], why: /requires --auto high: a headless Cursor run rejects every MCP tool call/ },
  },
  tui: {},
};

test("one list names the code-execution tools, and one function states the rule", () => {
  expect(PLAYWRIGHT_CODE_TOOL_PREFIX).toBe("browser_run_code");
  expect([...PLAYWRIGHT_CODE_TOOL_NAMES]).toEqual(["browser_run_code_unsafe", "browser_run_code"]);
  for (const name of PLAYWRIGHT_CODE_TOOL_NAMES) expect(isPlaywrightCodeTool(name)).toBe(true);
  expect(isPlaywrightCodeTool("browser_navigate")).toBe(false);
  expect(aiderCodeTool).toBe(isPlaywrightCodeTool);
  expect(PLAYWRIGHT_MCP_CODE_TOOLS).toEqual(["mcp__playwright__browser_run_code*", "mcp__playwright__browser_run_code_unsafe", "mcp__playwright__browser_run_code"]);
  expect([undefined, "read-only", "low", "medium", "high"].map((level) => deniesPlaywrightCodeTools(level as AutonomyLevel | undefined))).toEqual([true, true, true, false, false]);
});

describe.each([...PLAYWRIGHT_MCP_AGENTS])("%s", (agent) => {
  test.each([...LEVELS])("run at %s", (level) => {
    const verdict = run(agent, level);
    const refused = REFUSED.run[agent];
    if (refused?.levels.includes(level)) {
      expect(verdict).toHaveProperty("refused");
      expect((verdict as { refused: string }).refused).toMatch(refused.why);
    } else expect([agent, level, verdict]).toEqual([agent, level, expected(level)]);
  });

  test.each([...LEVELS])("session turn at %s", (level) => {
    expect([agent, level, session(agent, level)]).toEqual([agent, level, expected(level)]);
  });

  test("TUI at every level", () => {
    const verdicts = LEVELS.map((level) => tui(agent, level));
    if (verdicts.every((verdict) => typeof verdict === "object")) {
      // The agent's TUI does not take the option at any level: one refusal, the same at every level, and not about the code tools.
      const messages = new Set(verdicts.map((verdict) => (verdict as { refused: string }).refused));
      expect([agent, [...messages].length]).toEqual([agent, 1]);
      expect([...messages][0]).toContain("playwright");
      expect([...messages][0]).not.toMatch(/browser_run_code|code-execution/);
      return;
    }
    // The Qwen TUI accepts the option and attaches no server at any level
    // (a gap of its own, outside this rule): no code tool is offered there.
    expect([agent, verdicts]).toEqual([agent, agent === "qwen" ? LEVELS.map(() => "absent") : LEVELS.map(expected)]);
  });
});

test("the agents whose TUI does not take the option", () => {
  const refusing = PLAYWRIGHT_MCP_AGENTS.filter((agent) => LEVELS.every((level) => typeof tui(agent, level) === "object"));
  expect([...refusing].sort()).toEqual(["agy", "aider", "cursor", "droid", "openhands"]);
});

test("no launch is refused for the lack of a per-tool setting", () => {
  for (const agent of ["goose", "cline", "droid"] as const) {
    for (const level of ["read-only", "low"] as const) expect([agent, level, run(agent, level)]).toEqual([agent, level, "filtered"]);
  }
});

describe("every call of a carrier passes the launch's level", () => {
  // A call that states no level gets the filter, which is safe and wrong
  // at medium and high. Each call in src either names `autonomy` or hands
  // over the run request, which holds it.
  const CARRIERS = ["buildPlaywrightSandboxMcp", "buildGoosePlaywrightExtension", "codexPlaywrightMcpOverrides", "buildCopilotPlaywrightMcp",
    "geminiPlaywrightSettings", "opencodePlaywrightConfig", "plantOpenhandsPlaywrightMcp", "plantDroidPlaywrightMcp", "plantAgyPlaywrightMcpConfig",
    "prepareKimiPlaywright", "preparePiPlaywright", "writeCursorPlaywrightMcp", "playwrightServerCommand"];
  const sources = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? sources(join(directory, entry.name)) : entry.name.endsWith(".ts") ? [join(directory, entry.name)] : []);
  /** The text of a call's argument list, from its opening parenthesis to the matching one. */
  const argumentsAt = (text: string, open: number): string => {
    let depth = 0;
    for (let index = open; index < text.length; index++) {
      if (text[index] === "(") depth++;
      else if (text[index] === ")" && --depth === 0) return text.slice(open + 1, index);
    }
    throw new Error("unbalanced call");
  };

  test("in every source file", () => {
    const missing: string[] = [];
    let calls = 0;
    for (const file of sources(join(import.meta.dir, "../src"))) {
      const text = readFileSync(file, "utf8");
      for (const carrier of CARRIERS) {
        for (const match of text.matchAll(new RegExp(`(?<![\\w.])${carrier}\\(`, "g"))) {
          const before = text.slice(Math.max(0, match.index - 40), match.index);
          if (/function\s+$/.test(before)) continue;
          calls++;
          const args = argumentsAt(text, match.index + carrier.length);
          if (!/\bautonomy\b/.test(args) && !/^\s*request\s*,/.test(args) && !/\.\.\.input\.playwright\b/.test(args) && !/^sandboxed, (options|\{\s*\.\.\.options,)/.test(args.trim())) {
            missing.push(`${file.slice(file.indexOf("/src/") + 1)}: ${carrier}(${args.replace(/\s+/g, " ").slice(0, 80)})`);
          }
        }
      }
    }
    expect(missing).toEqual([]);
    expect(calls).toBeGreaterThan(30);
  });
});

describe("the second layer some harnesses keep below medium", () => {
  test("the shared server entry: the filter by level, `excludeTools` only when asked", () => {
    const entry = (autonomy: AutonomyLevel | undefined, excludeCodeTools?: boolean): Json => (JSON.parse(buildPlaywrightSandboxMcp(true, { enabled: true, pathEnv: binDir, forbiddenRoot: cwd, autonomy,
      ...(excludeCodeTools === undefined ? {} : { excludeCodeTools }) }).args[1]!) as Json).mcpServers.playwright;
    expect(entry("high")).toEqual({ command: BINARY, args: [] });
    expect(entry("medium", true)).toEqual({ command: BINARY, args: [], excludeTools: [...PLAYWRIGHT_CODE_TOOL_NAMES] });
    for (const level of ["read-only", "low", undefined] as const) {
      const built = entry(level);
      expect(filteredServerCommand([built.command, ...built.args])).toEqual([BINARY]);
      expect(built).not.toHaveProperty("excludeTools");
    }
  });

  test("Claude and Z.AI deny the tools by rule as well", () => {
    for (const agent of ["claude", "zai"] as const) {
      const denied = (level: AutonomyLevel): string[] => {
        const cmd = getAdapter(agent, environment(agent, fresh(agent))).buildRunCommand(request(agent, level));
        return cmd.filter((token) => PLAYWRIGHT_MCP_CODE_TOOLS.includes(token));
      };
      expect(denied("low")).toEqual([...PLAYWRIGHT_MCP_CODE_TOOLS]);
      expect(denied("high")).toEqual([]);
    }
  });

  test("Antigravity's private settings deny the code tools beside the server grant, and keep the operator's rules", () => {
    const path = join(fresh("agy-settings"), "settings.json");
    writeFileSync(path, JSON.stringify({ model: "saved", permissions: { allow: ["read_url(example.com)"], deny: ["command(rm)"] } }));
    for (const autonomy of ["read-only", "low"] as const) {
      expect(JSON.parse(headlessSettings(path, [AGY_PLAYWRIGHT_GRANT], agyPlaywrightDenies(autonomy)))).toEqual({ model: "saved", permissions: {
        allow: ["read_url(example.com)", "mcp(playwright/*)"],
        deny: ["command(rm)", "mcp(playwright/browser_run_code*)", "mcp(playwright/browser_run_code_unsafe)", "mcp(playwright/browser_run_code)"] } });
    }
    expect(JSON.parse(headlessSettings(path, ["command(*)", AGY_PLAYWRIGHT_GRANT], agyPlaywrightDenies("medium"))).permissions).toEqual(
      { allow: ["read_url(example.com)", "command(*)", "mcp(playwright/*)"], deny: ["command(rm)"] });
    writeFileSync(path, JSON.stringify({ permissions: { deny: "all" } }));
    expect(() => headlessSettings(path, [AGY_PLAYWRIGHT_GRANT], agyPlaywrightDenies("low"))).toThrow("invalid agy settings permissions.deny");
  });

  test("Pi's extension does not register a tool whose name has an omitted prefix", async () => {
    const tools = [{ name: "browser_navigate", inputSchema: { type: "object", properties: {} } },
      ...PLAYWRIGHT_CODE_TOOL_NAMES.map((name) => ({ name, inputSchema: { type: "object", properties: {} } }))];
    const transport = (): PiMcpTransport => ({
      request: async (method) => method === "tools/list" ? { tools } : method === "tools/call" ? { content: [] } : {},
      notify: async () => {}, close: async () => {},
    });
    const registered = async (omitToolPrefixes?: readonly string[]): Promise<string[]> => {
      const seen: PiMcpTool[] = [];
      await installPiMcpExtension({ registerTool: (tool) => { seen.push(tool); }, on: () => {}, getActiveTools: () => [], setActiveTools: () => {} },
        transport(), { name: "playwright", exclusive: false, ...(omitToolPrefixes === undefined ? {} : { omitToolPrefixes }), record: () => {} });
      return seen.map((tool) => tool.name);
    };
    expect(await registered([PLAYWRIGHT_CODE_TOOL_PREFIX])).toEqual(["mcp__playwright__browser_navigate"]);
    expect(await registered()).toEqual(["mcp__playwright__browser_navigate", "mcp__playwright__browser_run_code_unsafe", "mcp__playwright__browser_run_code"]);
  });
});
