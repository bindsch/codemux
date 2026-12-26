import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OpenHandsAdapter } from "../src/adapters/openhands.js";
import { OPENHANDS_AGENT_SETTINGS } from "../src/openhands-agent-settings.js";
import {
  assertNoOpenhandsProjectSkillDirs, openhandsRunAgentSettings, readOpenhandsStoredAgent,
} from "../src/openhands-plain-settings.js";
import { openhandsPublicSkillsCache } from "../src/openhands-skills.js";
import { RUN_DECLARATIONS } from "../src/parity/declarations-run.js";
import { TUI_DECLARATIONS } from "../src/parity/declarations-tui.js";
import { resolveSessionRequest } from "../src/session/cli-request.js";
import { withHarnessInstalled } from "./helpers/harness-installed.js";
import { getDefaultConfig } from "../src/config.js";
import type { RunRequest } from "../src/types.js";

// A plain openhands run with `--tools none` or `--effort` (OpenHands 1.16.0,
// SDK 1.21.0): a private persistence directory built from the operator's.
// Its settings file is the operator's, API key included, mode 0600, and the
// key is never exported: terminal tools inherit the CLI's environment
// (review round 9, O1). Live on 2026-12-11 (Linux), with the earlier
// carrier that exported the key: requests with no tools and
// reasoning_effort low. The two agent fields are unchanged since.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });

const KEY = "synthetic-stored-key";
const STORED = {
  llm: { model: "vendor/model", api_key: KEY, base_url: "https://api.example/v1", usage_id: "agent" },
  condenser: { llm: { model: "vendor/model", api_key: KEY, usage_id: "condenser" }, kind: "LLMSummarizingCondenser" },
  tools: [{ name: "terminal" }],
};

function fixture(stored: unknown = STORED, environment: Record<string, string> = {}) {
  mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
  const base = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/openhands-plain-")));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home"), cwd = join(base, "work"), persistence = join(home, ".openhands");
  mkdirSync(persistence, { recursive: true }); mkdirSync(cwd);
  if (stored !== null) writeFileSync(join(persistence, OPENHANDS_AGENT_SETTINGS), JSON.stringify(stored), { mode: 0o600 });
  writeFileSync(join(persistence, "mcp.json"), "{}");
  for (const name of ["cache", "skills", "conversations"]) mkdirSync(join(persistence, name));
  const adapter = new OpenHandsAdapter({ HOME: home, PATH: "/usr/bin:/bin", ...environment });
  const request: RunRequest = { agent: "openhands", prompt: "p", sandboxed: true, cwd, autonomy: "high" };
  return { base, home, cwd, persistence, adapter, request };
}

function filesHolding(root: string, needle: string): string[] {
  const found: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && readFileSync(path, "utf8").includes(needle)) found.push(path);
    }
  };
  walk(root);
  return found;
}

describe("openhands plain run settings", () => {
  test("the cells are declared supported and the capability no longer needs a hermetic run", () => {
    for (const cell of ["run.tools-none.plain", "run.effort", "run.effort.none-native"] as const) {
      expect(RUN_DECLARATIONS.openhands[cell].state).toBe("supported");
    }
    const caps = new OpenHandsAdapter({}).capabilities();
    expect(caps.toolsNoneRequiresHermetic).toBeUndefined();
    expect(caps.effortLevels).toEqual(["none", "low", "medium", "high", "xhigh"]);
    expect(new OpenHandsAdapter({}).supportsTuiEffort()).toBe(true);
    expect(TUI_DECLARATIONS.openhands["tui.effort"].state).toBe("supported");
  });

  test("the private settings keep the operator's agent and add the run's fields; an override run drops the stored secrets", () => {
    const kept = JSON.parse(openhandsRunAgentSettings(structuredClone(STORED), "ignored", { effort: "low" }));
    expect(kept).toEqual({ ...STORED, llm: { ...STORED.llm, reasoning_effort: "low" },
      condenser: { ...STORED.condenser, llm: { ...STORED.condenser.llm, reasoning_effort: "low" } } });
    const aws = { llm: { model: "bedrock/m", aws_access_key_id: "a", aws_secret_access_key: "s", aws_session_token: "t", api_key: KEY } };
    expect(JSON.parse(openhandsRunAgentSettings(aws, "ignored", { effort: "low" }, true))).toEqual({ llm: { model: "bedrock/m", reasoning_effort: "low" } });
    const settings = JSON.parse(openhandsRunAgentSettings(structuredClone(STORED), "ignored", { noTools: true, effort: "low" }, true));
    expect(settings.llm).toEqual({ model: "vendor/model", base_url: "https://api.example/v1", usage_id: "agent", reasoning_effort: "low" });
    expect(settings.condenser.llm).toEqual({ model: "vendor/model", usage_id: "condenser", reasoning_effort: "low" });
    expect(settings.include_default_tools).toEqual([]);
    expect(settings.filter_tools_regex).toBe("^$");
    expect(settings.tools).toEqual([]);
    // Without a stored agent the file is a placeholder the override replaces.
    expect(JSON.parse(openhandsRunAgentSettings(null, "openai/m", { effort: "none" })))
      .toEqual({ llm: { model: "openai/m", usage_id: "agent", reasoning_effort: "none" } });
  });

  test("a plain --tools none run gets a private home, no skill source, and the key in its 0600 file, never the environment", () => {
    const { home, persistence, adapter, request } = fixture();
    const run: RunRequest = { ...request, tools: "none", effort: "low" };
    adapter.validateRunRequest(run);
    const context = adapter.prepareRun(run);
    cleanup.push(() => adapter.cleanupRunSync(context));
    const own = context.openhandsPlainPersistence!;
    expect(own.home).toBeDefined();
    expect(own.dir).toBe(join(own.home!, ".openhands"));
    expect(lstatSync(join(own.dir, OPENHANDS_AGENT_SETTINGS)).mode & 0o777).toBe(0o600);
    // The operator's other entries are links; skill sources are not linked.
    expect(readlinkSync(join(own.dir, "mcp.json"))).toBe(join(persistence, "mcp.json"));
    expect(lstatSync(join(own.dir, "cache")).isSymbolicLink()).toBe(false);
    expect(existsSync(join(own.dir, "skills"))).toBe(false);
    expect(readFileSync(join(openhandsPublicSkillsCache(own.home!), ".git"), "utf8")).toContain("codemux-no-public-skills");
    // The key is in the operator's file and the run's private file, and not in the environment.
    expect(lstatSync(own.home!).mode & 0o777).toBe(0o700);
    expect(lstatSync(own.dir).mode & 0o777).toBe(0o700);
    expect(filesHolding(home, KEY).sort()).toEqual([join(persistence, OPENHANDS_AGENT_SETTINGS), join(own.dir, OPENHANDS_AGENT_SETTINGS)].sort());
    expect(adapter.getRunEnv(run)).toEqual({});
    const command = adapter.buildRunCommand(run, context);
    expect(command.slice(0, 5)).toEqual(["env", `HOME=${own.home}`,
      `OPENHANDS_PERSISTENCE_DIR=${own.dir}`, `OPENHANDS_CONVERSATIONS_DIR=${join(persistence, "conversations")}`, "openhands"]);
    // Without the flag an exported LLM_* value stays ignored, as on a run without the option.
    expect(command).not.toContain("--override-with-envs");
    expect(command.join("\n")).not.toContain(KEY);
    adapter.cleanupRunSync(context);
    expect(existsSync(own.home!)).toBe(false);
    expect(filesHolding(home, KEY)).toEqual([join(persistence, OPENHANDS_AGENT_SETTINGS)]);
    expect(JSON.parse(readFileSync(join(persistence, OPENHANDS_AGENT_SETTINGS), "utf8"))).toEqual(STORED);
  });

  test("an effort-only run keeps HOME and the operator's skill sources", () => {
    const { persistence, adapter, request } = fixture();
    const run: RunRequest = { ...request, effort: "none" };
    const context = adapter.prepareRun(run);
    cleanup.push(() => adapter.cleanupRunSync(context));
    const own = context.openhandsPlainPersistence!;
    expect(own.home).toBeUndefined();
    expect(readlinkSync(join(own.dir, "skills"))).toBe(join(persistence, "skills"));
    const settings = JSON.parse(readFileSync(join(own.dir, OPENHANDS_AGENT_SETTINGS), "utf8"));
    expect(settings.llm.reasoning_effort).toBe("none");
    expect(settings.llm.api_key).toBe(KEY);
    expect(settings.filter_tools_regex).toBeUndefined();
    expect(adapter.buildRunCommand(run, context).some((value) => value.startsWith("HOME="))).toBe(false);
    // With --model the flag carries LLM_MODEL alone, as on a run without --effort.
    const named: RunRequest = { ...run, model: "vendor/other" };
    expect(adapter.getRunEnv(named)).toEqual({ LLM_MODEL: "vendor/other" });
    expect(adapter.buildRunCommand(named, context)).toContain("--override-with-envs");
  });

  test("a run without either option is unchanged, and a hermetic run plants the effort in its own home", () => {
    const { adapter, request } = fixture();
    const plain = adapter.prepareRun(request);
    cleanup.push(() => adapter.cleanupRunSync(plain));
    expect(plain.openhandsPlainPersistence).toBeUndefined();
    expect(adapter.buildRunCommand(request, plain)[0]).toBe("openhands");
    const override = { CODEMUX_OPENHANDS_PROVIDER_BASE_URL: "https://api.example/v1", CODEMUX_OPENHANDS_PROVIDER_API_KEY: "synthetic-key",
      CODEMUX_OPENHANDS_PROVIDER_MODEL: "provider-model" };
    const second = fixture(null, override);
    const hermetic: RunRequest = { ...second.request, hermetic: true, effort: "high" };
    const context = second.adapter.prepareRun(hermetic);
    cleanup.push(() => second.adapter.cleanupRunSync(context));
    const planted = JSON.parse(readFileSync(join(context.openhandsHermeticHome!.home, ".openhands", OPENHANDS_AGENT_SETTINGS), "utf8"));
    expect(planted).toEqual({ llm: { model: "openai/provider-model", usage_id: "agent", reasoning_effort: "high" } });
  });

  test("carries what the environment could not, and refuses a missing agent and a tree with project skills", () => {
    // AWS credentials and a condenser key of its own ride the file; the environment carrier refused both.
    const mixed = { llm: { model: "bedrock/m", api_key: "a", aws_secret_access_key: "s" }, condenser: { llm: { model: "m", api_key: "b" } } };
    const carried = fixture(mixed);
    const carriedContext = carried.adapter.prepareRun({ ...carried.request, effort: "low" });
    cleanup.push(() => carried.adapter.cleanupRunSync(carriedContext));
    const planted = JSON.parse(readFileSync(join(carriedContext.openhandsPlainPersistence!.dir, OPENHANDS_AGENT_SETTINGS), "utf8"));
    expect(planted.llm).toEqual({ ...mixed.llm, reasoning_effort: "low" });
    expect(planted.condenser.llm.api_key).toBe("b");
    const empty = fixture(null);
    expect(readOpenhandsStoredAgent(empty.persistence)).toBeNull();
    expect(() => empty.adapter.prepareRun({ ...empty.request, tools: "none" })).toThrow("need stored settings or a provider override");
    const { cwd, adapter, request } = fixture();
    mkdirSync(join(cwd, ".git"));
    mkdirSync(join(cwd, ".agents", "skills"), { recursive: true });
    expect(() => assertNoOpenhandsProjectSkillDirs(cwd)).toThrow("invoke_skill");
    expect(() => adapter.validateRunRequest({ ...request, tools: "none" })).toThrow("project skills");
    expect(() => adapter.validateRunRequest({ ...request, effort: "low" })).not.toThrow();
  });

  test("a session accepts an effort value: a plain turn rides the run's private directory (tests/session-effort.test.ts)", () => {
    const { cwd } = fixture();
    expect(withHarnessInstalled(() => resolveSessionRequest({ agent: "openhands", sandbox: true, auto: "high", cwd, effort: "low" }, getDefaultConfig())).effort).toBe("low");
  });

  // Live on 2026-12-11: `check --tui -a openhands -s --auto high --effort low`
  // (provider override on the stand-in provider) answered the probe, and its
  // request carried reasoning_effort low.
  test("a TUI launch carries the level and the stored agent in a private directory, and exports no key", () => {
    const { home, persistence, adapter } = fixture();
    expect(adapter.prepareTuiEnvironment(undefined, "high").env).toEqual({});
    expect(adapter.buildTuiCommand(undefined, "high")).not.toContain("--override-with-envs");
    const prepared = adapter.prepareTuiEnvironment(undefined, "high", "low", true);
    cleanup.push(prepared.finalize);
    const dir = prepared.env.OPENHANDS_PERSISTENCE_DIR!;
    expect(dir.startsWith(join(persistence, ".codemux-run"))).toBe(true);
    expect(prepared.env).toEqual({ OPENHANDS_PERSISTENCE_DIR: dir, OPENHANDS_CONVERSATIONS_DIR: join(persistence, "conversations") });
    const settings = JSON.parse(readFileSync(join(dir, OPENHANDS_AGENT_SETTINGS), "utf8"));
    expect(settings).toEqual({ ...STORED, llm: { ...STORED.llm, reasoning_effort: "low" },
      condenser: { ...STORED.condenser, llm: { ...STORED.condenser.llm, reasoning_effort: "low" } } });
    expect(lstatSync(join(dir, OPENHANDS_AGENT_SETTINGS)).mode & 0o777).toBe(0o600);
    expect(adapter.buildTuiCommand(undefined, "high", "low")).not.toContain("--override-with-envs");
    expect(adapter.buildTuiCommand("vendor/other", "high", "low")).toContain("--override-with-envs");
    prepared.finalize();
    expect(existsSync(dir)).toBe(false);
    expect(filesHolding(home, KEY)).toEqual([join(persistence, OPENHANDS_AGENT_SETTINGS)]);
    // A preview creates nothing; a launch without stored settings or an override is refused.
    const preview = adapter.prepareTuiEnvironment(undefined, "high", "none", true, [], true);
    expect(existsSync(preview.env.OPENHANDS_PERSISTENCE_DIR!)).toBe(false);
    expect(() => fixture(null).adapter.prepareTuiEnvironment(undefined, "high", "low")).toThrow("openhands --effort needs stored settings or a provider override");
  });

  test("with a provider override the TUI's key, endpoint and model stay the override's", () => {
    const { adapter } = fixture(null, { CODEMUX_OPENHANDS_PROVIDER_BASE_URL: "https://provider.invalid/v1",
      CODEMUX_OPENHANDS_PROVIDER_API_KEY: "synthetic-key", CODEMUX_OPENHANDS_PROVIDER_MODEL: "provider-model" });
    const prepared = adapter.prepareTuiEnvironment(undefined, "high", "high", true);
    cleanup.push(prepared.finalize);
    expect(prepared.env.LLM_API_KEY).toBe("synthetic-key");
    expect(prepared.env.LLM_BASE_URL).toBe("https://provider.invalid/v1");
    const settings = JSON.parse(readFileSync(join(prepared.env.OPENHANDS_PERSISTENCE_DIR!, OPENHANDS_AGENT_SETTINGS), "utf8"));
    expect(settings.llm.reasoning_effort).toBe("high");
    // With stored settings too, the override's key is the one in the environment and the file omits the stored one.
    const both = fixture(STORED, { CODEMUX_OPENHANDS_PROVIDER_BASE_URL: "https://provider.invalid/v1",
      CODEMUX_OPENHANDS_PROVIDER_API_KEY: "synthetic-key", CODEMUX_OPENHANDS_PROVIDER_MODEL: "provider-model" });
    const run: RunRequest = { ...both.request, effort: "low" };
    const context = both.adapter.prepareRun(run);
    cleanup.push(() => both.adapter.cleanupRunSync(context));
    expect(both.adapter.getRunEnv(run).LLM_API_KEY).toBe("synthetic-key");
    expect(filesHolding(both.home, KEY)).toEqual([join(both.persistence, OPENHANDS_AGENT_SETTINGS)]);
  });
});
