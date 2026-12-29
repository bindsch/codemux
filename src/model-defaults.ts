import type { AgentId } from "./types.js";

/**
 * The one place that names the model versions codemux ships: the default
 * family of each harness, and the exact models of each family, newest first.
 *
 * The built-in aliases (`opus`, `gpt5`, ...) are derived from this table
 * (src/model-aliases.ts), so a version is written once.
 *
 * Adding a version: put it first in its family after a live answer through
 * codemux (`codemux check -a <agent> -m <model>`). It becomes the default of
 * everyone who follows that family.
 *
 * `default` is null when no exact model is safe for every login of that
 * harness. codemux then passes no model and says so on stderr.
 */
export interface TestedModel {
  /** The version label users write in `defaults.<agent>.skip`. */
  version: string;
  model: string;
}

export interface HarnessModels {
  default: string | null;
  families: Readonly<Record<string, readonly TestedModel[]>>;
}

export const MODEL_DEFAULTS: Readonly<Record<AgentId, HarnessModels>> = {
  claude: {
    default: "opus",
    families: {
      opus: [
        { version: "5.6", model: "claude-opus-5-6" },
        { version: "5.5", model: "claude-opus-5-5" },
      ],
      sonnet: [{ version: "5.5", model: "claude-sonnet-5-5" }],
      haiku: [
        { version: "5.5", model: "claude-haiku-5-5" },
        { version: "4.5", model: "claude-haiku-4-5-20251001" },
      ],
    },
  },
  // A ChatGPT login refuses `gpt-5.6` and does not list `gpt-5.3-codex`.
  // `gpt-5.6-luna` is the one GPT-5 model in that login's catalog, which also
  // marks it as available to API keys (tests/fixtures/codex-catalog-chatgpt.json).
  codex: {
    default: "astra",
    families: {
      astra: [{ version: "6", model: "gpt-6-astra" }],
      luna: [{ version: "6", model: "gpt-6-luna" }],
      gpt5: [{ version: "5.6", model: "gpt-5.6-luna" }],
      "gpt5-codex": [{ version: "5.6", model: "gpt-5.6-luna" }],
    },
  },
  kimi: {
    default: "pro",
    families: { pro: [{ version: "3.1", model: "kimi-code/k3.1-pro" }] },
  },
  zai: {
    default: "glm",
    families: { glm: [{ version: "5.3", model: "glm-5.3" }] },
  },
  agy: {
    default: "neon",
    families: { neon: [{ version: "4", model: "gemini-4-neon" }] },
  },
  // The Cursor plan decides which models exist besides Cursor's own `auto`.
  cursor: {
    default: null,
    families: {
      opus: [{ version: "5", model: "claude-opus-5-high" }],
      sonnet: [{ version: "5", model: "claude-sonnet-5-high" }],
      gpt5: [{ version: "5.6", model: "gpt-5.6-sol-medium" }],
      "gpt5-codex": [{ version: "5.3", model: "gpt-5.3-codex" }],
      "gemini-pro": [{ version: "3.1", model: "gemini-3.1-pro" }],
      "gemini-flash": [{ version: "3.6", model: "gemini-3.6-flash-high" }],
    },
  },
  // gpt-5.6-sol is also Droid's own built-in default (`droid exec --help`).
  droid: {
    default: "gpt5",
    families: {
      gpt5: [{ version: "5.6", model: "gpt-5.6-sol" }],
      "gpt5-codex": [{ version: "5.3", model: "gpt-5.3-codex" }],
      opus: [{ version: "5", model: "claude-opus-5" }],
      sonnet: [{ version: "5", model: "claude-sonnet-5" }],
      haiku: [{ version: "4.5", model: "claude-haiku-4-5-20251001" }],
      "gemini-pro": [{ version: "3.1", model: "gemini-3.1-pro-preview" }],
      "gemini-flash": [{ version: "3.6", model: "gemini-3.6-flash" }],
    },
  },
  // The Copilot plan and the organization's policy decide which models exist.
  copilot: {
    default: null,
    families: {
      sonnet: [{ version: "5", model: "claude-sonnet-5" }],
      opus: [{ version: "4.8", model: "claude-opus-4.8" }],
      haiku: [{ version: "4.5", model: "claude-haiku-4.5" }],
      gpt5: [{ version: "5.6", model: "gpt-5.6-sol" }],
      "gpt5-codex": [{ version: "5.3", model: "gpt-5.3-codex" }],
      "gemini-pro": [{ version: "3.1", model: "gemini-3.1-pro-preview" }],
      "gemini-flash": [{ version: "3.6", model: "gemini-3.6-flash" }],
    },
  },
  // No model has a recorded live answer through codemux on this harness.
  gemini: {
    default: null,
    families: {
      "gemini-pro": [{ version: "3.1", model: "gemini-3.1-pro-preview" }],
      "gemini-flash": [{ version: "3.6", model: "gemini-3.6-flash" }],
    },
  },
  // The model name starts with a provider the user signed in to.
  opencode: {
    default: null,
    families: { "zhipu-glm": [{ version: "5.3", model: "zhipuai-coding-plan/glm-5.3" }] },
  },
  // These take the provider from the user's own login, key or settings.
  aider: { default: null, families: {} },
  cline: { default: null, families: {} },
  goose: { default: null, families: {} },
  openhands: { default: null, families: {} },
  pi: { default: null, families: {} },
  qwen: { default: null, families: {} },
};
