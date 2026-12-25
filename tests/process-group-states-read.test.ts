import { describe, expect, test } from "bun:test";
import { collectProcessGroupStates, processTableReadable, readProcessGroupStates } from "../src/process-table.js";

// CI on 213f302: the asynchronous one-group read had no test that ran it,
// so src/process-table.ts fell under the per-file coverage floor.

function standIn(script: string) {
  return Bun.spawn(["/bin/sh", "-c", script], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
}

describe("the one-group state read", () => {
  test("it returns each member's state column", async () => {
    expect(await collectProcessGroupStates(standIn("printf 'Ss\\nR+\\n'"), 5_000)).toEqual(["Ss", "R+"]);
  });

  test("exit 1 with no output is a group with no member", async () => {
    expect(await collectProcessGroupStates(standIn("exit 1"), 5_000)).toEqual([]);
  });

  test("another failure is an unreadable group", async () => {
    expect(await collectProcessGroupStates(standIn("exit 2"), 5_000)).toBeNull();
    expect(await collectProcessGroupStates(standIn("printf 'Ss\\n'; exit 1"), 5_000)).toBeNull();
  });

  test("a read that outlives its bound is killed and is unreadable", async () => {
    const ps = standIn("printf 'Ss\\n'; exec sleep 30");
    const started = Date.now();
    expect(await collectProcessGroupStates(ps, 100)).toBeNull();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await ps.exited).not.toBe(0);
  });

  test("a stream that fails is an unreadable group", async () => {
    const stdout = new ReadableStream<Uint8Array>({ start: (controller) => controller.error(new Error("broken")) });
    const read = collectProcessGroupStates({ stdout, exited: Promise.resolve(0), kill: () => {} }, 5_000);
    expect(await read).toBeNull();
  });

  test("a group id that is no positive process id is not read", async () => {
    for (const pgid of [0, -1, 1.5, Number.NaN, 2 ** 40]) expect(await readProcessGroupStates(pgid)).toBeNull();
  });

  test.skipIf(process.platform === "darwin")("no group is read off macOS", async () => {
    expect(await readProcessGroupStates(process.pid)).toBeNull();
  });

  // Skipped where the host denies process enumeration (a nested sandbox),
  // as the live-table test in process-table.test.ts is.
  test.skipIf(process.platform !== "darwin" || !processTableReadable())(
    "a live group on macOS is read as a list of states",
    async () => {
      const child = Bun.spawn(["/bin/sh", "-c", "exec sleep 30"], { stdout: "ignore", stderr: "ignore", stdin: "ignore", detached: true });
      try {
        // A detached child leads its own group, so the group has one member.
        const states = await readProcessGroupStates(child.pid);
        expect(states).not.toBeNull();
        expect(states!.length).toBeGreaterThanOrEqual(1);
      } finally {
        child.kill("SIGKILL");
        await child.exited;
      }
    }
  );
});
