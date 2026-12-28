/**
 * `--effort none` on agy: where reasoning can be turned off, and how.
 *
 * agy has no off switch of its own. Its `--effort` flag lists `none`, but
 * every model refuses it before any request is sent, and a custom model's
 * `thinkingLevel` takes low, medium, high, xhigh or max only (1.5.29 and
 * 1.5.30; src/parity/reasons-agy-route.ts keeps the refusal texts). With
 * no effort flag agy still asks for thinking: live on 2026-12-13 (1.5.30,
 * Gemini API route, a loopback endpoint) a catalog model's request carried
 * `thinkingConfig {includeThoughts: true, thinkingLevel: "MEDIUM"}` and a
 * model URL's carried `{includeThoughts: true, thinkingBudget: -1}`.
 *
 * So the off switch is codemux's. On a provider-override run or check,
 * every model request passes codemux's provider meter, and for a model
 * that takes a thinking budget the meter replaces that field with
 * `thinkingConfig {thinkingBudget: 0}`, the Gemini API's off value
 * (src/provider-meter/policy.ts applyGeminiThinkingOff). The models are
 * AGY_NONE_MODELS below.
 *
 * Everywhere else `none` keeps its old meaning: no effort setting, the
 * same exit code, and one warning line. That is agy's own login (no
 * meter sits in front of its backend), a session or the TUI (a meter runs
 * there only for a token or spend limit, and it does not rewrite the
 * thinking setting), and any other model.
 */
import type { NoneLaunch } from "../types.js";

/** The models whose thinking the meter can turn off: a thinking budget of 0
 * on Gemini 2.5 Flash-Lite. Not Gemini 2.5 Flash: Gemini CLI 0.60.0 resolved
 * that name to gemini-3.5-flash (a live request on 2026-12-11). Gemini 2.5
 * Pro takes no budget below 128, and the Gemini 3 models take a level whose
 * lowest value still thinks. */
export const AGY_NONE_MODELS = ["gemini-2.5-flash-lite"] as const;

/** The model name agy puts in a Gemini API request path for `--model
 * <model>`. A plain name is itself. A `gemini-api://` URL gives what
 * follows the scheme, and the endpoint reads the name after the last
 * `/models/` (live on 2026-12-13, 1.5.30: `gemini-api://host/models/x`
 * was requested as `/v1beta/models/host/models/x:streamGenerateContent`).
 * The short form `gemini-api:x` is requested with its prefix
 * (`/v1beta/models/gemini-api:x:...`), which names no model the meter
 * knows, so it is returned whole. */
export function agyRequestModel(model: string | undefined): string | null {
  if (model === undefined || model === "") return null;
  if (!model.startsWith("gemini-api://")) return model;
  const rest = model.slice("gemini-api://".length);
  const at = rest.lastIndexOf("/models/");
  const name = at === -1 ? rest : rest.slice(at + "/models/".length);
  return name === "" ? null : name;
}

/** Why `none` cannot turn thinking off for this launch; null when the meter can. */
export function agyNoneFallback(model: string | undefined, override: boolean, launch: NoneLaunch | undefined): string | null {
  if (!override) return "agy has no setting that turns thinking off on its own login";
  if (launch !== "run" && launch !== "check") return "codemux turns agy's thinking off in its provider meter on run and check only";
  const name = agyRequestModel(model);
  return name !== null && (AGY_NONE_MODELS as readonly string[]).includes(name) ? null
    : `thinking could not be turned off on model '${model ?? "default"}' (it can on ${AGY_NONE_MODELS.join(", ")})`;
}

/** The models the meter sends with thinking off for a run with `--effort none`. */
export function agyThinkingOffModels(effort: string | undefined, model: string | undefined, override: boolean): readonly string[] | null {
  if (effort !== "none" || agyNoneFallback(model, override, "run") !== null) return null;
  return [agyRequestModel(model)!];
}
