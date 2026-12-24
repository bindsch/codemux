/**
 * The rule every record-based spend limit follows when its record cannot
 * be read: Kimi's wire logs, Cursor's chat store, agy's conversation
 * record and Claude Code's session records.
 *
 * A watch prices the requests a harness records and stops the harness at
 * the limit. A record that exists and cannot be read (past a size bound, a
 * link, a store that does not open) may hold any number of requests. A
 * watch that skipped it kept reading nothing and never stopped the run
 * (review 30). A file the harness is writing can be unreadable for a
 * moment, so one failed reading is not a verdict. A record that stays
 * unreadable for UNREADABLE_GRACE_MS is: the watch stops the harness and
 * the run fails with the reason.
 */

/** How long a spend record may stay unreadable before the limit counts as not kept. */
export const UNREADABLE_GRACE_MS = 3_000;

export class UnreadableRecord {
  /** Why the last reading could not read the record; null when it read it. */
  reason: string | null = null;
  private since: number | null = null;

  constructor(private readonly graceMs = UNREADABLE_GRACE_MS, private readonly now: () => number = Date.now) {}

  /** Notes one reading: `reason` is null when the record was read. Returns
   * true once the record has been unreadable for the whole grace time. */
  note(reason: string | null): boolean {
    if (reason === null) { this.reason = null; this.since = null; return false; }
    this.reason = reason;
    this.since ??= this.now();
    return this.now() - this.since >= this.graceMs;
  }

  /** Whether the last reading failed, so the next tick must read again whatever the record's size. */
  get pending(): boolean { return this.since !== null; }
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
