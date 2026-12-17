import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BaseAdapter } from "../src/adapters/base.js";
import { firstLoadable, LINUX_LIBC_NAMES } from "../src/flock.js";
import { launchInRunSlot, slotDirectoryOverride } from "../src/run-slots.js";
import type { RunRequest, RunResult } from "../src/types.js";
import { UsageRefusalError } from "../src/validation.js";

const ok: RunResult = { stdout: "", stderr: "", exitCode: 0, success: true };

describe("the C library behind the slot locks", () => {
  test("musl's libc.so is tried after glibc's libc.so.6", () => {
    // Regression (review round 12): only libc.so.6 was loaded, which musl
    // systems (Alpine) lack, so every capped run there went uncapped.
    expect(LINUX_LIBC_NAMES).toEqual(["libc.so.6", "libc.so"]);
    const tried: string[] = [];
    const opened = firstLoadable(LINUX_LIBC_NAMES, (name: string) => {
      tried.push(name);
      if (name === "libc.so.6") throw new Error("not found");
      return name;
    }, undefined);
    expect(opened).toBe("libc.so");
    expect(tried).toEqual(["libc.so.6", "libc.so"]);
    expect(() => firstLoadable(["a"], () => { throw new Error("last failure"); }, undefined)).toThrow("last failure");
  });
});

describe("the slot directory override", () => {
  test("CODEMUX_RUN_SLOT_DIR names the pool; a relative path is refused before any launch", async () => {
    // Regression (review round 12): a test of the CLI could reach only
    // the operator's real pool, whose busy slots could stall it.
    expect(slotDirectoryOverride({})).toBeUndefined();
    expect(slotDirectoryOverride({ CODEMUX_RUN_SLOT_DIR: " " })).toBeUndefined();
    expect(slotDirectoryOverride({ CODEMUX_RUN_SLOT_DIR: "/abs/pool" })).toBe("/abs/pool");
    expect(() => slotDirectoryOverride({ CODEMUX_RUN_SLOT_DIR: "pool" })).toThrow(UsageRefusalError);

    const root = mkdtempSync(join(tmpdir(), "codemux-pool-"));
    try {
      let launched = 0;
      const run = (environment: NodeJS.ProcessEnv) => launchInRunSlot(2, {} as BaseAdapter, { agent: "claude" } as RunRequest,
        { sandbox: false, requestedAutonomy: "read-only", timeoutMs: 5_000 },
        { environment, launch: async () => { launched += 1; return ok; } });
      await expect(run({ CODEMUX_RUN_SLOT_DIR: "relative/pool" })).rejects.toThrow("must be an absolute path");
      expect(launched).toBe(0);
      await run({ CODEMUX_RUN_SLOT_DIR: join(root, "pool") });
      expect(launched).toBe(1);
      expect(readdirSync(join(root, "pool"))).toEqual(["slot-0.lock"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
