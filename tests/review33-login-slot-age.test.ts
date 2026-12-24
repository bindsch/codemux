import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireSlot, UNVERIFIED_SLOT_STALE_MS, type SlotHandle, type SlotTimeout } from "../src/login-slots.js";
import type { ProcessTable } from "../src/process-table.js";

const root = mkdtempSync(join(tmpdir(), "codemux-slot-age-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const held = (slot: SlotHandle | SlotTimeout): SlotHandle => {
  if ("timedOut" in slot) throw new Error("expected a slot");
  return slot;
};

test("a slot taken after a long wait is as old as its taking, so a waiter that cannot read the process table does not take it too", async () => {
  const directory = join(root, "slots");
  const first = held(await acquireSlot({ directory, limit: 1, waitMs: 1_000, owner: { pid: process.pid, start: "first" } }));
  let waiting = false;
  const second = acquireSlot({
    directory, limit: 1, waitMs: 10_000, pollMs: 20, owner: { pid: process.pid, start: "second" }, onWait: () => { waiting = true; },
    // The first owner is alive and identified, so the second one waits.
    table: () => new Map([[process.pid, { start: "first" }]]) as unknown as ProcessTable,
  });
  while (!waiting) await Bun.sleep(5);
  // The waiter's private file is as old as a wait longer than the stale age.
  const claim = readdirSync(directory).find((name) => name.startsWith(".claim-"))!;
  const old = new Date(Date.now() - 2 * UNVERIFIED_SLOT_STALE_MS);
  utimesSync(join(directory, claim), old, old);
  first.release();
  const slot = held(await second);
  expect(Date.now() - statSync(slot.path).mtimeMs).toBeLessThan(UNVERIFIED_SLOT_STALE_MS / 10);
  // The next waiter's process-table read comes back empty.
  const third = await acquireSlot({
    directory, limit: 1, waitMs: 300, pollMs: 30, owner: { pid: process.pid, start: "third" },
    alive: () => true, table: () => new Map() as ProcessTable,
  });
  expect(third).toEqual({ timedOut: true, inUse: 1 });
  slot.release();
  expect(readdirSync(directory)).toEqual([]);
});
