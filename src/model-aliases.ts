import { MODEL_DEFAULTS } from "./model-defaults.js";
import { AGENT_IDS, type CodemuxConfig, type ModelMapping } from "./types.js";

/** Each built-in alias, and the family in MODEL_DEFAULTS it stands for. */
const ALIAS_FAMILIES: Readonly<Record<string, string>> = {
  sonnet: "sonnet",
  opus: "opus",
  haiku: "haiku",
  gpt5: "gpt5",
  "gpt5-codex": "gpt5-codex",
  gpt53: "gpt5-codex",
  "gemini-pro": "gemini-pro",
  "gemini-flash": "gemini-flash",
};

/** The aliases Claude Code resolves itself. They name no version, so the
 * built-in alias passes them through; Z.AI's endpoint maps them to GLM. */
const CLAUDE_CODE_ALIASES: readonly string[] = ["sonnet", "opus", "haiku"];

/** The built-in alias map: the newest tested model of the alias's family on
 * every harness that has the family. */
export function builtinAliases(): CodemuxConfig["models"] {
  const aliases: CodemuxConfig["models"] = {};
  for (const [alias, family] of Object.entries(ALIAS_FAMILIES)) {
    const mapping: ModelMapping = {};
    for (const agent of AGENT_IDS) {
      const newest = MODEL_DEFAULTS[agent].families[family]?.[0];
      if (newest !== undefined) mapping[agent] = newest.model;
    }
    if (CLAUDE_CODE_ALIASES.includes(alias)) {
      mapping.claude = alias;
      mapping.zai = alias;
    }
    aliases[alias] = mapping;
  }
  return aliases;
}
