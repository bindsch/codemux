import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgyAdapter } from "../src/adapters/agy.js";
import {
  AGY_NO_WEB_AGENT, AGY_NO_WEB_REMOVED, AGY_NO_WEB_TOOLS, agyNoWebAgentFile, plantAgyNoWebAgent,
} from "../src/adapters/agy-no-web.js";
import { RUN_DECLARATIONS } from "../src/parity/declarations-run.js";
import { agentsSupporting } from "../src/parity/index.js";

// `--no-web` on agy 1.5.25: a custom main agent without the web tool. Live
// on 2026-12-11 (Linux), read from the conversation database: a default
// request declared the 15 tools below; a `--no-web` request declared the
// ten of AGY_NO_WEB_TOOLS; a subagent declared search_web again, which is
// why the subagent tools are left out.
const DEFAULT_TOOLS = ["read_file", "run_command", "manage_task", "update_steps", "send_message", "schedule", "invoke_subagent",
  "define_subagent", "manage_subagents", "write_file", "edit_file", "search_web", "run_workflow", "swarm", "ask_question"];

const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });

function homes() {
  mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
  const base = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/agy-no-web-")));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const operator = join(base, "operator"), home = join(base, "private");
  mkdirSync(join(operator, ".gemini", "config", "agents", "mine"), { recursive: true });
  writeFileSync(join(operator, ".gemini", "config", "mcp_config.json"), "{}");
  mkdirSync(join(home, ".gemini"), { recursive: true });
  return { operator, home };
}

describe("agy --no-web", () => {
  test("the cell is declared supported and the flag is accepted for agy", () => {
    expect(RUN_DECLARATIONS.agy["run.no-web"].state).toBe("supported");
    expect(agentsSupporting("run.no-web")).toContain("agy");
  });

  test("the agent's tool list is the default list without the web, subagent and swarm tools", () => {
    expect([...AGY_NO_WEB_TOOLS, ...AGY_NO_WEB_REMOVED].sort()).toEqual([...DEFAULT_TOOLS].sort());
    expect(AGY_NO_WEB_TOOLS).not.toContain("search_web");
    const file = agyNoWebAgentFile();
    expect(file).toStartWith(`---\nname: ${AGY_NO_WEB_AGENT}\n`);
    expect(file).toContain("mainAgent: true");
    expect(file).not.toContain("search_web");
    expect(file).not.toContain("subagent\n  -");
    for (const tool of AGY_NO_WEB_TOOLS) expect(file).toContain(`  - ${tool}\n`);
    expect(file).toEndWith("---\n");
  });

  test("the launch starts that agent, and an experiment keeps its own", () => {
    const adapter = new AgyAdapter({ HOME: "/nonexistent-home", PATH: "" });
    const command = adapter.buildRunCommand({ agent: "agy", prompt: "p", web: false, sandboxed: true });
    expect(command).toContain(`--agent=${AGY_NO_WEB_AGENT}`);
    expect(adapter.buildRunCommand({ agent: "agy", prompt: "p", sandboxed: true }).some((value) => value.startsWith("--agent"))).toBe(false);
  });

  test("an unsandboxed launch is refused: it owns no private home for the agent file", () => {
    const adapter = new AgyAdapter({ HOME: "/nonexistent-home", PATH: "" });
    expect(() => adapter.validateRunRequest({ agent: "agy", prompt: "p", web: false, autonomy: "high" })).toThrow("agy --no-web requires --sandbox");
  });

  test("planting replaces a shared config link by a directory of links and leaves the operator's files alone", () => {
    const { operator, home } = homes();
    // The share pass linked the whole config directory.
    symlinkSync(join(operator, ".gemini", "config"), join(home, ".gemini", "config"));
    const path = plantAgyNoWebAgent(home, operator);
    expect(path).toBe(join(home, ".gemini", "config", "agents", AGY_NO_WEB_AGENT, "agent.md"));
    expect(readFileSync(path, "utf8")).toBe(agyNoWebAgentFile());
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(home, ".gemini", "config")).isSymbolicLink()).toBe(false);
    expect(readlinkSync(join(home, ".gemini", "config", "mcp_config.json"))).toBe(join(operator, ".gemini", "config", "mcp_config.json"));
    expect(readlinkSync(join(home, ".gemini", "config", "agents", "mine"))).toBe(join(operator, ".gemini", "config", "agents", "mine"));
    expect(existsSync(join(operator, ".gemini", "config", "agents", AGY_NO_WEB_AGENT))).toBe(false);
  });

  test("a home that shares nothing gets the agent alone", () => {
    const { home } = homes();
    const path = plantAgyNoWebAgent(home, null);
    expect(readFileSync(path, "utf8")).toBe(agyNoWebAgentFile());
  });
});
