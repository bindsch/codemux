// A wait that gave up on a child must also let codemux exit (review of
// 2026-12-28, round 5, edges 2 and 3). The wait returned, but its pending
// read or the referenced child kept the process running for as long as the
// child, or a process that inherited its pipe, stayed alive.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dir, "../src");
/** How long a child that nothing ends lives. Far above every give-up. */
const CHILD_SECONDS = 45;
const children: number[] = [];
afterAll(() => {
  for (const pid of children) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
});

/** The start of every script: signals are recorded as sent and reach no
 * child, as when the kernel cannot end it. Each child started is named on
 * stdout, so that the test can end it. */
const UNKILLABLE = `
  process.kill = () => true;
  const spawn = Bun.spawn;
  Bun.spawn = (...args) => {
    const child = spawn(...args);
    if (!String(args[0]?.[0] ?? "").endsWith("/ps")) console.log("child " + child.pid);
    return new Proxy(child, { get: (target, key) => {
      if (key === "kill") return () => {};
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  };
`;

/** Runs `script`, which prints "returned" once its wait is over, and gives
 * the time from that line to the process's own exit. */
async function lingersMs(script: string, stderrFile = false): Promise<number> {
  const log = join(import.meta.dir, `../scratch/give-up-${crypto.randomUUID()}.log`);
  if (stderrFile) mkdirSync(join(log, ".."), { recursive: true });
  const child = Bun.spawn([process.execPath, "-e", script], {
    cwd: import.meta.dir, stdin: "ignore", stdout: "pipe", stderr: stderrFile ? Bun.file(log) : "pipe",
    env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, CODEMUX_THROTTLE_FACTOR: "off" },
  });
  let returned: number | undefined, output = "";
  const decoder = new TextDecoder();
  const exited = child.exited.then(() => performance.now());
  const reader = child.stdout.getReader();
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      output += decoder.decode(value, { stream: true });
      if (output.includes("returned\n")) returned ??= performance.now();
    }
  })();
  const at = await exited;
  // The last lines can still be in the pipe when the exit is seen.
  await Bun.sleep(50);
  for (const match of output.matchAll(/^child (\d+)$/gm)) children.push(Number(match[1]));
  if (returned === undefined) throw new Error(`the wait did not return: ${output}${stderrFile ? readFileSync(log, "utf8") : await new Response(child.stderr as ReadableStream).text()}`);
  rmSync(log, { force: true });
  return Math.max(0, at - returned);
}
const imported = (path: string): string => JSON.stringify(join(SRC, path));

const CASES: Record<string, string> = {
  "a bounded read whose child left its pipe to another process": `
    const { readBoundedOutput } = await import(${imported("bounded-exit.ts")});
    const child = Bun.spawn(["/bin/sh", "-c", "sleep ${CHILD_SECONDS} & exit 0"], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    if (await readBoundedOutput(child, 300) !== null) throw new Error("answered");`,
  "a bounded read whose child ignores the kill": `${UNKILLABLE}
    const { readBoundedOutput } = await import(${imported("bounded-exit.ts")});
    const child = Bun.spawn(["/bin/sleep", "${CHILD_SECONDS}"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    if (await readBoundedOutput(child, 100) !== null) throw new Error("answered");`,
  "an interactive wait": `${UNKILLABLE}
    const { guardedWait } = await import(${imported("process-guarded-wait.ts")});
    const code = await guardedWait(() => Bun.spawn(["/bin/sleep", "${CHILD_SECONDS}"], { stdio: ["ignore", "ignore", "ignore"], detached: true }), 50);
    if (code !== 124) throw new Error("exit " + code);`,
  "a session process": `${UNKILLABLE}
    const { SessionProcess } = await import(${imported("session/process.ts")});
    const proc = new SessionProcess({ command: ["/bin/sleep", "${CHILD_SECONDS}"], cwd: "/", env: { PATH: "/usr/bin:/bin" }, graceMs: 20, onLine: () => {}, onFatal: () => {} });
    proc.escalateStop();
    await proc.exited; await proc.settled;`,
  "a session process whose stderr is watched": `${UNKILLABLE}
    const { SessionProcess } = await import(${imported("session/process.ts")});
    const proc = new SessionProcess({ command: ["/bin/sleep", "${CHILD_SECONDS}"], cwd: "/", env: { PATH: "/usr/bin:/bin" }, graceMs: 20, onLine: () => {}, onFatal: () => {}, onStderr: () => {} });
    proc.escalateStop();
    await proc.exited; await proc.settled;`,
  // codemux's own stderr is a file, so the child gets a pipe that is copied.
  "a session process whose stderr is copied to a file": `${UNKILLABLE}
    const { SessionProcess } = await import(${imported("session/process.ts")});
    const { fstatSync } = await import("node:fs");
    if (!fstatSync(2).isFile()) throw new Error("stderr is no file");
    const proc = new SessionProcess({ command: ["/bin/sleep", "${CHILD_SECONDS}"], cwd: "/", env: { PATH: "/usr/bin:/bin" }, graceMs: 20, onLine: () => {}, onFatal: () => {} });
    proc.escalateStop();
    await proc.exited; await proc.settled;`,
  "a captured command": `${UNKILLABLE}
    const { runCapturedCommand } = await import(${imported("process-runner.ts")});
    const result = await runCapturedCommand(["/bin/sleep", "${CHILD_SECONDS}"], { timeoutMs: 50, env: { PATH: "/usr/bin:/bin" } });
    if (result.exitCode !== 124) throw new Error("exit " + result.exitCode);`,
  "the tool loop's MCP client": `${UNKILLABLE}
    const { McpStdioClient } = await import(${imported("tool-loop/mcp-stdio.ts")});
    const client = new McpStdioClient(["/bin/sleep", "${CHILD_SECONDS}"], { PATH: "/usr/bin:/bin" }, "/");
    client.start().catch(() => {});
    await Bun.sleep(100);
    await client.close();`,
  "the experiment's MCP server": `${UNKILLABLE}
    const { ExperimentServer } = await import(${imported("experiment-server.ts")});
    const server = new ExperimentServer({ name: "s", command: "/bin/sleep", args: ["${CHILD_SECONDS}"], env: [] }, ${JSON.stringify(import.meta.dir)}, {}, () => {}, () => {});
    server.start();
    await server.close();`,
  "the session check's driver": `${UNKILLABLE}
    const { runCanarySession, sessionCanary } = await import(${imported("hermetic-session-canary-driver.ts")});
    sessionCanary.command = () => ["/bin/sleep"];
    const run = await runCanarySession(["${CHILD_SECONDS}"], { PATH: "/usr/bin:/bin" }, "x", 50, 0);
    if (run.exitCode !== null) throw new Error("exit " + run.exitCode);`,
  "the TUI check": `
    const { runTuiProbe, tuiCheck, spawnOnTerminal } = await import(${imported("check-tui.ts")});
    tuiCheck.command = () => ["/bin/sleep"];
    tuiCheck.sleep = (ms) => Bun.sleep(Math.min(ms, 20));
    tuiCheck.spawn = (...args) => { const child = spawnOnTerminal(...args); child.kill = () => {}; child.close = () => {}; return child; };
    const result = await runTuiProbe("codex", ["${CHILD_SECONDS}"], 100);
    if (result.ok) throw new Error("answered");`,
  "a live gate probe": `${UNKILLABLE}
    const { ProbeRunner } = await import(${JSON.stringify(join(SRC, "../scripts/live-gate/runner.ts"))});
    const result = await new ProbeRunner({ PATH: "/usr/bin:/bin" }).run(["/bin/sleep", "${CHILD_SECONDS}"], "x", 0.05);
    if (result.status !== "FAIL") throw new Error(result.status);`,
  "Pi's MCP transport": `
    const { spawn } = await import("node:child_process");
    const { createPiMcpStdioTransport } = await import(${imported("pi-mcp-stdio.ts")});
    const transport = createPiMcpStdioTransport("/bin/sleep", ["${CHILD_SECONDS}"], (...args) => {
      const child = spawn(...args);
      console.log("child " + child.pid);
      child.kill = () => true;
      return child;
    });
    await transport.close();`,
};

for (const [name, script] of Object.entries(CASES)) {
  test.concurrent(`codemux exits at once after giving up on ${name}`, async () => {
    expect(await lingersMs(`${script}\nconsole.log("returned");`, name.endsWith("to a file"))).toBeLessThan(5_000);
  }, 85_000);
}
