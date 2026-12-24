/**
 * Harness lists, counts, and conditions in prose, each compared with the
 * table in the code that it describes (review 12, group D: seventeen
 * statements in docs, CHANGELOG.md, and two source comments contradicted
 * the adapters). tests/docs-declaration-drift.test.ts scans for refusal
 * sentences in general; this file pins the statements a general scan
 * cannot read: who is in a list, how many, and under which condition.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_IDS, type AgentId, type RunRequest } from "../src/types.js";
import { getAdapter } from "../src/adapters/index.js";
import { PARITY, agentsSupporting, type ParityFeature } from "../src/parity/index.js";
import { DEFAULT_ROUTE_AGENTS, METER_BUDGET_AGENTS, METER_SERVED_AGENTS, RECORD_BUDGET_AGENTS } from "../src/provider-meter/route.js";
import { HERMETIC_SHADOW_NAMES } from "../src/hermetic-shadow.js";
import { playwrightMcpRidesHermetic } from "../src/mcp.js";
import { kimiAcpCarries } from "../src/kimi-acp-protocol.js";
import { FEATURE_FLOORS } from "../src/harness-contracts.js";
import { SESSION_AGENTS } from "../src/session/cli-agents.js";

const read = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");
const flat = (text: string) => text.replace(/\s+/g, " ");
const sorted = (values: Iterable<string>) => [...new Set(values)].sort();
const cli = read("docs/cli.md");
const harnesses = read("docs/harnesses.md");
const isolation = read("docs/isolation.md");
const usage = flat(read("docs/results-and-usage.md"));
const autonomy = read("docs/autonomy-and-sandboxing.md");
const changelog = read("CHANGELOG.md");
const unreleased = changelog.slice(changelog.indexOf("## [Unreleased]"), changelog.indexOf("\n## [", changelog.indexOf("## [Unreleased]") + 1));

function agentNames(text: string): AgentId[] {
  const normalized = text.toLowerCase().replaceAll("antigravity", "agy").replace(/z\.?a\.?i/g, "zai");
  return AGENT_IDS.filter((agent) => new RegExp(`\\b${agent}\\b`).test(normalized));
}
function captured(text: string, pattern: RegExp): string {
  const match = text.match(pattern);
  expect(match, String(pattern)).not.toBeNull();
  return match![1]!;
}
const names = (text: string, pattern: RegExp) => sorted(agentNames(captured(text, pattern)));
const notSupporting = (feature: ParityFeature) => AGENT_IDS.filter((agent) => PARITY[agent][feature].state !== "supported");
const COUNT_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven",
  "twelve", "thirteen", "fourteen", "fifteen", "sixteen"];

const budget = agentsSupporting("run.max-budget-usd");
const ownLogin = sorted(budget.filter((agent) => DEFAULT_ROUTE_AGENTS.has(agent)));
const onOverride = sorted(budget.filter((agent) => METER_BUDGET_AGENTS.has(agent) && !DEFAULT_ROUTE_AGENTS.has(agent)));
const native = sorted(budget.filter((agent) => !METER_BUDGET_AGENTS.has(agent) && !RECORD_BUDGET_AGENTS.has(agent)));
// Cursor: codemux prices the harness's own chat record, with no meter (src/provider-meter/route.ts).
const fromRecord = sorted(budget.filter((agent) => RECORD_BUDGET_AGENTS.has(agent)));
const shadowed = sorted(Object.keys(HERMETIC_SHADOW_NAMES));

// Finding 1: Antigravity was left out of every spend-limit list.
test("the budget label list of docs/cli.md names each spend-limit harness under its carrier", () => {
  const row = cli.split("\n").find((line) => line.startsWith("| `list` |"))!;
  const label = row.match(/`budget` \(`run --max-budget-usd`; (.+?) natively, (.+?) from its chat record, and through codemux's provider meter (.+?) on their own login and (.+?) on a provider override\)/);
  expect(label).not.toBeNull();
  expect(sorted(agentNames(label![1]!))).toEqual(native);
  expect(sorted(agentNames(label![2]!))).toEqual(fromRecord);
  expect(sorted(agentNames(label![3]!))).toEqual(ownLogin);
  expect(sorted(agentNames(label![4]!))).toEqual(onOverride);
  expect(sorted([...native, ...fromRecord, ...ownLogin, ...onOverride])).toEqual(sorted(budget));
});

test("the --max-budget-usd row names the metered harnesses and the ones without a limit", () => {
  const row = cli.split("\n").find((line) => line.startsWith("| `--max-budget-usd"))!;
  expect(names(row, /\. ([A-Za-z ]+) keep it through codemux's provider meter on `run` and `check`, on their own login/)).toEqual(ownLogin);
  expect(names(row, /\(\[provider meter\]\([^)]*\)\)\. (.+?) keep it through the same meter on a provider-override/)).toEqual(onOverride);
  // Every harness keeps the limit through some carrier, so the row names none that refuses it outright.
  expect(notSupporting("run.max-budget-usd")).toEqual([]);
  expect(row).not.toMatch(/no provider override and refuses? the flag/);
});

test("the spend-limit paragraph of docs/harnesses.md lists and counts the override-only harnesses", () => {
  expect(names(harnesses, /on `run` and `check`, on their own login\. (.+?) keep it through the same meter on a provider-override run or check:/))
    .toEqual(onOverride);
  // The harnesses named as refusing the flag on their own login: all of them but the
  // ones whose adapter keeps the limit there (review 18; tests/review18-budget-own-login-docs.test.ts).
  expect(names(harnesses, /Without an override (.+?) refuse the flag/))
    .toEqual(onOverride.filter((agent) => !getAdapter(agent as AgentId, { PATH: "", HOME: "/nonexistent-home" }).forMeteredCommand().recordsBudget()));
});

test("docs/results-and-usage.md names every result envelope and the harnesses with no metered route", () => {
  expect(names(usage, /Result envelopes exist for ([^.]+?)\. The harness matrix/)).toEqual(sorted(agentsSupporting("run.result-json")));
  expect(names(usage, /\. ([A-Za-z, ]+?) ha(?:s|ve) no provider override and no metered route/))
    .toEqual(sorted(notSupporting("run.provider-override")));
});

// Findings 2 and 9: the clean-directory rule without its sandbox exemption.
test("clean-directory statements about a harness that scode hides files from carry the sandbox condition", () => {
  expect(names(isolation, /A sandboxed hermetic run of (.+?) needs no clean directory/)).toEqual(shadowed);
  const table = isolation.split("## Supported mechanisms\n")[1]!.split("\n## ")[0]!;
  const rows = table.split("\n").filter((line) => /^\| (?!-|Harness)/.test(line)).map((line) => line.split("|").map((cell) => cell.trim()));
  expect(rows.length).toBeGreaterThan(10);
  for (const row of rows) {
    const hides = agentNames(row[1]!).some((agent) => shadowed.includes(agent));
    if (!hides || !/clean (?:`--cwd`|cwd)|rejects? project|rejection of project/.test(row[2]!)) continue;
    expect(row[2], row[1]).toMatch(/[Ww]ithout the sandbox/);
  }
  for (const text of [isolation, cli, harnesses, unreleased]) {
    for (const sentence of text.split(/(?<=[.!?])\s+/)) {
      const claim = sentence.match(/^(.*?)hermetic runs (?:require a dedicated clean directory|reject project instruction)/i);
      if (claim === null || !agentNames(claim[1]!).some((agent) => shadowed.includes(agent))) continue;
      expect(sentence).toMatch(/[Ww]ithout the sandbox|unsandboxed/i);
    }
  }
  // Aider needs no clean directory either: its entry point keeps project
  // configuration out (src/aider-launcher.ts).
  expect(PARITY.aider["run.hermetic.any-cwd"].state).toBe("supported");
  for (const text of [isolation, unreleased]) {
    expect(text).not.toMatch(/Aider keeps it in every case|so it keeps the clean-directory rule\./);
  }
  // Copilot closes the workspace channel with a flag and has no clean-directory rule.
  expect(read("src/adapters/copilot.ts")).not.toContain("requires an explicit --cwd");
  expect(isolation).not.toMatch(/copilot, and droid hermetic runs require/i);
});

// Finding 3 is covered by the scan (Qwen sessions and project settings).

// Findings 4 and 5: `--tools none` restricted to hermetic runs.
test("no document restricts --tools none to hermetic runs for a harness that removes tools on plain runs", () => {
  const hermeticOnly = notSupporting("run.tools-none.plain");
  const table = isolation.split("## Supported mechanisms\n")[1]!.split("\n## ")[0]!;
  for (const line of table.split("\n").filter((row) => /^\| (?!-|Harness)/.test(row))) {
    const cells = line.split("|").map((cell) => cell.trim());
    const restricted = /^Hermetic runs only/.test(cells[3]!);
    expect(restricted, cells[1]).toBe(agentNames(cells[1]!).some((agent) => hermeticOnly.includes(agent)));
  }
  // check --hermetic --tools none is refused only for such a harness (src/check-command.ts).
  expect(read("src/check-command.ts")).toContain("caps.toolsNoneRequiresHermetic && !options.experimentMcp");
  expect(/combined check is refused/.test(isolation)).toBe(hermeticOnly.length > 0);
});

// Finding 6: Kimi's prompt size.
test("docs/cli.md gives Kimi no 32 KiB prompt limit, experiment runs included", () => {
  const big = { agent: "kimi", prompt: "x".repeat(40_000) } as RunRequest;
  expect(kimiAcpCarries(big)).toBe(true);
  // Experiment runs are carried too since 2026-12-13 (tests/experiment-kimi-acp.test.ts).
  expect(kimiAcpCarries({ ...big, hermetic: true, experimentProjectSettings: true })).toBe(true);
  expect(kimiAcpCarries({ ...big, hermetic: true, experimentMcp: "spec.json" })).toBe(true);
  const section = flat(cli.split("### Prompt input\n")[1]!.split("\n## ")[0]!);
  expect(section).not.toMatch(/Harnesses that put prompts in argv also impose a 32 KiB limit/);
  expect(section).toContain("sends a larger one over `kimi acp` on stdin");
  expect(section).not.toMatch(/experiment run \([^)]*\) keeps argv/);
  expect(section).toMatch(/so a Kimi run has no 32 KiB limit, experiment runs \([^)]*\) included/);
  // A prompt from a file or stdin never rides Kimi's argv.
  expect(kimiAcpCarries({ agent: "kimi", prompt: "small", promptOffArgv: true } as RunRequest)).toBe(true);
  expect(section).toContain("Kimi sends a prompt read from a file or stdin over `kimi acp` on stdin at any size");
});

// Finding 7: strict certification.
test("the documents name the strict cells that lack a harness, and only those", () => {
  const gate = flat(read("docs/RELEASE-GATE.md"));
  const lacking = gate.match(/such as `--sandbox-strict` on `(\w+)`, which has no live answer on (\w+)\./);
  if (lacking === null) throw new Error("docs/RELEASE-GATE.md names no strict cell that lacks a harness");
  expect(notSupporting(`${lacking[1]}.sandbox-strict` as ParityFeature).map(String)).toEqual([String(lacking[2])]);
  const certified = (["run", "check", "session"] as const).filter((cell) => notSupporting(`${cell}.sandbox-strict`).length === 0);
  expect(certified).toEqual(["run", "check", "session"]);
  expect(gate).toContain("`--sandbox-strict` on `run`, `check`, and `session` is declared supported on every harness");
  expect(autonomy).not.toContain("most harnesses have no live strict certification");
  expect(autonomy).not.toContain("no TUI launch has a live strict certification");
  expect(notSupporting("tui.sandbox-strict")).toEqual(["droid"]);
  expect(autonomy).toContain("the TUI on every harness except droid");
  expect(autonomy).toContain("a strict TUI on macOS needs scode 0.7.1 or newer");
});

// Finding 8: the TUI qualifiers of `codemux list`.
test("docs/harnesses.md names the harnesses whose label is effort(run) or model(run)", () => {
  // Every TUI carries the effort, so no harness prints the label.
  expect(notSupporting("tui.effort")).toEqual([]);
  expect(harnesses).toContain("every current adapter carries the model and the effort in TUI, so neither label prints");
  expect(notSupporting("tui.model")).toEqual([]);
});

// Finding 14: Playwright with hermetic: true.
test("docs/autonomy-and-sandboxing.md names every harness that takes Playwright MCP with hermetic", () => {
  expect(names(autonomy, /refused with `hermetic: true` \(except on ([\w, ]+?), which requires? it\)/))
    .toEqual(sorted(AGENT_IDS.filter(playwrightMcpRidesHermetic)));
});

// Finding 16: where the session floors are defined.
test("docs/architecture.md points at the one table of feature floors", () => {
  const architecture = flat(read("docs/architecture.md"));
  expect(Object.keys(FEATURE_FLOORS).length).toBeGreaterThan(0);
  expect(architecture).toContain("`FEATURE_FLOORS` in [harness-contracts.ts](../src/harness-contracts.ts)");
  expect(architecture).not.toContain("separately defined in session modules");
});

// Findings 10 to 13: Unreleased CHANGELOG entries. Finding 10 (rebind on
// Qwen and Kimi) is covered by the scan.
test("Unreleased CHANGELOG entries agree with the code they describe", () => {
  // 11: the Pi deny extension is beside the session registry.
  expect(read("src/session/pi-deny.ts")).toContain('join(dirname(registryPath), "pi-deny")');
  const pi = unreleased.split("\n").find((line) => line.startsWith("- `session --permission-policy deny` on Pi"))!;
  expect(pi).toContain("beside the session registry, `<registry directory>/pi-deny/session-<random>/`");
  expect(pi).not.toContain("in the Pi agent directory)");
  // 12: --final removes a strict Qwen session's home.
  expect(read("src/session/turn-driver-launch.ts")).toContain("removeQwenSessionStrictHome(turnAgentStateRoot(agent, passthroughEnv), sessionId)");
  expect(unreleased).not.toContain("and codemux does not remove it");
  expect(unreleased).toContain("`--resume`, and `--final` removes it at session end");
  // 13: Cursor Playwright is refused for any server in the account file.
  expect(read("src/cursor-mcp.ts")).toContain("which approves every MCP server");
  const cursor = unreleased.split("\n").find((line) => line.startsWith("- `--enable-playwright-mcp` on Cursor"))!;
  expect(cursor).toContain("or when the operator's `~/.cursor/mcp.json` defines any server or cannot be read");
  // OpenHands removes tools on a plain run, and strict is certified beyond two harnesses.
  expect(PARITY.openhands["run.tools-none.plain"].state).toBe("supported");
  expect(unreleased).not.toContain("A plain run refuses the option, because the operator's settings file");
  expect(unreleased).not.toContain("so far that is OpenCode and Cursor");
});

// Finding 17: the comments of the session request gate.
test("the session gate's comments name the session agents that carry no provider override", () => {
  const source = flat(read("src/session/cli-request.ts").replace(/^\s*\/\/ ?/gm, ""));
  const refusing = sorted((Object.keys(SESSION_AGENTS) as AgentId[]).filter((agent) =>
    PARITY[agent]["session.provider-override"].state !== "supported"));
  expect(names(source, /refuses an override an agent cannot carry \(([\w, ]+)\)/)).toEqual(refusing);
  expect(names(source, /the cap refusals, ([\w, /]+)'s refusal\)/)).toEqual(refusing);
});

// Review 17: the changelog named five of the eight harnesses whose served
// model the provider meter reports on an override run.
test("every list of meter-served harnesses in the Unreleased changelog matches METER_SERVED_AGENTS", () => {
  const served = sorted(METER_SERVED_AGENTS);
  expect(names(unreleased, /provider meter keeps the spend limit for [^.]+?, and reports the served model for ([^.]+?)\./)).toEqual(served);
  // The sibling bullet lists seven by name and adds Aider in its next sentence.
  const sibling = captured(unreleased, /(`codemux\.served_model` on override runs of [^.]+?, which name no served model themselves\. [^.]+?, and Aider with them)/);
  expect(sorted(agentNames(sibling))).toEqual(served);
  expect(captured(unreleased, /reports the meter's reading as `meterServedModel` for all (\w+)\./)).toBe(COUNT_WORDS[served.length]!);
});
