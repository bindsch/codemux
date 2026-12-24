/** The gate does not read a supported cell's note. A note that states a
 * condition (a refusal, a requirement, a value that stays null) therefore
 * needs a narrow cell that records the condition as a gap. The cells whose
 * note still has no such cell are listed in a fixture that may only
 * shrink, and while it is not empty the ledger's `supported-notes` item
 * keeps the release blocked. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readUnclassified } from "../src/parity/unclassified.js";
import { CONDITION_WORDING, unrecordedNoteConditions } from "./helpers/parity-notes.js";

const root = join(import.meta.dir, "..");

test("no supported cell gains a conditional note without a narrow cell (bun scripts/gen-parity-notes.ts rewrites the list)", () => {
  const listed = JSON.parse(readFileSync(join(root, "tests/fixtures/parity/notes-with-conditions.json"), "utf8")) as string[];
  expect(unrecordedNoteConditions()).toEqual(listed);
});

test("while the list is not empty, the ledger blocks the release on it", () => {
  const { ledger } = readUnclassified(JSON.parse(readFileSync(join(root, "PARITY-UNCLASSIFIED.json"), "utf8")));
  if (unrecordedNoteConditions().length > 0) expect(ledger.open.map((item) => item.id)).toContain("supported-notes");
});

test("the wording list catches the phrasings the audits found", () => {
  for (const note of ["Override route only.", "Requires a provider override.", "the flag is refused", "served_model stays null",
    "Not proven on Kimi's own login", "not yet shown live", "none is dropped with a warning", "needs stored settings"]) {
    expect(CONDITION_WORDING.test(note), note).toBe(true);
  }
  expect(CONDITION_WORDING.test("Native output tokens under --no-stream.")).toBe(false);
});
