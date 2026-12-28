// Rewrites tests/fixtures/parity/notes-with-conditions.json: the supported
// cells whose note states a condition that no narrow cell records
// (tests/helpers/parity-notes.ts). The list may only shrink: move a
// condition into a narrow cell, then run this.
// Usage: bun scripts/gen-parity-notes.ts
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { unrecordedNoteConditions } from "../tests/helpers/parity-notes.js";

export const NOTES_PATH = join(import.meta.dir, "..", "tests/fixtures/parity/notes-with-conditions.json");

/** Writes the list to `path` and returns the line the script prints. */
export function writeParityNotes(path: string = NOTES_PATH, hits: readonly string[] = unrecordedNoteConditions()): string {
  writeFileSync(path, `${JSON.stringify(hits, null, 2)}\n`);
  return `${hits.length} supported cells with an unrecorded condition in their note`;
}

if (import.meta.main) console.log(writeParityNotes());
