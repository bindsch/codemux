// The two `ps` reads that do not block, run for real through the bounded
// read (src/bounded-exit.ts). They are the macOS path; Linux has the same
// `/bin/ps` with the same columns, so the platform name alone is replaced.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { processTableReadable, readProcessGroupStates, sampleProcessTable } from "../src/process-table.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => { Object.defineProperty(process, "platform", { ...platform, value: "darwin" }); });
afterEach(() => { Object.defineProperty(process, "platform", platform); });
/** On Linux `-x` adds the processes without a terminal to the group's. */
const onMac = platform.value === "darwin";
/** Also false where a sandbox denies the spawn of `/bin/ps`. */
const hasPs = existsSync("/bin/ps") && processTableReadable();

test.skipIf(!hasPs)("a sample of the process table holds this process and its child", async () => {
  const child = Bun.spawn(["/bin/sleep", "30"], { stdio: ["ignore", "ignore", "ignore"] });
  try {
    const table = await sampleProcessTable();
    expect(table.has(process.pid)).toBe(true);
    expect(table.has(child.pid)).toBe(true);
  } finally { child.kill("SIGKILL"); await child.exited; }
}, 60_000);

test.skipIf(!hasPs)("the states of a group are read while it lives, and none after it is gone", async () => {
  const child = Bun.spawn(["/bin/sleep", "30"], { stdio: ["ignore", "ignore", "ignore"], detached: true });
  try {
    const states = await readProcessGroupStates(child.pid);
    expect(states!.length).toBeGreaterThan(0);
    if (onMac) expect(states).toHaveLength(1);
    expect(states![0]).toMatch(/^[A-Z]/);
  } finally { child.kill("SIGKILL"); await child.exited; }
  if (onMac) expect(await readProcessGroupStates(child.pid)).toEqual([]);
}, 60_000);
