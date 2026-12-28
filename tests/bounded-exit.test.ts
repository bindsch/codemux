// A wait for a killed child ends although the child does not exit (review of
// 2026-12-28, edges 1): a process in an uninterruptible system call ignores
// SIGKILL, and a pipe another process holds stays open.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { boundedExit, readBoundedOutput } from "../src/bounded-exit.js";
import { guardedWait } from "../src/process-guarded-wait.js";
import { collectProcessGroupStates } from "../src/process-table.js";
import { SessionProcess } from "../src/session/process.js";

const never = new Promise<never>(() => {});
const openPipe = (): ReadableStream<Uint8Array> => new ReadableStream<Uint8Array>({});
const textPipe = (text: string): ReadableStream<Uint8Array> => new Response(text).body!;

test("a group read ends at its bound although ps neither exits nor closes its output", async () => {
  const signals: string[] = [];
  const states = await collectProcessGroupStates({ stdout: openPipe(), exited: never, kill: (signal) => signals.push(signal) }, 20);
  expect(states).toBeNull();
  expect(signals).toEqual(["SIGKILL"]);
}, 2_000);

test("a read ends at its bound when only the exit or only the output is missing", async () => {
  expect(await readBoundedOutput({ stdout: textPipe("S\n"), exited: never, kill: () => {} }, 20)).toBeNull();
  expect(await readBoundedOutput({ stdout: openPipe(), exited: Promise.resolve(0), kill: () => {} }, 20)).toBeNull();
  // A kill that throws (the child is gone) does not reach the caller.
  expect(await readBoundedOutput({ stdout: openPipe(), exited: never, kill: () => { throw new Error("ESRCH"); } }, 20)).toBeNull();
}, 2_000);

// Review of 2026-12-28, round 4: the failed read ended the wait and with it
// the timer that was to kill the child.
test("a child whose output cannot be read is killed", async () => {
  const calls: string[] = [];
  const broken = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error("EIO")); } });
  expect(await readBoundedOutput({ stdout: broken, exited: never, kill: (signal) => { calls.push(signal); }, unref: () => { calls.push("unref"); } }, 60_000)).toBeNull();
  expect(calls).toEqual(["SIGKILL", "unref"]);
}, 2_000);

test("a read that comes in time is returned and nothing is killed", async () => {
  let killed = false;
  expect(await readBoundedOutput({ stdout: textPipe("S\n"), exited: Promise.resolve(0), kill: () => { killed = true; } }, 1_000))
    .toEqual({ stdout: "S\n", exitCode: 0 });
  expect(killed).toBe(false);
});

test("a child's exit is bounded only from its SIGKILL", async () => {
  const stuck = boundedExit<string>(never, () => "unsettled", {});
  expect(await Promise.race([stuck.exited, Bun.sleep(30).then(() => "waiting")])).toBe("waiting");
  stuck.killed(10);
  stuck.killed(60_000); // the first call's clock stands
  expect(await stuck.exited).toBe("unsettled");
  const ended = boundedExit(Promise.resolve("ended"), () => "unsettled", {});
  ended.killed(0);
  expect(await ended.exited).toBe("ended");
}, 2_000);

/** A real child whose `exited` never settles, as one the kernel cannot end. */
const unkillable = (child: ReturnType<typeof Bun.spawn>): ReturnType<typeof Bun.spawn> => new Proxy(child, {
  get: (target, key) => {
    if (key === "exited") return never;
    const value = Reflect.get(target, key, target) as unknown;
    return typeof value === "function" ? value.bind(target) : value;
  },
});

/** Runs `body` with unscaled bounds. */
async function unscaled<T>(body: () => Promise<T>): Promise<T> {
  const factor = process.env.CODEMUX_THROTTLE_FACTOR;
  process.env.CODEMUX_THROTTLE_FACTOR = "off";
  try { return await body(); }
  finally { if (factor === undefined) delete process.env.CODEMUX_THROTTLE_FACTOR; else process.env.CODEMUX_THROTTLE_FACTOR = factor; }
}

test("an interactive wait returns after its SIGKILL although the child never reports an exit", async () => {
  const spawn = () => unkillable(Bun.spawn(["/bin/sleep", "30"], { stdio: ["ignore", "ignore", "ignore"], detached: true }));
  expect(await unscaled(() => guardedWait(spawn, 50))).toBe(124);
}, 60_000);

for (const stop of ["requestStop", "escalateStop"] as const) {
  test(`a session child's exit resolves after the SIGKILL of ${stop} although the child never reports one`, async () => {
    const spawn = Bun.spawn;
    let proc: SessionProcess;
    Bun.spawn = ((...args: Parameters<typeof spawn>) => unkillable(spawn(...args))) as typeof spawn;
    try {
      proc = new SessionProcess({ command: ["/bin/sleep", "30"], cwd: import.meta.dir, env: { PATH: "/usr/bin:/bin" }, graceMs: 20, onLine: () => {}, onFatal: () => {} });
    } finally { Bun.spawn = spawn; }
    await unscaled(async () => {
      proc[stop]();
      expect(await proc.exited).toEqual({ code: null, signal: "SIGKILL" });
      await proc.settled;
    });
  }, 60_000);
}

test("every wait on a child's exit is one of the bounded or unkilled ones", () => {
  // `<file>: <count>` of `.exited` read outside comments. A new site must be
  // judged here: what bounds the wait once the child was killed.
  const JUDGED: Record<string, [number, string]> = {
    "src/bounded-exit.ts": [1, "the bound itself"],
    "src/check-tui.ts": [7, "each wait is `within` a limit, or watches without waiting"],
    "src/cli-runtime.ts": [1, "a non-interactive launch without a timeout: nothing is killed"],
    "src/experiment-server.ts": [3, "the drain races the give-up of the same termination"],
    "src/hermetic-session-canary-driver.ts": [1, "races the give-up timer"],
    "src/process-guarded-wait.ts": [2, "boundedExit"],
    "src/process-run-stdin.ts": [1, "watches, nothing waits"],
    "src/process-runner.ts": [5, "races exitGiveUp; the others watch"],
    "src/process-stdin-repeat.ts": [1, "watches, nothing waits"],
    "src/process-stdin.ts": [1, "watches, nothing waits"],
    "src/process-tree.ts": [1, "watches, nothing waits"],
    "src/session/process.ts": [5, "boundedExit; every session driver waits on this class"],
    "src/tool-loop/mcp-stdio.ts": [3, "exitedWithin a limit, or watches"],
    "scripts/live-gate/runner.ts": [2, "races abandonedExit"],
  };
  const root = join(import.meta.dir, "..");
  const found: Record<string, number> = {};
  for (const folder of ["src", "scripts"]) for (const name of readdirSync(join(root, folder), { recursive: true, encoding: "utf8" })) {
    if (!name.endsWith(".ts")) continue;
    const file = join(folder, name);
    const lines = readFileSync(join(root, file), "utf8").split("\n").filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line));
    const count = lines.join("\n").match(/\.exited\b/g)?.length ?? 0;
    // A session driver's child is a SessionProcess, whose `exited` is bounded there.
    if (count > 0 && !(file.startsWith("src/session/") && file !== "src/session/process.ts")) found[file] = count;
  }
  expect(found).toEqual(Object.fromEntries(Object.entries(JUDGED).map(([file, [count]]) => [file, count])));
});
