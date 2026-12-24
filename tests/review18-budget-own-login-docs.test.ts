/** Review 18: docs/harnesses.md said Antigravity refuses `--max-budget-usd`
 * without a provider override, after its adapter began keeping the limit
 * on its own login from its own request records.
 *
 * The sentence "Without an override <harnesses> refuse the flag" in
 * docs/harnesses.md and docs/cli.md must name exactly the harnesses whose
 * adapter refuses a metered run with a spend limit on its own login. The
 * expected list comes from the adapters: each one is built over an empty
 * environment as `run` builds it, and asked to validate such a request. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { DEFAULT_ROUTE_AGENTS, METER_BUDGET_AGENTS } from "../src/provider-meter/route.js";
import type { AgentId } from "../src/types.js";

const NAMES: Readonly<Record<string, AgentId>> = {
  Antigravity: "agy", Aider: "aider", Cline: "cline", Copilot: "copilot", Droid: "droid", Goose: "goose",
  Gemini: "gemini", Kimi: "kimi", OpenHands: "openhands", Qwen: "qwen", Codex: "codex", OpenCode: "opencode",
};
const SENTENCE = /Without an override ([A-Za-z, ]+?) refuse the flag/g;

/** Whether a `run` on the harness's own login accepts a spend limit. */
function acceptsOnOwnLogin(agent: AgentId): boolean {
  const adapter = getAdapter(agent, { PATH: "", HOME: "/nonexistent-home" }).forMeteredCommand();
  try {
    adapter.validateRunRequest({ agent, prompt: "synthetic", autonomy: "read-only", maxBudgetUsd: 0.01 });
    return true;
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("--max-budget-usd")) throw error;
    return false;
  }
}

test("the docs name as refusing the spend limit on their own login exactly the harnesses whose adapter refuses it", () => {
  const overrideOnly = [...METER_BUDGET_AGENTS].filter((agent) => !DEFAULT_ROUTE_AGENTS.has(agent));
  const refusing = overrideOnly.filter((agent) => !acceptsOnOwnLogin(agent)).sort();
  // The adapter's declaration the stale sentence contradicted.
  expect(acceptsOnOwnLogin("agy")).toBe(true);
  expect(refusing).not.toContain("agy");
  // Kimi keeps the limit on its own login from its session record (tests/kimi-spend.test.ts).
  expect(acceptsOnOwnLogin("kimi")).toBe(true);
  expect(refusing.length).toBe(overrideOnly.length - 2);
  for (const path of ["docs/harnesses.md", "docs/cli.md"]) {
    const sentences = [...readFileSync(join(import.meta.dir, "..", path), "utf8").matchAll(SENTENCE)];
    expect(sentences.length, path).toBe(1);
    const named = sentences[0]![1]!.split(/,\s*(?:and\s+)?|\s+and\s+/).map((name) => name.trim()).filter((name) => name !== "");
    for (const name of named) expect(Object.hasOwn(NAMES, name), `${path}: ${name}`).toBe(true);
    expect(named.map((name) => NAMES[name]!).sort(), path).toEqual(refusing);
  }
});

test("no document says the meter-budget harnesses refuse the flag as a counted group", () => {
  // "those ten refuse the flag" hid Antigravity in a count the scan above cannot read.
  for (const path of ["docs/harnesses.md", "docs/cli.md", "docs/provider-overrides.md", "docs/results-and-usage.md", "README.md"]) {
    expect(readFileSync(join(import.meta.dir, "..", path), "utf8"), path).not.toMatch(/those (?:ten|nine|\d+) refuse the flag/);
  }
});
