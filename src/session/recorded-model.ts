import { readRegistry } from "./registry/format.js";

/** The model a recorded session last ran on, for a resume that names none.
 * Null when the record has no model, or cannot be read: the resume guard,
 * which runs next, refuses an unreadable or absent record. */
export function recordedSessionModel(path: string, id: string): string | null {
  const read = readRegistry(path);
  return read.outcome === "ok" ? read.file.sessions.find((session) => session.id === id)?.model ?? null : null;
}
