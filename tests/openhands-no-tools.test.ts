import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BaseAdapter } from "../src/adapters/base.js";
import * as adapters from "../src/adapters/index.js";
import { OpenHandsAdapter } from "../src/adapters/openhands.js";
import { getDefaultConfig } from "../src/config.js";
import {
  OPENHANDS_AGENT_SETTINGS, OPENHANDS_NO_TOOLS_REGEX, openhandsNoToolsAgentSettings, openhandsStreamAction,
  plantOpenhandsNoTools, removeOpenhandsNoTools,
} from "../src/openhands-agent-settings.js";
import { SESSION_AGENTS } from "../src/session/cli-agents.js";
import { resolveSessionRequest } from "../src/session/cli-request.js";
import type { RunRequest } from "../src/types.js";

// `--tools none` on OpenHands 1.16.0 (SDK 1.21.0): a hermetic launch plants
// agent_settings.json in its private persistence directory with no default
// tools and a tool filter that matches nothing. The file shape was checked
// against the installed SDK on 2026-12-09 (Agent.model_validate_json parses
// it, and both fields survive the CLI's environment override and run-time
// update); these tests pin what codemux writes and when.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });

const OVERRIDE = {
  CODEMUX_OPENHANDS_PROVIDER_BASE_URL: "https://api.example/v1",
  CODEMUX_OPENHANDS_PROVIDER_API_KEY: "synthetic-key",
  CODEMUX_OPENHANDS_PROVIDER_MODEL: "provider-model",
};

function fixture() {
  mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
  const base = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/openhands-no-tools-")));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home"), cwd = join(base, "work");
  mkdirSync(home); mkdirSync(cwd);
  const adapter = new OpenHandsAdapter({ HOME: home, PATH: "/usr/bin:/bin", ...OVERRIDE });
  const request: RunRequest = { agent: "openhands", prompt: "p", hermetic: true, sandboxed: true, tools: "none", cwd, autonomy: "read-only" };
  return { base, home, cwd, adapter, request };
}

describe("openhands tool removal", () => {
  test("the planted settings name no default tool and a filter that matches no tool name", () => {
    const settings = JSON.parse(openhandsNoToolsAgentSettings("m"));
    expect(settings).toEqual({ llm: { model: "m", usage_id: "agent" }, tools: [], include_default_tools: [], filter_tools_regex: "^$" });
    const pattern = new RegExp(OPENHANDS_NO_TOOLS_REGEX);
    for (const name of ["terminal", "file_editor", "task_tracker", "finish", "think", "playwright_browser_navigate"]) {
      expect(pattern.test(name)).toBe(false);
    }
  });

  test("the capability is declared for plain and hermetic runs", () => {
    const caps = new OpenHandsAdapter({}).capabilities();
    expect(caps.supportsToolSelection).toBe(true);
    expect(caps.toolsNoneRequiresHermetic).toBeUndefined();
    expect(caps.toolsNoneRequiresReadOnly).toBeUndefined();
  });

  test("a plain run and a hermetic run pass at every autonomy", () => {
    const { adapter, request } = fixture();
    expect(() => adapter.validateRunRequest({ ...request, hermetic: false })).not.toThrow();
    for (const autonomy of ["read-only", "low", "medium", "high"] as const) {
      expect(() => adapter.validateRunRequest({ ...request, autonomy })).not.toThrow();
    }
  });

  test("a hermetic run plants the file in the persistence directory its command pins, and cleanup removes it", () => {
    const { home, adapter, request } = fixture();
    const context = adapter.prepareRun(request);
    cleanup.push(() => adapter.cleanupRunSync(context));
    const persistence = join(context.openhandsHermeticHome!.home, ".openhands");
    const path = join(persistence, OPENHANDS_AGENT_SETTINGS);
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(JSON.parse(openhandsNoToolsAgentSettings("openai/provider-model")));
    const command = adapter.buildRunCommand({ ...request, model: "provider-model" }, context);
    expect(command).toContain(`OPENHANDS_PERSISTENCE_DIR=${persistence}`);
    expect(command).toContain("--override-with-envs");
    // Nothing is written into the operator's own persistence directory.
    expect(existsSync(join(home, ".openhands", OPENHANDS_AGENT_SETTINGS))).toBe(false);
    adapter.cleanupRunSync(context);
    expect(existsSync(persistence)).toBe(false);
  });

  test("a hermetic run with the default tools plants nothing, and a preview writes nothing", () => {
    const { adapter, request } = fixture();
    const context = adapter.prepareRun({ ...request, tools: "default" });
    cleanup.push(() => adapter.cleanupRunSync(context));
    expect(existsSync(join(context.openhandsHermeticHome!.home, ".openhands", OPENHANDS_AGENT_SETTINGS))).toBe(false);
    const preview = adapter.prepareRun(request, undefined, undefined, { printOnly: true });
    expect(existsSync(preview.openhandsHermeticHome!.home)).toBe(false);
  });

  test("an action in the event stream fails a tools-none run; a message-only stream does not", () => {
    const { adapter, request } = fixture();
    const message = JSON.stringify({ kind: "MessageEvent", source: "agent", llm_message: { role: "assistant", content: [{ type: "text", text: "OK" }] } });
    const action = JSON.stringify({ kind: "ActionEvent", source: "agent", tool_name: "terminal", action: { kind: "TerminalAction", command: "id" } });
    const finish = JSON.stringify({ kind: "ActionEvent", source: "agent", tool_name: "finish", action: { kind: "FinishAction", message: "done" } });
    expect(openhandsStreamAction(`${message}\n`)).toBeNull();
    expect(openhandsStreamAction(`not json ActionEvent\n${message}\n`)).toBeNull();
    expect(openhandsStreamAction(`${message}\n${action}\n`)).toBe("terminal");
    expect(openhandsStreamAction(`${finish}\n`)).toBe("finish");
    expect(openhandsStreamAction(`${JSON.stringify({ kind: "ActionEvent", action: { kind: "ThinkAction" } })}\n`)).toBe("ThinkAction");
    const run = (stdout: string, tools: RunRequest["tools"]) => adapter.processRunResult(
      { success: true, exitCode: 0, stdout, stderr: "", durationMs: 1 } as never, { ...request, tools });
    const clean = run(`${message}\n`, "none");
    expect(clean.success).toBe(true);
    const failed = run(`${message}\n${action}\n`, "none");
    expect(failed.success).toBe(false);
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr).toContain("openhands ran the action terminal in a --tools none run");
    // With the default tools an action is ordinary.
    expect(run(`${action}\n${message}\n`, "default").success).toBe(true);
  });

  test("a session turn replaces the file without writing through a link, and a default turn removes it", () => {
    const { base } = fixture();
    mkdirSync(join(base, "session-home"));
    const persistence = join(base, "session-home", ".openhands");
    const path = plantOpenhandsNoTools(persistence, "m");
    writeFileSync(path, "stale");
    plantOpenhandsNoTools(persistence, "m2");
    expect(JSON.parse(readFileSync(path, "utf8")).llm.model).toBe("m2");
    const outside = join(base, "outside.json");
    writeFileSync(outside, "untouched");
    rmSync(path);
    symlinkSync(outside, path);
    plantOpenhandsNoTools(persistence, "m3");
    expect(readFileSync(outside, "utf8")).toBe("untouched");
    expect(lstatSync(path).isSymbolicLink()).toBe(false);
    removeOpenhandsNoTools(persistence);
    expect(existsSync(path)).toBe(false);
    removeOpenhandsNoTools(persistence);
    mkdirSync(path);
    expect(() => plantOpenhandsNoTools(persistence, "m")).toThrow("cannot replace the directory");
  });

  test("the session CLI accepts --tools for openhands and carries it to the run-shaped request", () => {
    expect(SESSION_AGENTS.openhands?.tools).toBe(true);
    const { adapter, cwd } = fixture();
    const boundary = new Error("synthetic validation boundary");
    let seen: RunRequest | undefined;
    const construct = spyOn(adapters, "getAdapter").mockReturnValue(adapter);
    const validate = spyOn(BaseAdapter.prototype, "validateRunRequest").mockImplementation((value) => { seen = value; throw boundary; });
    try {
      expect(() => resolveSessionRequest({ agent: "openhands", tools: "none", hermetic: true, sandbox: true, cwd }, getDefaultConfig()))
        .toThrow(boundary.message);
      expect(seen).toMatchObject({ agent: "openhands", tools: "none", hermetic: true });
    } finally { validate.mockRestore(); construct.mockRestore(); }
  });
});
