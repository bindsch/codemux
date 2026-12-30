import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { runBeside } from "../src/beside.js";
import { firstLoadable, LINUX_LIBC_NAMES } from "../src/flock.js";

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const run = (script: string, options: { timeoutMs?: number; stderr?: boolean } = {}) =>
  runBeside(["/bin/sh", "-c", script], { cwd: "/", env: { PATH: "/usr/bin:/bin" }, timeoutMs: options.timeoutMs ?? 10_000, stderr: options.stderr ?? false });

test("a program beside the agent answers with its exit code and output", async () => {
  expect(await run("echo out; echo err >&2; exit 3")).toEqual({ code: 3, output: "out\n" });
  expect((await run("echo out; echo err >&2", { stderr: true }))?.output).toBe("out\nerr\n");
});

test("one that does not end in time, or does not start, answers nothing", async () => {
  const from = performance.now();
  expect(await run("/bin/sleep 30", { timeoutMs: 200 })).toBeNull();
  expect(performance.now() - from).toBeLessThan(10_000);
  expect(await runBeside(["/no/such/program"], { cwd: "/", env: {}, timeoutMs: 1_000, stderr: false })).toBeNull();
});

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("what the program leaves in its group ends with it (review 2026-12-29)", async () => {
  const answer = await run("/bin/sleep 60 >/dev/null 2>&1 & echo $!; exit 0");
  const left = Number(answer?.output);
  expect(left).toBeGreaterThan(0);
  for (let i = 0; i < 40 && alive(left); i += 1) await Bun.sleep(25);
  expect(alive(left)).toBe(false);
});

test.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)("%s before codemux handles signals ends the program too, and codemux by that signal (review 2026-12-29)", async (signal) => {
  const parent = Bun.spawn([process.execPath, "-e", `
    const { runBeside } = require(${JSON.stringify(join(import.meta.dir, "../src/beside.ts"))});
    const { readFileSync } = require("node:fs");
    const file = ${JSON.stringify(join(import.meta.dir, "../scratch"))} + "/beside-" + process.pid;
    void runBeside(["/bin/sh", "-c", "echo $$ > " + file + "; exec /bin/sleep 60"], { cwd: "/", env: { PATH: "/usr/bin:/bin" }, timeoutMs: 60000, stderr: false });
    for (;;) { try { const pid = readFileSync(file, "utf8").trim(); if (pid) { require("node:fs").rmSync(file); console.log(pid); break; } } catch {} await Bun.sleep(10); }
    setInterval(() => {}, 1000);
  `], { stdout: "pipe", stderr: "inherit" });
  const child = Number(new TextDecoder().decode((await parent.stdout.getReader().read()).value));
  expect(child).toBeGreaterThan(0);
  parent.kill(signal);
  await parent.exited;
  expect(parent.signalCode).toBe(signal);
  for (let i = 0; i < 40 && alive(child); i += 1) await Bun.sleep(25);
  expect(alive(child)).toBe(false);
}, 20_000);

test("a program that has answered and stays is ended, and its answer counts; half a line does not (review 2026-12-30)", async () => {
  const cursor = (script: string) => runBeside(["/bin/sh", "-c", script], { cwd: "/", env: { PATH: "/usr/bin:/bin" }, timeoutMs: 3_000, stderr: true,
    answered: (output) => output.includes("1.2.3\n") });
  const from = performance.now();
  expect(await cursor("echo 1.2.3; exec /bin/sleep 30")).toEqual({ code: 0, output: "1.2.3\n" });
  expect(performance.now() - from).toBeLessThan(2_900);
  expect(await cursor("printf 1.2.3; exec /bin/sleep 30")).toBeNull();
  // One that ends by itself keeps its own exit code.
  expect((await cursor("echo 1.2.3; exit 4"))?.code).toBe(4);
}, 20_000);

test("musl's libc.so is tried after glibc's libc.so.6", () => {
  const tried: string[] = [];
  expect(firstLoadable(LINUX_LIBC_NAMES, (name: string) => {
    tried.push(name);
    if (name === "libc.so.6") throw new Error("not found");
    return name;
  }, undefined)).toBe("libc.so");
  expect(tried).toEqual(["libc.so.6", "libc.so"]);
  expect(() => firstLoadable(["a"], () => { throw new Error("last failure"); }, undefined)).toThrow("last failure");
});
