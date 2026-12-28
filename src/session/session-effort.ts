/**
 * `--effort` in a Gemini session that keeps a home of its own (hermetic,
 * strict, or caller-owned).
 *
 * Gemini has no effort flag. The carrier is the settings file's
 * `modelConfigs.customOverrides` (gemini-settings.ts,
 * geminiSettingsWithEffort). A run writes it into a home that lasts one
 * launch. A session's home lasts across turns and resumes, so the entries
 * are written again before every turn, and the entries the turn before
 * wrote are taken out first: a resume with another level, or with none,
 * leaves no earlier level behind.
 *
 * codemux's own entries are told from the operator's by a record beside
 * the settings file, `.codemux-effort.json`, which holds the entries the
 * last turn wrote. An entry of the settings file that equals one of them
 * is codemux's. A plain session's turn needs none of this: its home is the
 * run's own (adapter.prepareRun), built for that turn with the level in it.
 *
 * OpenHands's carrier is its agent settings file, rewritten whole before
 * every turn (openhands-turn.ts), so it needs no record.
 */
import { lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { readUtf8FileBounded } from "../file-io.js";
import { writeOwnedSync } from "../fs-durable.js";
import { geminiSettingsWithEffort, type GeminiEffort } from "../gemini-settings.js";

type Settings = Record<string, unknown>;
export const GEMINI_SESSION_EFFORT_RECORD = ".codemux-effort.json";
const MAX_RECORD_BYTES = 64 * 1024;

const overridesOf = (settings: Settings): unknown[] => {
  const configs = settings.modelConfigs;
  if (configs === null || typeof configs !== "object" || Array.isArray(configs)) return [];
  const list = (configs as Settings).customOverrides;
  return Array.isArray(list) ? list : [];
};

/** The record's entries, or null when there is no record of codemux's at `path`. */
function recorded(path: string): string[] | null {
  try {
    const value: unknown = JSON.parse(readUtf8FileBounded(path, { maxBytes: MAX_RECORD_BYTES, label: "gemini session effort record", noFollow: true }));
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : null;
  } catch { return null; }
}

/** The settings of this turn: the last turn's effort entries removed, this
 * turn's added. `geminiDir` is the session home's `.gemini` directory. */
export function geminiSessionEffortSettings(geminiDir: string, settings: Settings, effort: GeminiEffort | undefined, model: string | undefined): Settings {
  const record = join(geminiDir, GEMINI_SESSION_EFFORT_RECORD);
  const own = recorded(record);
  const earlier = new Set(own ?? []);
  const kept = overridesOf(settings).filter((entry) => !earlier.has(JSON.stringify(entry)));
  let next: Settings = settings;
  if (earlier.size > 0) {
    const configs = { ...(settings.modelConfigs as Settings) };
    if (kept.length > 0) configs.customOverrides = kept; else delete configs.customOverrides;
    next = { ...settings, modelConfigs: configs };
    if (Object.keys(configs).length === 0) delete next.modelConfigs;
  }
  if (effort === undefined) {
    const old = lstatSync(record, { throwIfNoEntry: false });
    // A link is removed itself, never followed; a file that holds no record is not codemux's.
    if (old?.isSymbolicLink() || (old?.isFile() && own !== null)) unlinkSync(record);
    return next;
  }
  const withEffort = geminiSettingsWithEffort(next, effort, model);
  const written = overridesOf(withEffort).slice(kept.length).map((entry) => JSON.stringify(entry));
  writeOwnedSync(record, JSON.stringify(written), 0o600);
  return withEffort;
}
