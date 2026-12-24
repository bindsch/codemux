import { afterEach, describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OpenHandsAdapter } from "../src/adapters/openhands.js";
import { createHermeticCheckPlan } from "../src/check-hermetic-plan.js";
import { ExperimentFailure } from "../src/experiment-records.js";
import { GEMINI_CHAINED_MODELS, geminiSettingsWithEffort } from "../src/gemini-settings.js";
import { OPENHANDS_AGENT_SETTINGS } from "../src/openhands-agent-settings.js";
import { OPENHANDS_EXPERIMENT_PREFIX, OPENHANDS_EXPERIMENT_SCHEMA, openhandsRebuiltParameters } from "../src/openhands-experiment-run.js";
import type { RunRequest } from "../src/types.js";

// Review round 9, group O: OpenHands key carriage (O1), the experiment
// check's control home (O2), the schema rebuild's stated limits (O3),
// Gemini effort on a provider model named gemini-* (O4), and the documents
// (O5 is pinned in tests/openhands-review3.test.ts; O6 and O7 here).
const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });

const KEY = "synthetic-stored-key";
const STORED = { llm: { model: "vendor/model", api_key: KEY, usage_id: "agent" }, tools: [{ name: "terminal" }] };
const read = (path: string): string => readFileSync(join(import.meta.dir, "..", path), "utf8");

function fixture(stored: unknown, environment: Record<string, string> = {}) {
  mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
  const base = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review9-o-")));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home"), cwd = join(base, "work"), persistence = join(home, ".openhands");
  mkdirSync(persistence, { recursive: true }); mkdirSync(cwd);
  if (stored !== null) writeFileSync(join(persistence, OPENHANDS_AGENT_SETTINGS), JSON.stringify(stored), { mode: 0o600 });
  const adapter = new OpenHandsAdapter({ HOME: home, PATH: "/usr/bin:/bin", ...environment });
  const request: RunRequest = { agent: "openhands", prompt: "p", sandboxed: true, cwd, autonomy: "high" };
  return { base, home, cwd, persistence, adapter, request };
}

describe("O1: the operator's stored key never enters the environment of a run that keeps its terminal tools", () => {
  test("a plain --effort run exports no key and carries it in a 0600 file of a 0700 directory", () => {
    const { adapter, request } = fixture(STORED);
    const run: RunRequest = { ...request, effort: "low" };
    const context = adapter.prepareRun(run);
    cleanup.push(() => adapter.cleanupRunSync(context));
    // Terminal tools inherit this environment and this argv's `env` assignments.
    expect(Object.values(adapter.getRunEnv(run))).not.toContain(KEY);
    expect(adapter.getRunEnv(run)).not.toHaveProperty("LLM_API_KEY");
    const command = adapter.buildRunCommand(run, context);
    expect(command.join("\n")).not.toContain(KEY);
    expect(command).not.toContain("--override-with-envs");
    const file = join(context.openhandsPlainPersistence!.dir, OPENHANDS_AGENT_SETTINGS);
    expect(JSON.parse(readFileSync(file, "utf8")).llm).toEqual({ ...STORED.llm, reasoning_effort: "low" });
    expect(lstatSync(file).mode & 0o777).toBe(0o600);
    expect(lstatSync(context.openhandsPlainPersistence!.dir).mode & 0o777).toBe(0o700);
  });

  test("a TUI launch with --effort exports no key either", () => {
    const { adapter } = fixture(STORED);
    const prepared = adapter.prepareTuiEnvironment(undefined, "high", "low", true);
    cleanup.push(prepared.finalize);
    expect(Object.values(prepared.env)).not.toContain(KEY);
    expect(Object.keys(prepared.env).sort()).toEqual(["OPENHANDS_CONVERSATIONS_DIR", "OPENHANDS_PERSISTENCE_DIR"]);
  });

  test("the documents state the carrier", () => {
    expect(read("docs/isolation.md")).toContain("the stored key is never exported");
    expect(read("docs/isolation.md")).not.toContain("the API key travels in `LLM_API_KEY`");
    expect(read("docs/harnesses.md")).not.toContain("The stored key, endpoint, and model reach the TUI in its environment");
  });
});

describe("O2: the experiment check's control starts on the home prepareRun plants in", () => {
  test("the control command pins HOME and the persistence directory to the scratch home", () => {
    const { base, adapter, home } = fixture(null, { CODEMUX_OPENHANDS_PROVIDER_BASE_URL: "https://provider.invalid/v1",
      CODEMUX_OPENHANDS_PROVIDER_API_KEY: "synthetic-key", CODEMUX_OPENHANDS_PROVIDER_MODEL: "m-1" });
    const spec = join(base, "spec.json");
    writeFileSync(spec, JSON.stringify({ name: "probe", command: process.execPath, args: [], env: [], recording: base,
      accept_harness_schema: [OPENHANDS_EXPERIMENT_SCHEMA], accept_harness_prefix: [OPENHANDS_EXPERIMENT_PREFIX] }));
    const plan = createHermeticCheckPlan(adapter, { agent: "openhands", prompt: "unused", autonomy: "read-only", sandboxed: true,
      tools: "none", experimentMcp: spec }, { sandbox: true, requestedAutonomy: "read-only" });
    cleanup.push(() => plan.canary.cleanup());
    const scratchHome = (plan.canary as { home: string }).home;
    expect(plan.control.request.hermetic).toBe(false);
    expect(plan.control.request.checkControlHome).toBe(scratchHome);
    // prepareRun plants mcp.json and agent_settings.json in <checkControlHome>/.openhands.
    const command = plan.control.adapter.buildRunCommand(plan.control.request);
    expect(command.slice(0, 5)).toEqual(["env", `HOME=${scratchHome}`, `OPENHANDS_PERSISTENCE_DIR=${join(scratchHome, ".openhands")}`,
      `OPENHANDS_CONVERSATIONS_DIR=${join(scratchHome, ".openhands", "conversations")}`, "openhands"]);
    expect(command.join("\n")).not.toContain(".codemux-run");
    expect(command.join("\n")).not.toContain(join(home, ".openhands"));
    expect(command).toContain("--override-with-envs");
  });
});

describe("O3: the schema rebuild refuses an object-typed property, and the comment and the document say so", () => {
  test("an object-typed property fails the inventory check", () => {
    const rebuild = () => openhandsRebuiltParameters({ type: "object", properties: { options: { type: "object", properties: { a: { type: "string" } } } } });
    expect(rebuild).toThrow(ExperimentFailure);
    expect(rebuild).toThrow("options is neither");
    expect(read("src/openhands-experiment-run.ts")).not.toContain("flattens");
    expect(read("docs/experiment-mcp.md")).toContain("a server tool with any other property form, an object-typed property included, fails `inventory_mismatch`");
  });
});

describe("O4: gemini --effort reaches a provider model named gemini-* outside the built-in alias chains", () => {
  const overrides = (model: string) => (geminiSettingsWithEffort({}, "low", model).modelConfigs as { customOverrides: { match: { model: string };
    modelConfig: { generateContentConfig: { thinkingConfig: unknown } } }[] }).customOverrides;

  test("such a model gets an override of its own; a chained model does not", () => {
    const custom = overrides("gemini-proxy-large");
    expect(custom).toHaveLength(3);
    expect(custom[2]).toEqual({ match: { model: "gemini-proxy-large" }, modelConfig: { generateContentConfig: { thinkingConfig: { thinkingLevel: "LOW" } } } });
    // A Gemini 2 name outside the chains takes a budget, as its family does.
    expect(overrides("gemini-2.5-pro-preview-06-05")[2]!.modelConfig.generateContentConfig.thinkingConfig).toEqual({ thinkingBudget: 1024 });
    for (const model of GEMINI_CHAINED_MODELS) expect(overrides(model), model).toHaveLength(2);
    expect(GEMINI_CHAINED_MODELS.has("gemini-2.5-pro") && GEMINI_CHAINED_MODELS.has("gemini-3.5-flash")).toBe(true);
  });
});

describe("O6 and O7: the documents state the code", () => {
  test("the release gate counts the meter-read harnesses it names", () => {
    const row = read("docs/RELEASE-GATE.md").split("\n").find((line) => line.startsWith("| H | "))!;
    const names = row.match(/Probe H applies to ([a-z/]+),/)![1]!.split("/");
    expect(names).toHaveLength(15);
    expect(row).toContain("the first six on the served-model evidence of their own result envelopes, agy on its own conversation record, and the other eight");
    expect(row).toContain("on those eight.");
    expect(row).not.toContain("those seven");
  });

  test("sandboxAllowRo with an older scode refuses only a launch that would emit a grant", () => {
    const text = read("docs/configuration.md");
    expect(text).not.toContain("a sandboxed launch is refused while the key is set");
    expect(text).toContain("with an older scode a sandboxed launch is refused only when a listed path would be granted");
  });
});
