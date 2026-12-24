import { claudeProviderPickerSettings } from "./claude-family.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReasoningEffort } from "./types.js";
import { UsageRefusalError } from "./validation.js";

/** Claude Code 2.1.317, audited 2026-11-09: bin/claude.exe byte 256464926
 * explicitly permits disabled thinking for these IDs. Always-on models are
 * silently promoted to adaptive at byte 265265938, so aliases cannot pass. */
export const CLAUDE_NONE_MODELS = [
  "claude-opus-4-0", "claude-opus-4-1", "claude-opus-4-5", "claude-opus-4-6",
  "claude-opus-4-7", "claude-opus-4-8", "claude-opus-5",
  "claude-sonnet-4-0", "claude-sonnet-4-5", "claude-sonnet-4-6", "claude-sonnet-5",
  "claude-haiku-4-5",
] as const;

const NONE_MODELS: ReadonlySet<string> = new Set(CLAUDE_NONE_MODELS);
const MODEL_ALIASES = /^(?:opus|sonnet|haiku|fable|mythos|default|auto)(?:\[.*\])?$/i;
const NONE_ENV_CONFLICTS = new Set([
  "CLAUDE_CODE_EXTRA_BODY", "CLAUDE_CODE_MODEL_CATALOG", "CLAUDE_CODE_DISABLE_THINKING",
]);

export interface ClaudeEffortRequest {
  agent: "claude" | "zai";
  effort?: ReasoningEffort;
  model?: string;
  /** Exact owned picker payload that will be emitted with this model. */
  providerSettings?: string;
  passthroughEnv?: readonly string[];
  /** Settings files the launch may load (claudeSettingsFiles); one with
   * `modelOverrides` refuses `none`. */
  settingsFiles?: readonly string[];
}

/**
 * The settings files Claude Code may load for a launch: the user's (the
 * configuration directory, or ~/.claude), the project's two, and the
 * managed ones. `modelOverrides` in any of them remaps a model id before
 * the binary decides whether thinking can be disabled (byte 256445126 in
 * 2.1.317), so the model codemux verified would not be the one served.
 */
export function claudeSettingsFiles(environment: NodeJS.ProcessEnv, cwd: string): string[] {
  const homes = [environment.CLAUDE_CONFIG_DIR, environment.HOME ? join(environment.HOME, ".claude") : undefined]
    .filter((dir): dir is string => typeof dir === "string" && dir.length > 0);
  return [
    ...homes.map((dir) => join(dir, "settings.json")),
    join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json"),
    "/etc/claude-code/managed-settings.json", "/Library/Application Support/ClaudeCode/managed-settings.json",
  ];
}

/** The first of `files` whose JSON holds a non-empty `modelOverrides`. A
 * missing or unparsable file holds none: the binary skips it too. */
export function claudeModelOverridesFile(files: readonly string[]): string | null {
  for (const file of files) {
    let settings: unknown;
    try { settings = JSON.parse(readFileSync(file, "utf8")); } catch { continue; }
    const overrides = (settings as { modelOverrides?: unknown } | null)?.modelOverrides;
    if (typeof overrides === "object" && overrides !== null && Object.keys(overrides).length > 0) return file;
  }
  return null;
}

/** Validate before any launch work, including direct command-builder calls. */
export function validateClaudeEffort(request: ClaudeEffortRequest): void {
  if (request.effort !== "none") return;
  const conflict = request.passthroughEnv?.find((name) =>
    NONE_ENV_CONFLICTS.has(name) || name.startsWith("CLAUDE_CODE_USE_"));
  if (conflict !== undefined) {
    throw new UsageRefusalError(`${request.agent} --effort none cannot be combined with --pass-env ${conflict}`);
  }
  const remapped = claudeModelOverridesFile(request.settingsFiles ?? []);
  if (remapped !== null) {
    throw new UsageRefusalError(`${request.agent} --effort none cannot be verified: ${remapped} sets modelOverrides, ` +
      "which can route the run to a model that keeps thinking on");
  }
  const model = request.model;
  const native = model !== undefined && NONE_MODELS.has(model);
  const ownedPicker = model !== undefined && !MODEL_ALIASES.test(model) &&
    !model.toLowerCase().startsWith("claude-") &&
    request.providerSettings === claudeProviderPickerSettings(model);
  if (!native && !ownedPicker) {
    throw new UsageRefusalError(
      `${request.agent} --effort none requires a verified thinking-disable model ` +
      "(for example claude-sonnet-5) or an owned provider picker; " +
      `model '${model ?? "default"}' may require thinking or resolve to an always-on model`);
  }
}

/**
 * Why `none` cannot be verified for this launch, as the reason of the
 * CLI's warning; null when --thinking disabled is verified. The CLI then
 * sends no effort setting, as it did before `none` was native here.
 */
export function claudeNoneFallback(request: Omit<ClaudeEffortRequest, "effort">): string | null {
  try { validateClaudeEffort({ ...request, effort: "none" }); return null; } catch (error) {
    if (!(error instanceof UsageRefusalError)) throw error;
    const remapped = claudeModelOverridesFile(request.settingsFiles ?? []);
    const conflict = /--pass-env (\S+)/.exec(error.message)?.[1];
    const detail = conflict !== undefined ? ` (--pass-env ${conflict} can change the request)`
      : remapped !== null ? ` (${remapped} sets modelOverrides)` : "";
    return `thinking could not be turned off on model '${request.model ?? "default"}'${detail}`;
  }
}

/** Native mode at byte 273382200; it takes precedence over token budgets. */
export function claudeEffortFlags(effort: ReasoningEffort): string[] {
  return effort === "none" ? ["--thinking", "disabled"] : ["--effort", effort];
}
