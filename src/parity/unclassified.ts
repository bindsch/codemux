/** PARITY-UNCLASSIFIED.json: harness differences that no parity cell
 * records yet. Every entry blocks the release, like a gap. An entry leaves
 * the file only when a cell records the difference (which then blocks as a
 * gap until it is implemented or the owner approves it) or the difference
 * is gone from the code.
 * - `refusals`: refusals in src/ bound to one harness that the refusal
 *   inventory ties to no gap cell. tests/parity-unclassified.test.ts
 *   requires this list to equal the scan of the source, so it cannot be
 *   emptied by hand.
 * - `open`: findings of a parity audit that have no cell yet, each with
 *   the place in the source it rests on. */
export interface UnclassifiedRefusalEntry { agent: string; file: string; message: string }
export interface OpenParityItem { id: string; summary: string; source: string }
export interface UnclassifiedLedger { refusals: UnclassifiedRefusalEntry[]; open: OpenParityItem[] }

const isText = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/** The ledger's entries, or the reason the file cannot be used. */
export function readUnclassified(value: unknown): { ledger: UnclassifiedLedger; errors: string[] } {
  const errors: string[] = [];
  const raw = value as { refusals?: unknown; open?: unknown } | null;
  const ledger: UnclassifiedLedger = { refusals: [], open: [] };
  if (raw === null || typeof raw !== "object" || !Array.isArray(raw.refusals) || !Array.isArray(raw.open)) {
    return { ledger, errors: ["PARITY-UNCLASSIFIED.json must hold an object with refusals and open arrays"] };
  }
  for (const entry of raw.refusals as Partial<UnclassifiedRefusalEntry>[]) {
    if (entry !== null && isText(entry?.agent) && isText(entry.file) && isText(entry.message)) ledger.refusals.push(entry as UnclassifiedRefusalEntry);
    else errors.push(`malformed unclassified refusal: ${JSON.stringify(entry)}`);
  }
  const ids = new Set<string>();
  for (const entry of raw.open as Partial<OpenParityItem>[]) {
    if (entry !== null && isText(entry?.id) && isText(entry.summary) && isText(entry.source) && !ids.has(entry.id)) {
      ids.add(entry.id);
      ledger.open.push(entry as OpenParityItem);
    } else errors.push(`malformed or duplicate open item: ${JSON.stringify(entry)}`);
  }
  return { ledger, errors };
}
