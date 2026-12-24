/**
 * `--effort` on an OpenHands TUI launch (1.16.0).
 *
 * The carrier is the one a plain run uses (openhands-plain-settings.ts): a
 * private persistence directory whose agent settings are the operator's
 * plus `llm.reasoning_effort`, alive until the TUI exits. Conversations
 * stay in the operator's directory, so the TUI lists and resumes them as
 * usual.
 *
 * The stored key stays in that file and is never exported: the TUI's
 * terminal tools inherit its environment (openhands-plain-settings.ts).
 * So the launch adds no `--override-with-envs` of its own, and an exported
 * `LLM_*` value of the operator's shell is ignored, as on a TUI started
 * without an effort level.
 */
import { createOpenhandsPlainPersistence, readOpenhandsStoredAgent } from "./openhands-plain-settings.js";
import type { ReasoningEffort } from "./types.js";
import { UsageRefusalError } from "./validation.js";

export interface OpenhandsTuiEffort {
  /** Added to the TUI's environment. */
  env: Record<string, string>;
  finalize: () => void;
}

/**
 * Build the private persistence directory for a TUI launch with an effort
 * level. `override` says a codemux provider override supplies the endpoint,
 * key and model through the environment; the private file then omits the
 * stored secrets.
 */
export function prepareOpenhandsTuiEffort(
  dirs: { persistence: string; conversations: string }, effort: ReasoningEffort,
  model: string | undefined, override: boolean, printOnly = false
): OpenhandsTuiEffort {
  const stored = readOpenhandsStoredAgent(dirs.persistence);
  if (stored === null && !override) {
    throw new UsageRefusalError("openhands --effort needs stored settings or a provider override: run `openhands` once to configure it");
  }
  const own = createOpenhandsPlainPersistence(dirs.persistence, dirs.conversations, stored,
    model ?? "codemux-placeholder", { effort }, printOnly, override);
  return {
    env: { OPENHANDS_PERSISTENCE_DIR: own.dir, OPENHANDS_CONVERSATIONS_DIR: own.conversations },
    finalize: own.finalize,
  };
}
