import { mkdirSync, readdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { UsageRefusalError } from "./validation.js";
import { readUtf8FileBounded } from "./file-io.js";

export const GEMINI_MAX_SETTINGS_BYTES = 1024 * 1024;

type Settings = Record<string, unknown>;

function object(value: unknown): Settings {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Settings : {};
}

/** Preserve plain-run customization while replacing only the settings
 * file. Links keep the harness's existing session store and integrations.
 * The private directory itself must never link back into its own parent. */
export function inheritGeminiSettings(source: string, destination: string, printOnly: boolean, links = true): Settings {
  // Gemini writes transcripts below tmp. Keep that store stable even when
  // the first run creates it after the mirror was prepared.
  if (links && !printOnly) mkdirSync(join(source, "tmp"), { recursive: true, mode: 0o700 });
  // Without links (a strict sandbox, which cannot reach the operator's
  // directory) only the settings file is inherited: the run keeps its
  // session store in the private home, which is removed afterwards.
  for (const entry of links ? readdirSync(source, { withFileTypes: true }) : []) {
    if (entry.name === "settings.json" || entry.name === ".codemux-hermetic") continue;
    if (printOnly && ["oauth_creds.json", "google_accounts.json"].includes(entry.name)) continue;
    symlinkSync(join(source, entry.name), join(destination, entry.name));
  }
  let text: string;
  try {
    text = readUtf8FileBounded(join(source, "settings.json"), {
      maxBytes: GEMINI_MAX_SETTINGS_BYTES, label: "gemini operator settings",
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const value: unknown = Bun.JSONC.parse(text);
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new UsageRefusalError("gemini settings.json must contain an object");
  }
  return value as Settings;
}

/** Settings that select API-key authentication and enforce no other type. */
export function geminiSettingsWithApiKeyAuth(settings: Settings): Settings {
  const security = object(settings.security);
  const { enforcedType: _enforced, ...auth } = object(security.auth);
  return { ...settings, security: { ...security, auth: { ...auth, selectedType: "gemini-api-key" } } };
}

/** The authentication type a headless Gemini 0.60.0 launch uses: the
 * settings' `security.auth.selectedType`, else the first match of the
 * CLI's own environment order (getAuthTypeFromEnv, bundle
 * chunk-M6NSK26M.js, read 2026-12-09). Undefined when nothing selects one. */
export function geminiAuthType(settings: Settings, environment: NodeJS.ProcessEnv): string | undefined {
  const selected = object(object(settings.security).auth).selectedType;
  if (typeof selected === "string" && selected !== "") return selected;
  if (environment.GOOGLE_GENAI_USE_GCA === "true") return "oauth-personal";
  if (environment.GOOGLE_GENAI_USE_VERTEXAI === "true") return "vertex-ai";
  if (environment.GOOGLE_GEMINI_BASE_URL) return "gateway";
  if (environment.GEMINI_API_KEY) return "gemini-api-key";
  if (environment.CLOUD_SHELL === "true" || environment.GEMINI_CLI_USE_COMPUTE_ADC === "true") return "compute-default-credentials";
  return undefined;
}

/** Whether the launch authenticates with the stored Google login
 * (`oauth_creds.json`): only the `oauth-personal` type reads it. */
export function geminiUsesOAuthLogin(settings: Settings, environment: NodeJS.ProcessEnv): boolean {
  return geminiAuthType(settings, environment) === "oauth-personal";
}

/** Native output cap carrier. Gemini 0.60.0 loadCliConfig passes
 * settings.modelConfigs to ModelConfigService; customOverrides are merged
 * into generateContentConfig, including maxOutputTokens (bundle
 * gemini-LUNNHKPJ.js:8653, chunk-M6NSK26M.js:339976; 2026-11-09). */
export function geminiSettingsWithOutputLimit(settings: Settings, model: string, tokens: number): Settings {
  const configs = object(settings.modelConfigs);
  const cap = (value: unknown): Settings => {
    const override = object(value);
    const modelConfig = object(override.modelConfig);
    return {
      ...override,
      modelConfig: {
        ...modelConfig,
        generateContentConfig: { ...object(modelConfig.generateContentConfig), maxOutputTokens: tokens },
      },
    };
  };
  const overrides = (Array.isArray(configs.customOverrides) ? configs.customOverrides : []).map((value: unknown) =>
    object(object(value).match).model === model ? cap(value) : value
  );
  if (!overrides.some((value: unknown) => {
    const match = object(object(value).match);
    return match.model === model && Object.keys(match).length === 1;
  })) overrides.push(cap({ match: { model } }));
  return {
    ...settings,
    modelConfigs: {
      ...configs,
      ...(Array.isArray(configs.overrides) ? { overrides: configs.overrides.map((value: unknown) =>
        object(object(value).match).model === model ? cap(value) : value
      ) } : {}),
      customOverrides: overrides,
    },
  };
}

/** The effort levels `--effort` takes on gemini. */
export const GEMINI_EFFORT_LEVELS = ["none", "low", "medium", "high"] as const;
export type GeminiEffort = (typeof GEMINI_EFFORT_LEVELS)[number];

/** Gemini 2.5 models take a thinking token budget, not a level; 0 turns thinking off. */
const GEMINI_THINKING_BUDGET: Record<GeminiEffort, number> = { none: 0, low: 1024, medium: 8192, high: 24576 };

/**
 * The models whose thinking codemux can turn off: a thinking budget of 0
 * on Gemini 2.5 Flash-Lite. Not Gemini 2.5 Flash: the CLI resolves that
 * name to gemini-3.5-flash when its useGemini3_5Flash condition holds
 * (0.60.0 chunk-M6NSK26M.js:360436-360441; a live request for
 * gemini-2.5-flash on 2026-12-11 went to gemini-3.5-flash with
 * thinkingLevel HIGH). Gemini 2.5 Pro takes no budget below 128, and the
 * Gemini 3 models take a level whose lowest value still thinks. `none`
 * on any other model is refused, never sent as a smaller amount of thinking.
 */
export const GEMINI_NONE_MODELS = ["gemini-2.5-flash-lite"] as const;

/** Why `none` cannot turn thinking off for this model; null when it can. */
export function geminiNoneFallback(model: string | undefined): string | null {
  return (GEMINI_NONE_MODELS as readonly string[]).includes(model ?? "") ? null
    : `thinking could not be turned off on model '${model ?? "default"}'`;
}

/** Refuse `--effort none` on a model that cannot turn thinking off. The CLI
 * never sends it there (geminiNoneFallback); this guards direct calls. */
export function assertGeminiNoneModel(effort: string | undefined, model: string | undefined): void {
  if (effort !== "none" || (GEMINI_NONE_MODELS as readonly string[]).includes(model ?? "")) return;
  throw new UsageRefusalError(
    `gemini --effort none requires a model that can turn thinking off (${GEMINI_NONE_MODELS.join(" or ")}); ` +
    `model '${model ?? "default"}' always thinks`);
}

/** The thinkingConfig of one effort level for a model family. The level
 * family has no `none`: assertGeminiNoneModel refuses it before this. */
export function geminiThinkingConfig(effort: GeminiEffort, budgetFamily: boolean): Settings {
  return budgetFamily ? { thinkingBudget: GEMINI_THINKING_BUDGET[effort] } : { thinkingLevel: effort.toUpperCase() };
}

/** The built-in aliases that extend `chat-base-3` or `chat-base-2.5`
 * (DEFAULT_MODEL_CONFIGS, 0.60.0 chunk-M6NSK26M.js:359982-360090). */
export const GEMINI_CHAINED_MODELS: ReadonlySet<string> = new Set([
  "gemini-3-pro-preview", "gemini-3-flash-preview", "gemini-3.1-pro-preview", "gemini-3.1-pro-preview-customtools",
  "gemini-3.1-flash-lite-preview", "gemini-3.1-flash-lite", "gemini-3.5-flash", "gemini-2.5-pro", "gemini-2.5-flash",
  "gemini-2.5-flash-lite", "gemma-4-31b-it", "gemma-4-26b-a4b-it",
]);

/** Whether the family overrides already cover this model name. */
function geminiEffortCovered(model: string): boolean {
  return GEMINI_CHAINED_MODELS.has(model) || /^(chat-base-|auto)/.test(model);
}

/**
 * Native effort carrier. Gemini 0.60.0 has no effort flag; its settings
 * key `modelConfigs.customOverrides` injects `generateContentConfig`
 * fields into the requests of every model whose alias chain holds the
 * override's `match.model` (ModelConfigService.internalGetResolvedConfig,
 * chunk-M6NSK26M.js:339976-340075; the generation-settings page of the
 * package's own documentation). The built-in chat aliases extend `chat-base-3` (thinkingLevel
 * HIGH) or `chat-base-2.5` (a thinkingBudget), chunk-M6NSK26M.js:359982-
 * 360050, so one override per base sets the family's own field: a level
 * for Gemini 3, a budget for Gemini 2.5. A run's model outside those
 * chains (a provider override's, whatever its name) gets an override of
 * its own: a budget when its name says Gemini 1 or 2, a level otherwise
 * (review round 9, O4: a `gemini-*` name outside the chains used to get
 * none, and the level had no effect). The operator's own overrides stay,
 * before these.
 *
 * The values reach the provider unchecked ("passed directly to the model
 * provider with minimal validation"): a level the model does not take is
 * the provider's error, not a silent default.
 */
export function geminiSettingsWithEffort(settings: Settings, effort: GeminiEffort, model?: string): Settings {
  const configs = object(settings.modelConfigs);
  const entry = (match: string, budgetFamily: boolean): Settings => ({
    match: { model: match },
    modelConfig: { generateContentConfig: { thinkingConfig: geminiThinkingConfig(effort, budgetFamily) } },
  });
  return {
    ...settings,
    modelConfigs: {
      ...configs,
      customOverrides: [
        ...(Array.isArray(configs.customOverrides) ? configs.customOverrides : []),
        ...(effort === "none" ? [] : [entry("chat-base-3", false)]), entry("chat-base-2.5", true),
        ...(model === undefined || geminiEffortCovered(model) ? [] : [entry(model, /^gemini-[12][.-]/.test(model))]),
      ],
    },
  };
}
