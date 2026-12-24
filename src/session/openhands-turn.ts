/**
 * What codemux writes into a hermetic OpenHands session's private home
 * before each turn. The turn child of the turn before could write that
 * home, so every step first checks the directories it passes through and
 * never follows a link (src/openhands-private-dirs.ts):
 *
 * - the public-skill cache is still the planted, empty one
 *   (src/openhands-skills.ts); a changed cache ends the turn before launch;
 * - the agent settings file is rewritten for `--tools none`, for an
 *   `--effort` level, and for a session on OpenHands's own stored LLM,
 *   whose `llm` block it carries as a hermetic run's does; it is removed
 *   when the turn asks for none of them
 *   (src/openhands-agent-settings.ts, src/openhands-plain-settings.ts);
 * - the Playwright server file is replanted when the option is on and
 *   removed when it is off (src/openhands-mcp.ts), so a resumed session
 *   carries the server only when its own command asks for it.
 */

import { join } from "node:path";
import type { ExecutableCheck } from "../executable-security.js";
import { plantOpenhandsAgentSettings, removeOpenhandsNoTools } from "../openhands-agent-settings.js";
import { openhandsRunAgentSettings } from "../openhands-plain-settings.js";
import { plantOpenhandsPlaywrightMcp, removeOpenhandsPlaywrightMcp } from "../openhands-mcp.js";
import { plantOpenhandsNoPublicSkills } from "../openhands-skills.js";
import type { AutonomyLevel, ToolSelection } from "../types.js";

export interface OpenhandsTurnPlant {
  /** The session's private HOME. */
  home: string;
  tools: ToolSelection | undefined;
  /** The SDK's `reasoning_effort` value of this session's `--effort`. */
  effort?: string | undefined;
  /** The wire model of the tool removal file's placeholder LLM. */
  model: string;
  /** The stored `llm` block of a session without a provider override (openhandsHermeticLlm); null with an override. */
  stored?: Record<string, unknown> | null;
  /** Set when the Playwright server rides this session. */
  playwright?: { pathEnv: string; forbiddenRoot: string; autonomy?: AutonomyLevel | undefined };
}

/** Applies the three steps; returns the Playwright binary's check, or null. */
export function prepareOpenhandsSessionTurn(input: OpenhandsTurnPlant): ExecutableCheck | null {
  plantOpenhandsNoPublicSkills(input.home);
  const persistence = join(input.home, ".openhands");
  // The agent settings file carries the tool removal and the effort level; a
  // turn that asks for neither removes the file an earlier turn planted.
  const settings = { noTools: input.tools === "none", ...(input.effort === undefined ? {} : { effort: input.effort }) };
  const stored = input.stored ?? null;
  if (settings.noTools || input.effort !== undefined || stored !== null) plantOpenhandsAgentSettings(persistence, openhandsRunAgentSettings(stored, input.model, settings));
  else removeOpenhandsNoTools(persistence);
  // Each turn installs exactly what its own command asks for: a resumed
  // session without the option must not keep an earlier turn's server.
  if (input.playwright === undefined) { removeOpenhandsPlaywrightMcp(persistence); return null; }
  return plantOpenhandsPlaywrightMcp(persistence, { ...input.playwright, replace: true }).check;
}

/** The failure a `--tools none` turn reports when its event stream shows
 * an action: no tool was in the request, so the removal did not hold. */
export function openhandsToolsNoneTurnFailure(action: string): string {
  return `openhands ran the action ${action} in a --tools none turn`;
}
