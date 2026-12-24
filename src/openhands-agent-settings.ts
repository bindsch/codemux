/**
 * The agent settings a hermetic openhands launch plants in its private
 * persistence directory, to remove every tool from the model request.
 *
 * OpenHands 1.16.0 (SDK 1.21.0, read 2026-12-09 in the installed
 * package) has no tool flag, but its agent has two fields that decide the
 * tool set (`openhands/sdk/agent/base.py:97-111`):
 * `include_default_tools` ("include_default_tools=[] to disable all
 * default tools") and `filter_tools_regex`, applied to every resolved
 * tool by `pattern.match(tool.name)` (`base.py:479-481`). `^$` matches no
 * tool name. The CLI loads the agent from
 * `<persistence dir>/agent_settings.json`
 * (`openhands_cli/stores/agent_store.py` load_from_disk), then replaces
 * only the LLM's key, base URL and model from the environment
 * (apply_llm_overrides) and only `llm`, `tools`, `mcp_config`,
 * `agent_context`, `condenser` and `critic` at run time
 * (_apply_runtime_config), so both fields reach the conversation.
 *
 * The planted LLM is a placeholder: a hermetic launch requires the
 * provider override, whose three variables replace it before any request.
 * A plain launch gets a private persistence directory of its own, built
 * from the operator's (src/openhands-plain-settings.ts).
 */

import { lstatSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ownDirectoryUnder } from "./openhands-private-dirs.js";

/** `AGENT_SETTINGS_PATH` in openhands_cli/locations.py. */
export const OPENHANDS_AGENT_SETTINGS = "agent_settings.json";

/** A tool name pattern that matches no tool. */
export const OPENHANDS_NO_TOOLS_REGEX = "^$";

/** The file's content for a launch without tools. `model` is the wire
 * model the override names; the environment replaces it anyway. */
export function openhandsNoToolsAgentSettings(model: string): string {
  return JSON.stringify({
    llm: { model, usage_id: "agent" },
    tools: [],
    include_default_tools: [],
    filter_tools_regex: OPENHANDS_NO_TOOLS_REGEX,
  });
}

/**
 * Writes the file into a private persistence directory, inside an existing
 * private home. The home and the persistence directory must be real
 * directories of this user (openhands-private-dirs.ts): a turn child can
 * write there, and a link in their place would send this write elsewhere.
 * An existing entry is unlinked first and never written through, so a link
 * left by an earlier turn cannot redirect the write; a directory in its
 * place refuses.
 */
export function plantOpenhandsNoTools(persistenceDir: string, model: string): string {
  return plantOpenhandsAgentSettings(persistenceDir, openhandsNoToolsAgentSettings(model));
}

/** Writes `content` as the settings file, under the same directory rules. */
export function plantOpenhandsAgentSettings(persistenceDir: string, content: string): string {
  ownDirectoryUnder(dirname(persistenceDir), [basename(persistenceDir)]);
  const path = join(persistenceDir, OPENHANDS_AGENT_SETTINGS);
  const old = lstatSync(path, { throwIfNoEntry: false });
  if (old?.isDirectory()) throw new Error(`the openhands agent settings cannot replace the directory ${path}`);
  if (old) unlinkSync(path);
  writeFileSync(path, `${content}\n`, { mode: 0o600, flag: "wx" });
  return path;
}

/** Removes the planted file when a later turn asks for the default tools. */
export function removeOpenhandsNoTools(persistenceDir: string): void {
  // Nothing to remove without the directory; a link in its place refuses.
  if (ownDirectoryUnder(dirname(persistenceDir), [basename(persistenceDir)], false) === null) return;
  const path = join(persistenceDir, OPENHANDS_AGENT_SETTINGS);
  const old = lstatSync(path, { throwIfNoEntry: false });
  if (old && !old.isDirectory()) unlinkSync(path);
}

/** The first action a `--json` event stream shows, or null. A launch
 * without tools has none to call, the finish tool included, so any action
 * event means the removal did not hold and the run must not count as a
 * tools-none run. */
export function openhandsStreamAction(stdout: string): string | null {
  for (const line of stdout.split("\n")) {
    if (!line.includes("ActionEvent")) continue;
    let event: unknown;
    try { event = JSON.parse(line); } catch { continue; }
    if (event === null || typeof event !== "object" || (event as { kind?: unknown }).kind !== "ActionEvent") continue;
    const { tool_name: name, action } = event as { tool_name?: unknown; action?: { kind?: unknown } | null };
    return typeof name === "string" && name !== "" ? name : typeof action?.kind === "string" ? action.kind : "unknown";
  }
  return null;
}
