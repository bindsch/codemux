import { describe, expect, test } from "bun:test";
import { chmodSync, closeSync, mkdtempSync, openSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig } from "../src/config.js";
import { tryExclusiveFlock } from "../src/flock.js";
import { TIMEOUT_EXIT_CODE } from "../src/process-runner.js";
import {
  acquireRunSlot,
  launchInRunSlot,
  resolveRunSlots,
  runSlotDirectory,
  type RunSlot,
} from "../src/run-slots.js";
import type { BaseAdapter } from "../src/adapters/base.js";
import { emptyUsage } from "../src/result-envelope/common.js";
import type { CodemuxResultBlock, RunRequest, RunResult } from "../src/types.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "codemux-run-slots-"));
}

const fastSleep = (ms: number) => new Promise<void>((done) => setTimeout(done, Math.min(ms, 10)));

describe("run slot count", () => {
  test("the variable overrides the config, and 0 or off removes the cap", () => {
    expect(resolveRunSlots(undefined, {})).toBeNull();
    expect(resolveRunSlots(8, {})).toBe(8);
    expect(resolveRunSlots(8, { CODEMUX_RUN_SLOTS: "3" })).toBe(3);
    expect(resolveRunSlots(8, { CODEMUX_RUN_SLOTS: "0" })).toBeNull();
    expect(resolveRunSlots(8, { CODEMUX_RUN_SLOTS: "off" })).toBeNull();
    expect(resolveRunSlots(8, { CODEMUX_RUN_SLOTS: " " })).toBe(8);
    expect(resolveRunSlots(undefined, { CODEMUX_RUN_SLOTS: "2" })).toBe(2);
  });

  test("an invalid variable is refused", () => {
    for (const value of ["-1", "1.5", "many", "257"]) {
      expect(() => resolveRunSlots(8, { CODEMUX_RUN_SLOTS: value })).toThrow("CODEMUX_RUN_SLOTS must be");
    }
  });

  test("the config key accepts an integer from 1 to 256 and refuses anything else", () => {
    const dir = tempDir();
    const path = join(dir, "config.yaml");
    try {
      writeFileSync(path, "runSlots: 8\n");
      expect(loadConfig(path).runSlots).toBe(8);
      writeFileSync(path, "defaultAgent: claude\n");
      expect(loadConfig(path).runSlots).toBeUndefined();
      for (const bad of ["0", "1.5", "300", "eight", "false"]) {
        writeFileSync(path, `runSlots: ${bad}\n`);
        expect(() => loadConfig(path)).toThrow(ConfigError);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the slot directory is per user and machine: the runtime directory or the account's home, never a shared directory", () => {
    expect(runSlotDirectory("/h", "darwin")).toBe("/h/Library/Application Support/codemux/run-slots");
    // Regression (review round 8): on Linux the pool sat in the home
    // directory, which an NFS home shares across hosts.
    expect(runSlotDirectory("/h", "linux", 1234, "/nonexistent-runtime", "host-a")).toBe("/h/.local/state/codemux/run-slots/host-a");
    expect(runSlotDirectory("/h", "linux", 1234, "/nonexistent-runtime", "host-b")).toBe("/h/.local/state/codemux/run-slots/host-b");
    for (const [name, part] of [["a/../b", "a_.._b"], ["..", "localhost"], ["", "localhost"]] as const) {
      expect(runSlotDirectory("/h", "linux", 1234, "/nonexistent-runtime", name)).toBe(`/h/.local/state/codemux/run-slots/${part}`);
    }
    // Regression (review of 2026-12-28, round 5): without a runtime
    // directory the pool had a predictable name in /tmp, which another user
    // could create first, and the run then launched without the cap.
    // The runtime directory is on local disk and comes first.
    // A directory this user owns stands in for /run/user/<uid>: tmpdir()
    // itself is root's /tmp on Linux CI.
    const uid = userInfo().uid;
    const runtime = mkdtempSync(join(tmpdir(), "codemux-runtime-"));
    try {
      expect(runSlotDirectory("/h", "linux", uid + 1, runtime, "m")).toBe("/h/.local/state/codemux/run-slots/m");
      expect(runSlotDirectory("/h", "linux", uid, runtime)).toBe(join(runtime, "codemux-run-slots"));
      expect(() => runSlotDirectory(null, "linux", uid + 1, runtime)).toThrow("no runtime directory");
      expect(() => runSlotDirectory(null, "darwin", uid, runtime)).toThrow("user database");
    } finally {
      rmSync(runtime, { recursive: true, force: true });
    }
    // Regression (review 2026-12-16): the pool followed $HOME, so callers
    // with private homes each got their own pool.
    const previous = process.env.HOME;
    process.env.HOME = "/somewhere/else";
    try {
      expect(runSlotDirectory()).toBe(runSlotDirectory(userInfo().homedir));
      expect(runSlotDirectory()).not.toContain("/somewhere/else");
    } finally {
      process.env.HOME = previous;
    }
  });
});

describe("acquiring a run slot", () => {
  test("twenty concurrent runs never hold more than eight slots", async () => {
    // Regression: each fan-out sized its concurrency alone, and together
    // they put 40 agent processes on the laptop (2026-11-30).
    const directory = tempDir();
    let running = 0;
    let peak = 0;
    try {
      await Promise.all(Array.from({ length: 20 }, async () => {
        const slot = await acquireRunSlot({ slots: 8, directory, sleep: fastSleep });
        expect(slot).not.toBeNull();
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((done) => setTimeout(done, 30));
        running -= 1;
        slot!.release();
      }));
      expect(peak).toBe(8);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("a waiting run announces once and gets the first freed slot", async () => {
    const directory = tempDir();
    const notices: number[] = [];
    try {
      const first = (await acquireRunSlot({ slots: 1, directory }))!;
      const waiting = acquireRunSlot({ slots: 1, directory, sleep: fastSleep, onWait: (n) => notices.push(n) });
      await new Promise((done) => setTimeout(done, 50));
      first.release();
      first.release(); // a second release is harmless
      const second = await waiting;
      expect(second?.index).toBe(0);
      expect(second!.waitedMs).toBeGreaterThan(0);
      expect(notices).toEqual([1]);
      second!.release();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("the wait ends with null at the timeout", async () => {
    const directory = tempDir();
    try {
      const held = (await acquireRunSlot({ slots: 1, directory }))!;
      let now = 0;
      const slept: number[] = [];
      const result = await acquireRunSlot({
        slots: 1, directory, timeoutMs: 1_200, now: () => now,
        sleep: async (ms) => { slept.push(ms); now += ms; },
      });
      expect(result).toBeNull();
      expect(slept).toEqual([500, 500, 200]);
      held.release();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("a slot held by a process that dies is free again", async () => {
    const directory = tempDir();
    let holder: ReturnType<typeof Bun.spawn> | undefined;
    const descriptors: number[] = [];
    try {
      holder = Bun.spawn([process.execPath, "-e", `
        const { openSync } = require("node:fs");
        const { tryExclusiveFlock } = require(${JSON.stringify(join(import.meta.dir, "../src/flock.ts"))});
        const fd = openSync(${JSON.stringify(join(directory, "slot-0.lock"))}, "a", 0o600);
        if (!tryExclusiveFlock(fd)) process.exit(3);
        console.log("held");
        setInterval(() => {}, 1000);
      `], { stdout: "pipe", stderr: "inherit" });
      const reader = (holder.stdout as ReadableStream<Uint8Array>).getReader();
      const { value } = await reader.read();
      expect(new TextDecoder().decode(value)).toContain("held");
      const probe = openSync(join(directory, "slot-0.lock"), "a");
      descriptors.push(probe);
      expect(tryExclusiveFlock(probe)).toBe(false);
      holder.kill("SIGKILL");
      await holder.exited;
      const slot = await acquireRunSlot({ slots: 1, directory, timeoutMs: 2_000, sleep: fastSleep });
      expect(slot?.index).toBe(0);
      slot?.release();
    } finally {
      // Regression (review round 6): a failed assertion left the holder
      // running and the probe descriptor open.
      holder?.kill("SIGKILL");
      for (const fd of descriptors) closeSync(fd);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("a directory others may write is made private", async () => {
    const directory = tempDir();
    try {
      chmodSync(directory, 0o777);
      (await acquireRunSlot({ slots: 1, directory }))!.release();
      expect(statSync(directory).mode & 0o077).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("a timer that resumes after the deadline takes no slot", async () => {
    // Regression (review 2026-12-16): the slot was tried before the
    // deadline check, so a late timer launched after the timeout.
    const directory = tempDir();
    try {
      const held = (await acquireRunSlot({ slots: 1, directory }))!;
      let now = 0;
      const result = await acquireRunSlot({
        slots: 1, directory, timeoutMs: 1_000, now: () => now,
        sleep: async () => { now += 1_500; held.release(); },
      });
      expect(result).toBeNull();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("a slot path that is a link or a FIFO is refused, never followed or waited on", async () => {
    // Regression (review 2026-12-16): "a" mode followed links and a FIFO
    // blocked the open before any timeout.
    const directory = tempDir();
    try {
      symlinkSync(join(directory, "elsewhere"), join(directory, "slot-0.lock"));
      await expect(acquireRunSlot({ slots: 1, directory, timeoutMs: 100 })).rejects.toThrow();
      rmSync(join(directory, "slot-0.lock"));
      Bun.spawnSync(["mkfifo", join(directory, "slot-0.lock")]);
      await expect(acquireRunSlot({ slots: 1, directory, timeoutMs: 100 })).rejects.toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("a path that is not a directory is refused", async () => {
    const directory = tempDir();
    try {
      const file = join(directory, "file");
      writeFileSync(file, "");
      await expect(acquireRunSlot({ slots: 1, directory: join(file, "sub") })).rejects.toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("launching in a run slot", () => {
  const adapter = {} as BaseAdapter;
  const ok: RunResult = { stdout: "answer", stderr: "", exitCode: 0, success: true };

  function slot(waitedMs: number, released: { count: number }): RunSlot {
    return { index: 0, waitedMs, waited: waitedMs > 0, release: () => { released.count += 1; } };
  }

  test("without a cap the launch runs directly", async () => {
    let acquired = false;
    const result = await launchInRunSlot(undefined, adapter, { timeoutMs: 1_000 } as RunRequest,
      { sandbox: false, requestedAutonomy: "read-only", timeoutMs: 1_000 },
      { environment: {}, acquire: async () => { acquired = true; return null; }, launch: async () => ok });
    expect(acquired).toBe(false);
    expect(result).toBe(ok);
  });

  test("an invalid CODEMUX_RUN_SLOTS is refused under --print-sandbox too", async () => {
    // Regression (review round 7): --print-sandbox skipped the check.
    await expect(launchInRunSlot(2, adapter, {} as RunRequest,
      { sandbox: true, requestedAutonomy: "read-only", printSandbox: true },
      { environment: { CODEMUX_RUN_SLOTS: "invalid" }, directory: "/x", launch: async () => ok }))
      .rejects.toThrow("CODEMUX_RUN_SLOTS must be");
  });

  test("--print-sandbox takes no slot", async () => {
    let acquired = false;
    await launchInRunSlot(2, adapter, {} as RunRequest,
      { sandbox: true, requestedAutonomy: "read-only", printSandbox: true },
      { environment: {}, acquire: async () => { acquired = true; return null; }, launch: async () => ok });
    expect(acquired).toBe(false);
  });

  test("the wait is taken off the run's timeout and the slot is freed", async () => {
    const released = { count: 0 };
    const request = { timeoutMs: 600_000 } as RunRequest;
    let launchedWith: number | undefined;
    const result = await launchInRunSlot(2, adapter, request,
      { sandbox: false, requestedAutonomy: "read-only", timeoutMs: 600_000 },
      {
        environment: {}, directory: "/nonexistent-codemux-slots",
        acquire: async () => slot(100_000, released),
        launch: async (_a, _r, options) => { launchedWith = options.timeoutMs; return ok; },
      });
    expect(result).toBe(ok);
    expect(launchedWith).toBe(500_000);
    // Regression (review round 3): the caller's request is never modified.
    expect(request.timeoutMs).toBe(600_000);
    expect(released.count).toBe(1);
  });

  test("a run whose wait used its whole timeout exits 124 without launching", async () => {
    // Regression (review 2026-12-16): the launch got at least one second
    // more, so the run outlived its --timeout.
    const released = { count: 0 };
    let launched = false;
    const result = await launchInRunSlot(2, adapter, { timeoutMs: 1_000 } as RunRequest,
      { sandbox: false, requestedAutonomy: "read-only", timeoutMs: 1_000 },
      {
        environment: {}, directory: "/nonexistent-codemux-slots",
        acquire: async () => slot(1_000, released),
        launch: async () => { launched = true; return ok; },
      });
    expect(launched).toBe(false);
    expect(result.exitCode).toBe(TIMEOUT_EXIT_CODE);
    expect(released.count).toBe(1);
  });

  test("the agent's own codemux runs are exempt while its parent holds a slot", async () => {
    // Regression (review 2026-12-16): a nested `codemux run` waited for the
    // slot its own parent held, until its timeout. Regression (review round
    // 6): the exemption was written to this process's environment, where a
    // concurrent launch read it and skipped the cap; it now rides the
    // launch options to the child alone.
    const released = { count: 0 };
    const environment: NodeJS.ProcessEnv = { CODEMUX_RUN_SLOTS: "4" };
    const seen: Array<boolean | undefined> = [];
    await launchInRunSlot(2, adapter, {} as RunRequest,
      { sandbox: false, requestedAutonomy: "read-only" },
      {
        environment, directory: "/nonexistent-codemux-slots",
        acquire: async () => slot(0, released),
        launch: async (_a, _r, o) => { seen.push(o.runSlotHeld); return ok; },
      });
    expect(seen).toEqual([true]);
    expect(environment.CODEMUX_RUN_SLOTS).toBe("4");
    // An acquisition failure launches uncapped and holds nothing.
    await launchInRunSlot(2, adapter, {} as RunRequest, { sandbox: false, requestedAutonomy: "read-only" },
      { environment, directory: "/x", warn: () => {}, acquire: async () => { throw new Error("gone"); },
        launch: async (_a, _r, o) => { seen.push(o.runSlotHeld); return ok; } });
    expect(seen).toEqual([true, false]);
  });

  test("a concurrent launch in the same process still takes a slot", async () => {
    const environment: NodeJS.ProcessEnv = {};
    let acquisitions = 0;
    let releaseFirst!: () => void;
    const first = launchInRunSlot(1, adapter, {} as RunRequest, { sandbox: false, requestedAutonomy: "read-only" },
      { environment, directory: "/x", acquire: async () => { acquisitions += 1; return slot(0, { count: 0 }); },
        launch: () => new Promise((done) => { releaseFirst = () => done(ok); }) });
    await new Promise((done) => setTimeout(done, 5));
    await launchInRunSlot(1, adapter, {} as RunRequest, { sandbox: false, requestedAutonomy: "read-only" },
      { environment, directory: "/x", acquire: async () => { acquisitions += 1; return slot(0, { count: 0 }); },
        launch: async () => ok });
    releaseFirst();
    await first;
    expect(acquisitions).toBe(2);
  });

  test("the exemption reaches the environment the agent is launched with", async () => {
    // Regression (review round 2): the child environment is rebuilt from an
    // allowlist that dropped CODEMUX_RUN_SLOTS, so nested runs still waited.
    const { getAdapter } = await import("../src/adapters/index.js");
    const { sanitizeEnvironment } = await import("../src/environment.js");
    const { AGENT_IDS } = await import("../src/types.js");
    for (const id of AGENT_IDS) {
      expect(sanitizeEnvironment(id, { CODEMUX_RUN_SLOTS: "0" }).CODEMUX_RUN_SLOTS).toBe("0");
    }
    for (const id of ["claude", "codex"] as const) {
      const child = getAdapter(id).buildExecutionEnv({ CODEMUX_RUN_SLOTS: "0" } as never, [], {});
      expect((child as Record<string, string>).CODEMUX_RUN_SLOTS).toBe("0");
    }
  });

  test("a --result-json run that finds no slot prints codemux's timeout envelope", async () => {
    // Regression (review round 3): passing an empty result through the real
    // adapters' parsers printed no JSON at all.
    const { getAdapter } = await import("../src/adapters/index.js");
    for (const id of ["claude", "codex", "kimi", "agy"] as const) {
      const result = await launchInRunSlot(2, getAdapter(id), { agent: id, resultJson: true } as RunRequest,
        { sandbox: false, requestedAutonomy: "read-only", timeoutMs: 30_000 },
        { environment: {}, directory: "/x", acquire: async () => null, launch: async () => ok });
      expect(result.exitCode).toBe(TIMEOUT_EXIT_CODE);
      // Regression (review round 12): the envelope lacked the codemux
      // block's declared fields, so it was not a CodemuxResultBlock.
      const codemux: CodemuxResultBlock = {
        agent: id, model: null, served_model: null, model_alias: null, labels: null, usage: emptyUsage(),
        session_id: null, recording: null, failure_code: "run_slot_timeout", final_message: null,
        truncated: false, timeout_seconds: 30,
      };
      expect(JSON.parse(result.stdout)).toEqual({ is_error: true, result: null, codemux });
    }
    const plain = await launchInRunSlot(2, adapter, { agent: "claude" } as RunRequest,
      { sandbox: false, requestedAutonomy: "read-only", timeoutMs: 30_000 },
      { environment: {}, directory: "/x", acquire: async () => null, launch: async () => ok });
    expect(plain.stdout).toBe("");
  });

  test("a frozen request launches after a wait, on a copy with the shorter timeout", async () => {
    const request = Object.freeze({ timeoutMs: 10_000 }) as RunRequest;
    let launched: RunRequest | undefined;
    await launchInRunSlot(2, adapter, request, { sandbox: false, requestedAutonomy: "read-only", timeoutMs: 10_000 },
      { environment: {}, directory: "/x", now: () => 0, acquire: async () => slot(4_000, { count: 0 }),
        launch: async (_a, r) => { launched = r; return ok; } });
    expect(launched?.timeoutMs).toBe(6_000);
    expect(request.timeoutMs).toBe(10_000);
  });

  test("time spent before an acquisition error still counts against the timeout", async () => {
    let now = 0;
    let launchedWith: number | undefined;
    await launchInRunSlot(2, adapter, {} as RunRequest, { sandbox: false, requestedAutonomy: "read-only", timeoutMs: 1_000 },
      { environment: {}, directory: "/x", warn: () => {}, now: () => now,
        acquire: async () => { now += 300; throw new Error("gone"); },
        launch: async (_a, _r, o) => { launchedWith = o.timeoutMs; return ok; } });
    expect(launchedWith).toBe(700);
    const late = await launchInRunSlot(2, adapter, {} as RunRequest, { sandbox: false, requestedAutonomy: "read-only", timeoutMs: 1_000 },
      { environment: {}, directory: "/x", warn: () => {}, now: () => now,
        acquire: async () => { now += 2_000; throw new Error("gone"); }, launch: async () => ok });
    expect(late.exitCode).toBe(TIMEOUT_EXIT_CODE);
  });

  test("unusable slot files warn and launch without the cap", async () => {
    const lines: string[] = [];
    const result = await launchInRunSlot(2, adapter, {} as RunRequest,
      { sandbox: false, requestedAutonomy: "read-only" },
      {
        environment: {}, directory: "/x", warn: (line) => lines.push(line),
        acquire: async () => { throw new Error("read-only file system"); },
        launch: async () => ok,
      });
    expect(result).toBe(ok);
    expect(lines.join("")).toContain("run slots are unavailable (read-only file system); launching without the cap");
  });

  test("the waiting notice goes through the warning line", async () => {
    const lines: string[] = [];
    await launchInRunSlot(2, adapter, {} as RunRequest, { sandbox: false, requestedAutonomy: "read-only" },
      {
        environment: {}, directory: "/x", warn: (line) => lines.push(line),
        acquire: async (options) => { options.onWait?.(2); return slot(0, { count: 0 }); },
        launch: async () => ok,
      });
    expect(lines).toEqual(["codemux: all 2 run slots are in use; waiting for one (CODEMUX_RUN_SLOTS=0 skips the limit)\n"]);
  });

  test("the slot is freed when the launch throws", async () => {
    const released = { count: 0 };
    await expect(launchInRunSlot(2, adapter, {} as RunRequest,
      { sandbox: false, requestedAutonomy: "read-only" },
      {
        environment: {}, directory: "/nonexistent-codemux-slots",
        acquire: async () => slot(0, released),
        launch: async () => { throw new Error("boom"); },
      })).rejects.toThrow("boom");
    expect(released.count).toBe(1);
  });

  test("no free slot within the timeout is a timeout result", async () => {
    const result = await launchInRunSlot(2, adapter, {} as RunRequest,
      { sandbox: false, requestedAutonomy: "read-only", timeoutMs: 30_000 },
      { environment: {}, directory: "/nonexistent-codemux-slots", acquire: async () => null, launch: async () => ok });
    expect(result.exitCode).toBe(TIMEOUT_EXIT_CODE);
    expect(result.timedOut).toBe(true);
    expect(result.stderr).toContain("no run slot became free within the 30 s timeout");
  });

  test("a fractional timeout is reported as given", async () => {
    // Regression (review round 4): 1.5 s read "2 s" and 0.1 s read "0 s".
    for (const [ms, text] of [[1_500, "1.5 s"], [100, "0.1 s"]] as const) {
      const result = await launchInRunSlot(2, adapter, {} as RunRequest,
        { sandbox: false, requestedAutonomy: "read-only", timeoutMs: ms },
        { environment: {}, directory: "/x", acquire: async () => null, launch: async () => ok });
      expect(result.stderr).toContain(`within the ${text} timeout`);
    }
  });

});

describe("run slots under an owner-stripping umask", () => {
  test("the directory and slot files stay usable, and a mode-0000 directory is repaired", async () => {
    // Regression (review round 11): under umask 0700 the directory and slot
    // files came out mode 0000, every acquisition failed with EACCES, and
    // runs fell back to no cap.
    const root = mkdtempSync(join(tmpdir(), "codemux-umask-"));
    const previous = process.umask(0o700);
    try {
      const directory = join(root, "slots");
      const slot = await acquireRunSlot({ slots: 1, directory });
      expect(slot).not.toBeNull();
      slot!.release();
      expect(statSync(directory).mode & 0o777).toBe(0o700);
      expect(statSync(join(directory, "slot-0.lock")).mode & 0o777).toBe(0o600);
      chmodSync(directory, 0o000);
      const again = await acquireRunSlot({ slots: 1, directory });
      expect(again).not.toBeNull();
      again!.release();
      expect(statSync(directory).mode & 0o777).toBe(0o700);
    } finally {
      process.umask(previous);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
