/**
 * The reasoning-effort carrier for Cursor: the model id.
 *
 * cursor-agent has no effort flag. Its account model list names one id
 * per effort tier (`cursor-agent models`, 2026.12.10, read 2026-12-11:
 * `grok-4.7-low`, `grok-4.7-medium`, `grok-4.7-high`, `grok-4.7-xhigh`,
 * `claude-opus-5-5-max`, and the same ids with a trailing `-fast`). An id
 * the account does not offer ends the run before any request: live on
 * 2026-12-11, `--model grok-4.7-bogus` exited 1 with "Cannot use this
 * model: grok-4.7-bogus. Available models: ...". So the tier rides the id
 * and fails closed, where the bracket parameters of the `--model` help
 * (`[effort=high]`) fall back to a default variant with a debug log line
 * only (4381.index.js offset 51999: "Invalid parameter combination for
 * ${e}; falling back to default variant.").
 *
 * The caller names the family (`--model grok-4.7`) and the tier
 * (`--effort low`); codemux passes `grok-4.7-low`. A family whose list
 * has no id for the tier is refused by cursor-agent itself, which prints
 * the ids the account offers.
 */
import type { ReasoningEffort } from "./types.js";
import { UsageRefusalError } from "./validation.js";

/** The tiers that appear as a suffix in Cursor's model ids. */
export const CURSOR_EFFORT_LEVELS: readonly ReasoningEffort[] = ["none", "low", "medium", "high", "xhigh", "max"];

const FAST = "-fast";

/** The families whose list carries an id ending in `-none`, which turns
 * reasoning off (`cursor-agent --list-models`, 2026.12.10, read
 * 2026-12-13: `gpt-6-sol-none`, `gpt-5.6-sol-none`, `gpt-5.5-none`, each
 * also with `-fast`). `--effort none` rides that id on these families
 * only. Every other family lists no such id, so there the level is not
 * sent and the run says so (the adapter's nativeNoneFallback). */
export const CURSOR_NONE_FAMILIES: readonly string[] = ["gpt-6-sol", "gpt-5.6-sol", "gpt-5.5"];

const withoutFast = (model: string): string => model.endsWith(FAST) ? model.slice(0, -FAST.length) : model;

/** Why `--effort none` cannot ride the model id for this model, or null
 * when it can: the family lists a `-none` id, or the id already is one. */
export function cursorNoneFallback(model: string | undefined): string | null {
  const family = model === undefined ? undefined : withoutFast(model);
  if (family !== undefined && CURSOR_NONE_FAMILIES.some((name) => family === name || family === `${name}-none`)) return null;
  return `reasoning could not be turned off on model '${model ?? "default"}': Cursor lists an id ending in -none for ${CURSOR_NONE_FAMILIES.join(", ")} only`;
}

// The longer name first: `-extra-high` also ends in `-high`.
const PRICE_TIERS = ["extra-high", "none", "low", "medium", "high", "xhigh", "max"];

/** The provider's model a Cursor id names, for a list price: the id
 * without Cursor's own prefix, its tier and its `-thinking` marker
 * (`claude-opus-5-5-high` is `claude-opus-5-5`, `gpt-6-sol-none` is
 * `gpt-6-sol`). Null for a `-fast` id: providers bill the fast tier above
 * the list price, which codemux's table does not hold. */
export function cursorListPriceModel(id: string): string | null {
  let model = id.trim().toLowerCase();
  if (model === "" || model.includes("[") || model.endsWith(FAST)) return null;
  if (model.startsWith("cursor-")) model = model.slice("cursor-".length);
  const tier = PRICE_TIERS.find((name) => model.endsWith(`-${name}`));
  if (tier !== undefined) model = model.slice(0, -tier.length - 1);
  if (model.endsWith("-thinking")) model = model.slice(0, -"-thinking".length);
  return model;
}

/** The model id that carries the tier. Without an effort the model is returned unchanged. */
export function cursorEffortModel(model: string | undefined, effort: ReasoningEffort | undefined): string | undefined {
  if (effort === undefined) return model;
  if (!CURSOR_EFFORT_LEVELS.includes(effort)) {
    throw new UsageRefusalError(`cursor does not support reasoning effort '${effort}'`);
  }
  if (model === undefined || model === "auto") {
    throw new UsageRefusalError(
      "cursor --effort needs --model with a model family (for example grok-4.7): Cursor selects the effort through the model id");
  }
  if (model.includes("[")) {
    throw new UsageRefusalError("cursor --effort cannot be combined with bracket parameters in --model: Cursor drops an unsupported parameter without an error");
  }
  const fast = model.endsWith(FAST);
  const family = fast ? model.slice(0, -FAST.length) : model;
  const named = CURSOR_EFFORT_LEVELS.find((level) => family.endsWith(`-${level}`));
  // The id already carries the tier asked for: nothing to add.
  if (named === effort) return model;
  if (named !== undefined) {
    throw new UsageRefusalError(
      `cursor --effort ${effort} conflicts with --model ${model}, whose id already names the effort '${named}'; pass the family (${family.slice(0, -named.length - 1)}) or drop --effort`);
  }
  return `${family}-${effort}${fast ? FAST : ""}`;
}
