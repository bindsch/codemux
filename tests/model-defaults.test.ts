// The shipped model table and the aliases derived from it.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getDefaultConfig } from "../src/config.js";
import { MODEL_DEFAULTS } from "../src/model-defaults.js";
import { AGENT_IDS } from "../src/types.js";
import { validateModelName } from "../src/validation.js";

describe("shipped model table", () => {
  test("covers every harness, and every default names a family with a model", () => {
    expect(Object.keys(MODEL_DEFAULTS).sort()).toEqual([...AGENT_IDS].sort());
    for (const agent of AGENT_IDS) {
      const { default: family, families } = MODEL_DEFAULTS[agent];
      if (family !== null) expect(families[family]?.length).toBeGreaterThan(0);
      for (const versions of Object.values(families)) {
        expect(versions.length).toBeGreaterThan(0);
        expect(new Set(versions.map(({ version }) => version)).size).toBe(versions.length);
        for (const { model } of versions) expect(validateModelName(model)).toBe(model);
      }
    }
  });

  test("lists each family newest first", () => {
    const parts = (version: string): number[] => version.split(".").map(Number);
    for (const { families } of Object.values(MODEL_DEFAULTS)) {
      for (const versions of Object.values(families)) {
        const sorted = [...versions].sort((a, b) => {
          const [left, right] = [parts(a.version), parts(b.version)];
          return (right[0]! - left[0]!) || ((right[1] ?? 0) - (left[1] ?? 0));
        });
        expect(versions).toEqual(sorted);
      }
    }
  });

  test("ships no default where the login decides the provider", () => {
    const without = AGENT_IDS.filter((agent) => MODEL_DEFAULTS[agent].default === null);
    expect([...without].sort()).toEqual(
      ["aider", "cline", "copilot", "cursor", "gemini", "goose", "opencode", "openhands", "pi", "qwen"]);
  });
});

// The catalog `codex` 0.169.0 stored for a ChatGPT login on 2026-12-29,
// reduced to the fields read here. A model outside it is refused: "The
// 'gpt-5.6' model is not supported when using Codex with a ChatGPT account."
test("every shipped Codex default and alias is in the recorded catalog", () => {
  const { models } = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/codex-catalog-chatgpt.json"), "utf8")) as
    { models: { slug: string; visibility: string; supported_in_api: boolean }[] };
  const usable = models.filter((model) => model.visibility === "list" && model.supported_in_api).map(({ slug }) => slug);
  const shipped = Object.values(MODEL_DEFAULTS.codex.families).flatMap((versions) => versions.map(({ model }) => model));
  const aliased = Object.values(getDefaultConfig().models).flatMap(({ codex }) => codex ?? []);
  expect(aliased.length).toBeGreaterThan(0);
  expect([...shipped, ...aliased].filter((model) => !usable.includes(model))).toEqual([]);
});

describe("built-in aliases", () => {
  test("every version they name comes from the table", () => {
    const { models } = getDefaultConfig();
    for (const [alias, mapping] of Object.entries(models)) {
      for (const [agent, model] of Object.entries(mapping)) {
        if ((agent === "claude" || agent === "zai") && model === alias) continue;
        const known = Object.values(MODEL_DEFAULTS[agent as keyof typeof MODEL_DEFAULTS].families)
          .map((versions) => versions[0]!.model);
        expect(known).toContain(model);
      }
    }
  });

  test("keep their mappings", () => {
    expect(getDefaultConfig().models as Record<string, unknown>).toEqual({
      sonnet: { claude: "sonnet", zai: "sonnet", droid: "claude-sonnet-5", copilot: "claude-sonnet-5", cursor: "claude-sonnet-5-high" },
      opus: { claude: "opus", zai: "opus", droid: "claude-opus-5", copilot: "claude-opus-4.8", cursor: "claude-opus-5-high" },
      haiku: { claude: "haiku", zai: "haiku", droid: "claude-haiku-4-5-20251001", copilot: "claude-haiku-4.5" },
      gpt5: { droid: "gpt-5.6-sol", codex: "gpt-5.6-luna", copilot: "gpt-5.6-sol", cursor: "gpt-5.6-sol-medium" },
      "gpt5-codex": { droid: "gpt-5.3-codex", codex: "gpt-5.6-luna", copilot: "gpt-5.3-codex", cursor: "gpt-5.3-codex" },
      gpt53: { droid: "gpt-5.3-codex", codex: "gpt-5.6-luna", copilot: "gpt-5.3-codex", cursor: "gpt-5.3-codex" },
      "gemini-pro": { droid: "gemini-3.1-pro-preview", gemini: "gemini-3.1-pro-preview", copilot: "gemini-3.1-pro-preview", cursor: "gemini-3.1-pro" },
      "gemini-flash": { droid: "gemini-3.6-flash", gemini: "gemini-3.6-flash", copilot: "gemini-3.6-flash", cursor: "gemini-3.6-flash-high" },
    });
  });
});

test("docs/configuration.md lists every default, family, and version", () => {
  const page = readFileSync(join(import.meta.dir, "../docs/configuration.md"), "utf8");
  const documented = new Map<string, string>();
  for (const [, agents, model, families] of page.matchAll(/^\| ((?:`[a-z]+`(?:, )?)+) \| ([^|]+) \| ([^|]+) \|$/gm)) {
    for (const agent of agents!.replaceAll("`", "").split(", ")) documented.set(agent, `${model} | ${families}`);
  }
  for (const agent of AGENT_IDS) {
    const { default: family, families } = MODEL_DEFAULTS[agent];
    const model = family === null ? "none" : families[family]![0]!.model;
    const listed = Object.entries(families)
      .map(([name, versions]) => `\`${name}\`: ${versions.map(({ version }) => version).join(", ")}`).join("; ");
    expect(documented.get(agent), agent).toBe(`${model} | ${listed || "none; use \`hold\`"}`);
  }
});
