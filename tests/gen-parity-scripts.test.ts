/**
 * The two generators of the parity ledgers (scripts/gen-parity-notes.ts,
 * scripts/gen-parity-unclassified.ts): what each writes, that the shipped
 * files are what they write, and that a ledger that cannot be read is
 * never rewritten.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NOTES_PATH, writeParityNotes } from "../scripts/gen-parity-notes.js";
import { generateUnclassifiedLedger, LEDGER_PATH, UnreadableLedgerError, writeUnclassifiedLedger } from "../scripts/gen-parity-unclassified.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/fix/gen-parity-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("the notes generator rewrites the shipped list to the bytes it already has", () => {
  const path = join(root, "notes.json");
  const line = writeParityNotes(path);
  const written = readFileSync(path, "utf8");
  expect(written).toBe(readFileSync(NOTES_PATH, "utf8"));
  expect(line).toBe(`${(JSON.parse(written) as unknown[]).length} supported cells with an unrecorded condition in their note`);
});

test("the notes generator writes a JSON list with two-space indent and a final newline, and reports its length", () => {
  const path = join(root, "notes-given.json");
  expect(writeParityNotes(path, ["claude run.effort", "kimi tui.model"])).toBe("2 supported cells with an unrecorded condition in their note");
  expect(readFileSync(path, "utf8")).toBe('[\n  "claude run.effort",\n  "kimi tui.model"\n]\n');
  expect(writeParityNotes(path, [])).toBe("0 supported cells with an unrecorded condition in their note");
  expect(readFileSync(path, "utf8")).toBe("[]\n");
});

test("the ledger generator rewrites a copy of the shipped ledger to the same bytes", () => {
  const path = join(root, "ledger.json");
  const shipped = readFileSync(LEDGER_PATH, "utf8");
  writeFileSync(path, shipped);
  const ledger = JSON.parse(shipped) as { refusals: unknown[]; open: unknown[] };
  expect(writeUnclassifiedLedger(path)).toBe(`${ledger.refusals.length} unclassified refusals, ${ledger.open.length} open items`);
  expect(readFileSync(path, "utf8")).toBe(shipped);
});

test("the script prints the summary and exits 0, or prints why an unreadable ledger was left alone and exits 1", () => {
  const good = join(root, "script-ledger.json"), bad = join(root, "script-conflict.json");
  writeFileSync(good, readFileSync(LEDGER_PATH, "utf8"));
  writeFileSync(bad, "<<<<<<< ours\n{}\n");
  const printed: string[] = [], failed: string[] = [];
  expect(generateUnclassifiedLedger(good, (text) => printed.push(text), (text) => failed.push(text))).toBe(0);
  expect(printed).toHaveLength(1);
  expect(printed[0]).toMatch(/^\d+ unclassified refusals, \d+ open items$/);
  expect(failed).toEqual([]);
  expect(generateUnclassifiedLedger(bad, (text) => printed.push(text), (text) => failed.push(text))).toBe(1);
  expect(printed).toHaveLength(1);
  expect(failed).toHaveLength(1);
  expect(failed[0]).toStartWith(`gen-parity-unclassified: ${bad} is not a readable ledger (`);
  expect(readFileSync(bad, "utf8")).toBe("<<<<<<< ours\n{}\n");
  // Any other failure is not a ledger problem and is not swallowed.
  expect(() => generateUnclassifiedLedger(join(root, "no-such-directory", "ledger.json"), () => {}, () => {})).toThrow("ENOENT");
});

test("the ledger generator replaces the refusals and keeps the hand-written open items", () => {
  const path = join(root, "ledger-open.json");
  const open = [{ id: "supported-notes", why: "written by hand" }];
  writeFileSync(path, JSON.stringify({ refusals: [{ agent: "old", file: "src/old.ts", message: "gone" }], open }));
  const refusals = [{ agent: "kimi", file: "src/kimi.ts", message: "kimi: refused" }];
  expect(writeUnclassifiedLedger(path, refusals)).toBe("1 unclassified refusals, 1 open items");
  expect(readFileSync(path, "utf8")).toBe(`${JSON.stringify({ refusals, open }, null, 2)}\n`);
  // A ledger without an `open` list has none.
  writeFileSync(path, JSON.stringify({ refusals: [] }));
  expect(writeUnclassifiedLedger(path, refusals)).toBe("1 unclassified refusals, 0 open items");
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ refusals, open: [] });
});

test("a missing ledger is a first run: the file is written with no open items", () => {
  const path = join(root, "ledger-new.json");
  expect(writeUnclassifiedLedger(path, [])).toBe("0 unclassified refusals, 0 open items");
  expect(readFileSync(path, "utf8")).toBe('{\n  "refusals": [],\n  "open": []\n}\n');
});

test("a ledger that cannot be read or parsed is left as it is, and the error says nothing was written", () => {
  const conflict = '<<<<<<< ours\n{"refusals":[],"open":[{"id":"a"}]}\n=======\n{"refusals":[],"open":[]}\n>>>>>>> theirs\n';
  const cases: [string, string, string][] = [
    ["conflict.json", conflict, "is not a readable ledger ("],
    ["list.json", "[]", "is not a readable ledger (the file is not a JSON object)"],
    ["null.json", "null", "is not a readable ledger (the file is not a JSON object)"],
    ["open-object.json", '{"refusals":[],"open":{"id":"a"}}', "is not a readable ledger (`open` is not a list)"],
  ];
  for (const [name, text, reason] of cases) {
    const path = join(root, name);
    writeFileSync(path, text);
    let thrown: unknown;
    try { writeUnclassifiedLedger(path, []); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(UnreadableLedgerError);
    expect((thrown as Error).message).toStartWith(`gen-parity-unclassified: ${path} ${reason}`);
    expect((thrown as Error).message).toEndWith("repair it by hand, nothing was written");
    expect(readFileSync(path, "utf8")).toBe(text);
  }
  // A directory in the ledger's place cannot be read either.
  const directory = join(root, "ledger-dir.json");
  mkdirSync(directory);
  expect(() => writeUnclassifiedLedger(directory, [])).toThrow(UnreadableLedgerError);
});
