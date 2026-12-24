/**
 * The provider override of Antigravity (`agy`): its Gemini API route.
 *
 * agy 1.5.29 runs against the Gemini API without a Google sign-in when
 * the setting `modelProvider` is `"gemini"` and `GEMINI_API_KEY` is set,
 * and sends its model requests to `GOOGLE_GEMINI_BASE_URL` when that is
 * set (the binary's own changelog text: "Set `modelProvider: "gemini"` in
 * `settings.json`, export `GEMINI_API_KEY`, and point
 * `GOOGLE_GEMINI_BASE_URL` at a custom endpoint if you need one"). The
 * setting rides `--settings`, which applies to one process and is never
 * saved, so no settings file is written for it.
 *
 * The endpoint must speak the Gemini API (`models/<model>:generateContent`
 * and `:streamGenerateContent`), as for the gemini adapter. agy has no
 * setting for a context cap, and its output-cap variable is not
 * documented, so both token caps are kept by codemux's provider meter on
 * `run`, `check`, session, and TUI (src/provider-meter/policy.ts,
 * src/session/session-meter.ts, src/tui-meter.ts).
 */
import { readProviderOverride, requireProviderOverride, type ProviderOverride } from "../provider-override.js";
import { boundResultEnvelope, emptyUsage } from "../result-envelope/common.js";
import { agyConversationId, agyModelMismatch, agyServedModel } from "../agy-served-model.js";
import type { RunRequest, RunResult } from "../types.js";
import { UsageRefusalError } from "../validation.js";

export type AgyProvider = ProviderOverride & { baseUrl: string; apiKey: string };

/** Variables that would select another route beside the override: agy
 * prefers GOOGLE_API_KEY over GEMINI_API_KEY, and the gateway and Vertex
 * names select other backends. They are removed from an override launch. */
export const AGY_PROVIDER_ENV_OMISSIONS: readonly string[] = [
  "GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_GENAI_USE_ENTERPRISE", "GOOGLE_VERTEX_BASE_URL",
  "AGY_LLM_GATEWAY_URL", "AGY_LLM_GATEWAY_API_KEY", "AGY_ADC_AUTH",
];

/** The override, validated: a base URL and a key (the model may come from
 * `-m`). A token cap is carried only by the meter of `run` and `check`. */
export function agyProvider(environment: NodeJS.ProcessEnv, metered: boolean): AgyProvider | null {
  const override = readProviderOverride("agy", environment);
  if (override === null) return null;
  for (const [cap, name] of [["maxOutputTokens", "MAX_OUTPUT_TOKENS"], ["maxContextTokens", "MAX_CONTEXT_TOKENS"]] as const) {
    if (override[cap] !== undefined && !metered) {
      throw new UsageRefusalError(
        `CODEMUX_AGY_PROVIDER_${name} cannot be honored: agy has no setting for it, and only codemux's provider meter on run and check keeps it`
      );
    }
  }
  return requireProviderOverride("agy", override, ["baseUrl", "apiKey"]) as AgyProvider;
}

/** The variables agy reads the route from. */
export function agyProviderEnv(override: AgyProvider | null): Record<string, string> {
  return override === null ? {} : { GEMINI_API_KEY: override.apiKey, GOOGLE_GEMINI_BASE_URL: override.baseUrl };
}

/** `settings` (a JSON object as text, or none) with the Gemini API route
 * selected, as the value of one `--settings=` flag. */
export function agyProviderSettings(settings?: string): string {
  const base: unknown = settings === undefined ? {} : JSON.parse(settings);
  if (base === null || typeof base !== "object" || Array.isArray(base)) throw new Error("agy session settings are not a JSON object");
  return JSON.stringify({ ...base, modelProvider: "gemini" });
}

/** Adds the served model from agy's own conversation record
 * (src/agy-served-model.ts) and flags a model other than the one asked
 * for: agy runs its default for a name it does not know. `homes` are
 * tried in order. `override`: the run went to a provider override, whose
 * endpoint names the model. `requested`: the model the launch asked agy
 * for, which is the override's own model when the request names none. */
export function withAgyServedModel(result: RunResult, stream: string, request: RunRequest, homes: ReadonlyArray<string | undefined>, override = false,
  requested: string | undefined = request.model): RunResult {
  const conversation = agyConversationId(stream);
  let served: string | null = null;
  for (const home of new Set(homes)) served ??= agyServedModel(home, conversation);
  if (served === null) return result;
  let stdout = result.stdout;
  if (request.resultJson) {
    try {
      const output = JSON.parse(stdout);
      if (output?.codemux) { output.codemux.served_model = served; stdout = `${JSON.stringify(output)}\n`; }
    } catch { /* a failed run printed no envelope to extend */ }
  }
  const warning = !agyModelMismatch(requested, served) ? ""
    : override ? `\ncodemux: the provider override's endpoint named ${served} as the served model, not the requested model ${requested}\n`
    : `\ncodemux: agy served ${served}, not the requested model ${requested}: agy runs its default model for a name it does not offer (see \`agy models\`)\n`;
  const next = { ...result, stdout, servedModel: served, stderr: `${result.stderr}${warning}` };
  return request.resultJson ? boundResultEnvelope("agy", next, next.usage ?? emptyUsage(), served) : next;
}
