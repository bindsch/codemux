import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireSlot, parseSlotRecord, UNREADABLE_SLOT_STALE_MS, type SlotHandle, type SlotTimeout } from "../src/login-slots.js";
import type { ProcessTable } from "../src/process-table.js";

const root = mkdtempSync(join(tmpdir(), "codemux-login-slots-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let counter = 0;
const directory = (): string => join(root, `slots-${counter++}`);
const held = (slot: SlotHandle | SlotTimeout): SlotHandle => {
  if ("timedOut" in slot) throw new Error("expected a slot");
  return slot;
};
const slotModule = join(import.meta.dir, "../src/login-slots.ts");

test("a slot record names the owner's pid, start token and a nonce", async () => {
  const dir = directory();
  const slot = held(await acquireSlot({ directory: dir, limit: 1, waitMs: 1_000 }));
  const record = parseSlotRecord(readFileSync(slot.path, "utf8"))!;
  expect(record.pid).toBe(process.pid);
  expect(record.start).not.toBe("");
  expect(record.nonce).toMatch(/^[0-9a-f-]{36}$/);
  slot.release();
  slot.release();
  expect(readdirSync(dir)).toEqual([]);
});

test("the limit holds: a launch over it waits, announces once, and times out with the count in use", async () => {
  const dir = directory();
  const first = held(await acquireSlot({ directory: dir, limit: 2, waitMs: 1_000 }));
  const second = held(await acquireSlot({ directory: dir, limit: 2, waitMs: 1_000 }));
  const waits: number[] = [];
  const started = performance.now();
  const third = await acquireSlot({ directory: dir, limit: 2, waitMs: 400, pollMs: 50, onWait: (inUse) => waits.push(inUse) });
  expect(third).toEqual({ timedOut: true, inUse: 2 });
  expect(waits).toEqual([2]);
  expect(performance.now() - started).toBeGreaterThanOrEqual(390);
  // Only the two slot files remain: the waiter's private file is removed.
  expect(readdirSync(dir).sort()).toEqual(["slot-0", "slot-1"]);
  first.release();
  second.release();
});

test("a waiter takes the slot a holder releases", async () => {
  const dir = directory();
  const first = held(await acquireSlot({ directory: dir, limit: 1, waitMs: 1_000 }));
  const waiting = acquireSlot({ directory: dir, limit: 1, waitMs: 5_000, pollMs: 20 });
  await Bun.sleep(100);
  first.release();
  const second = held(await waiting);
  expect(second.path).toBe(first.path);
  second.release();
});

test("a dead owner's slot is taken over; an old record of a live owner is not", async () => {
  const dir = directory();
  const owner = { pid: 4_000_001, start: "then" };
  const stale = held(await acquireSlot({ directory: dir, limit: 1, waitMs: 100, owner, alive: () => true }));
  // Age is not evidence: the record is a day old and its owner is alive.
  const old = new Date(Date.now() - 86_400_000);
  utimesSync(stale.path, old, old);
  const table: ProcessTable = new Map([[owner.pid, { ppid: 1, pgid: owner.pid, start: "then" }]]);
  expect(await acquireSlot({ directory: dir, limit: 1, waitMs: 150, pollMs: 30, alive: () => true, table: () => table,
    owner: { pid: 4_000_002, start: "now" } })).toEqual({ timedOut: true, inUse: 1 });
  // The owner's pid is gone: the slot is reclaimed at once.
  const taken = held(await acquireSlot({ directory: dir, limit: 1, waitMs: 150, pollMs: 30,
    alive: (pid) => pid !== owner.pid, owner: { pid: 4_000_002, start: "now" } }));
  expect(parseSlotRecord(readFileSync(taken.path, "utf8"))!.pid).toBe(4_000_002);
  // The displaced owner's release leaves the new owner's record alone.
  stale.release();
  expect(parseSlotRecord(readFileSync(taken.path, "utf8"))!.pid).toBe(4_000_002);
  taken.release();
  expect(readdirSync(dir)).toEqual([]);
});

test("a pid that now belongs to another process does not hold the slot", async () => {
  const dir = directory();
  const owner = { pid: 4_000_003, start: "first life" };
  held(await acquireSlot({ directory: dir, limit: 1, waitMs: 100, owner, alive: () => true }));
  const reused: ProcessTable = new Map([[owner.pid, { ppid: 1, pgid: owner.pid, start: "second life" }]]);
  const taken = held(await acquireSlot({ directory: dir, limit: 1, waitMs: 150, pollMs: 30, alive: () => true,
    table: () => reused, owner: { pid: 4_000_004, start: "now" } }));
  expect(parseSlotRecord(readFileSync(taken.path, "utf8"))!.pid).toBe(4_000_004);
  taken.release();
});

test("a file that is not a record holds the slot only until it is old", async () => {
  const dir = directory();
  held(await acquireSlot({ directory: dir, limit: 1, waitMs: 100 })).release();
  const path = join(dir, "slot-0");
  writeFileSync(path, "not a record");
  expect(await acquireSlot({ directory: dir, limit: 1, waitMs: 100, pollMs: 30 })).toEqual({ timedOut: true, inUse: 1 });
  const old = new Date(Date.now() - UNREADABLE_SLOT_STALE_MS - 5_000);
  utimesSync(path, old, old);
  held(await acquireSlot({ directory: dir, limit: 1, waitMs: 100, pollMs: 30 })).release();
});

test("the private files of a dead waiter are removed", async () => {
  const dir = directory();
  held(await acquireSlot({ directory: dir, limit: 1, waitMs: 100 })).release();
  writeFileSync(join(dir, ".claim-4000005-abc"), "{}");
  writeFileSync(join(dir, `.claim-${process.pid}-abc`), "{}");
  held(await acquireSlot({ directory: dir, limit: 1, waitMs: 100, alive: (pid) => pid === process.pid })).release();
  expect(readdirSync(dir)).toEqual([`.claim-${process.pid}-abc`]);
});

test("across processes at most `limit` hold a slot at once, and every process gets one", async () => {
  const dir = directory();
  const log = join(root, "cross.log");
  writeFileSync(log, "");
  const script = `
    import { appendFileSync } from "node:fs";
    import { acquireSlot } from ${JSON.stringify(slotModule)};
    const slot = await acquireSlot({ directory: ${JSON.stringify(dir)}, limit: 2, waitMs: 60000, pollMs: 20 });
    if ("timedOut" in slot) process.exit(3);
    appendFileSync(${JSON.stringify(log)}, "+\\n");
    await Bun.sleep(150);
    appendFileSync(${JSON.stringify(log)}, "-\\n");
    slot.release();
  `;
  const children = Array.from({ length: 8 }, () => Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "inherit" }));
  expect(await Promise.all(children.map((child) => child.exited))).toEqual(Array(8).fill(0));
  let now = 0, peak = 0, entered = 0;
  for (const mark of readFileSync(log, "utf8").split("\n")) {
    if (mark === "+") { now++; entered++; peak = Math.max(peak, now); }
    if (mark === "-") now--;
  }
  expect(entered).toBe(8);
  expect(peak).toBeLessThanOrEqual(2);
  expect(peak).toBeGreaterThanOrEqual(1);
  expect(readdirSync(dir)).toEqual([]);
}, 60_000);

test("a holder that is killed loses its slot to the next launch, and one that exits releases it", async () => {
  const dir = directory();
  const holder = (tail: string) => Bun.spawn([process.execPath, "-e", `
    import { acquireSlot } from ${JSON.stringify(slotModule)};
    const slot = await acquireSlot({ directory: ${JSON.stringify(dir)}, limit: 1, waitMs: 5000 });
    if ("timedOut" in slot) process.exit(3);
    console.log("held");
    ${tail}
  `], { stdout: "pipe", stderr: "inherit" });
  const ready = async (child: ReturnType<typeof holder>): Promise<void> => {
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("held");
    reader.releaseLock();
  };
  const killed = holder("await Bun.sleep(60000);");
  await ready(killed);
  expect(await acquireSlot({ directory: dir, limit: 1, waitMs: 200, pollMs: 40 })).toEqual({ timedOut: true, inUse: 1 });
  killed.kill("SIGKILL");
  await killed.exited;
  expect(existsSync(join(dir, "slot-0"))).toBe(true);
  held(await acquireSlot({ directory: dir, limit: 1, waitMs: 2_000, pollMs: 40 })).release();
  // process.exit skips finally blocks; the exit handler still releases.
  const exited = holder("process.exit(7);");
  await ready(exited);
  expect(await exited.exited).toBe(7);
  expect(readdirSync(dir)).toEqual([]);
}, 30_000);
