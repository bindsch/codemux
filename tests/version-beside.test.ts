// A harness version that is not stored is read beside the agent, so a slow
// version command delays nothing (docs/REQUIREMENTS.md, rules 2 and 5). An
// answer that codemux refuses still ends the run.
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertSupportedHarnessVersion } from "../src/harness-compatibility.js";
import { assertHarnessSupported, unexpectedErrorExitCode } from "../src/cli-runtime.js";
import { limitStart } from "../src/startup-timing.js";
import { VersionProbeTimeoutError } from "../src/version-probe-timeout.js";
import { runCapturedCommand } from "../src/process-runner.js";
import { startVersionCheck, type BesideAnswer } from "../src/launch/version-check.js";
import type { RunContext } from "../src/run-context.js";
import { storedVersion, storeVersion, versionStorePath } from "../src/harness-version-store.js";
import { CODEMUX, launchFixture, runArguments, type LaunchFixture } from "./helpers/launch-fixture.js";

const launch = (fixture: LaunchFixture, args: string[]) => {
  const from = performance.now();
  const run = Bun.spawnSync([CODEMUX, ...args], { cwd: fixture.cwd, env: fixture.env, timeout: 50_000 });
  return { code: run.exitCode, stderr: run.stderr.toString(), seconds: (performance.now() - from) / 1_000 };
};
const probes = (fixture: LaunchFixture): number => fixture.ran().filter((line) => /version/.test(line)).length;

test("a version command that never answers delays neither the agent nor the end of the run", () => {
  const fixture = launchFixture("claude", { versionSeconds: 45 });
  try {
    const run = launch(fixture, runArguments("claude", true));
    expect(fixture.ran()).toContain("agent");
    expect(run.seconds).toBeLessThan(20);
    // Said once, after the run, so an unchecked version is never silent.
    expect(run.stderr.match(/could not read the claude version during this run/g)).toHaveLength(1);
  } finally { fixture.cleanup(); }
}, 60_000);

test("an answer below the minimum ends a run that has started, with the reason and exit 1", () => {
  const fixture = launchFixture("claude", { version: "0.0.1", agentSeconds: 40 });
  try {
    const run = launch(fixture, runArguments("claude", true));
    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(/Error: claude 0\.0\.1 is older than the /);
    expect(run.seconds).toBeLessThan(30);
  } finally { fixture.cleanup(); }
}, 60_000);

test("a stored answer is used by the next run", () => {
  const fixture = launchFixture("claude", { agentSeconds: 2 });
  try {
    launch(fixture, runArguments("claude", true));
    launch(fixture, runArguments("claude", true));
    expect(fixture.ran().filter((line) => line === "agent")).toHaveLength(2);
    expect(probes(fixture)).toBe(1);
  } finally { fixture.cleanup(); }
}, 60_000);

test("a harness that refuses an unknown version is asked before it starts", () => {
  const fixture = launchFixture("copilot");
  try {
    launch(fixture, runArguments("copilot", true));
    const ran = fixture.ran();
    expect(ran.findIndex((line) => line.includes("version"))).toBeLessThan(ran.indexOf("agent"));
  } finally { fixture.cleanup(); }
}, 60_000);

test("an answer that comes before the launch has its context still reaches it (review 2026-12-29)", async () => {
  const check = startVersionCheck();
  check.beside(Promise.resolve({ version: "1.2.3", refusal: null }));
  await check.refusal;
  const context = {} as RunContext;
  check.fill(context);
  expect(context.harnessVersion).toBe("1.2.3");
});

test("a break that only the sandbox mitigates is known before an unsandboxed agent starts (review 2026-12-29)", async () => {
  // OpenCode from 1.18.18 no longer gates writes and commands at low and medium.
  const answers: string[] = [];
  const gate = (sandboxed: boolean) => assertSupportedHarnessVersion({
    agent: "opencode", binary: "/no/opencode", binaryName: "opencode", workdir: "/", override: false, autonomy: "low", sandboxed,
    probeEnvironment: { PATH: "/usr/bin" } as never, beside: () => { answers.push(sandboxed ? "sandboxed" : "direct"); },
    probe: { run: async () => ({ stdout: "1.19.0\n", stderr: "", exitCode: 0, success: true }) } as never,
  });
  await gate(true);
  expect(answers).toEqual(["sandboxed"]);
  await expect(gate(false)).rejects.toThrow("opencode 1.19.0");
  expect(answers).toEqual(["sandboxed"]);
});

test("a version stored in this millisecond is fresh, and files a month old are removed (review 2026-12-29)", () => {
  const root = mkdtempSync(join(tmpdir(), "codemux-version-age-"));
  try {
    const path = join(root, "versions/now"), old = join(root, "versions/old");
    for (let i = 0; i < 200; i += 1) {
      storeVersion(path, "1.2.3");
      expect(storedVersion(path)).toEqual({ version: "1.2.3", fresh: true });
    }
    storeVersion(old, "1.0.0");
    const month = Date.now() / 1_000 - 31 * 24 * 60 * 60;
    utimesSync(old, month, month);
    storeVersion(path, "1.2.4");
    expect([existsSync(old), existsSync(path)]).toEqual([false, true]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a line on stderr before the version does not hide it (review 2026-12-29)", async () => {
  const root = mkdtempSync(join(tmpdir(), "codemux-version-stderr-"));
  try {
    const binary = join(root, "claude");
    writeFileSync(binary, "#!/bin/sh\necho 'warning: something' >&2\necho '0.0.1 (Claude Code)'\n", { mode: 0o755 });
    let answer: Promise<BesideAnswer> | undefined;
    await assertSupportedHarnessVersion({ agent: "claude", binary, binaryName: "claude", workdir: root, override: false, autonomy: "read-only",
      sandboxed: true, probeEnvironment: { PATH: "/usr/bin:/bin" } as never, printOnly: true, beside: (value) => { answer = value; } });
    expect((await answer)?.refusal).toContain("claude 0.0.1");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test.each(["--tools=none", "--no-web"])("a run whose limit the harness enforces (%s) knows the version first (review 2026-12-29)", (limit) => {
  const fixture = launchFixture("claude", { version: "0.0.1", versionSeconds: 1 });
  try {
    const run = launch(fixture, [...runArguments("claude", true), limit]);
    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain("claude 0.0.1 is older than the ");
    expect(fixture.ran()).not.toContain("agent");
  } finally { fixture.cleanup(); }
}, 60_000);

test("a harness that prints its version and stays is checked and stored (review 2026-12-30)", async () => {
  const root = mkdtempSync(join(tmpdir(), "codemux-version-stays-"));
  try {
    const binary = join(root, "claude");
    writeFileSync(binary, "#!/bin/sh\necho '0.0.1 (Claude Code)'\nexec /bin/sleep 60\n", { mode: 0o755 });
    let answer: Promise<BesideAnswer> | undefined;
    await assertSupportedHarnessVersion({ agent: "claude", binary, binaryName: "claude", workdir: root, override: false, autonomy: "read-only",
      sandboxed: true, probeEnvironment: { PATH: "/usr/bin:/bin" } as never, printOnly: true, beside: (value) => { answer = value; } });
    expect((await answer)?.refusal).toContain("claude 0.0.1");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 20_000);

test("without the sandbox, a level that the harness itself enforces waits for the version (review 2026-12-30)", async () => {
  const asked: string[] = [];
  const gate = (autonomy: "read-only" | "high", sandboxed: boolean) => assertSupportedHarnessVersion({
    agent: "codex", binary: "/no/codex", binaryName: "codex", workdir: "/", override: false, autonomy, sandboxed,
    probeEnvironment: { PATH: "/usr/bin" } as never, beside: () => { asked.push(`${autonomy} ${sandboxed}`); },
    probe: { run: async () => ({ stdout: "codex-cli 0.80.0\n", stderr: "", exitCode: 0, success: true }) } as never,
  });
  await gate("read-only", true);
  await gate("high", false);
  expect(asked).toEqual(["read-only true", "high false"]);
  await expect(gate("read-only", false)).rejects.toThrow("codex 0.80.0 is older than the ");
  expect(asked).toHaveLength(2);
});

test.each(["--version", "--help"] as const)("a slow scode wrapper (%s) uses up the same limit, and the agent does not start (review 2026-12-30)", (slowScode) => {
  // One deadline for every check before the start, wherever it is made.
  const fixture = launchFixture("claude", { slowScode });
  try {
    const run = launch(fixture, [...runArguments("claude", true), "--sandbox-account", join(fixture.env.HOME!, "account.jsonl"), "--sandbox-account-id", "review", "--timeout", "3"]);
    expect(fixture.ran(), run.stderr).toContain(`scode ${slowScode}`);
    expect(fixture.ran()).not.toContain("agent");
    expect(run.stderr).toContain("agent timed out");
    expect(run.code).toBe(124);
    expect(run.seconds).toBeLessThan(20);
  } finally { fixture.cleanup(); }
}, 60_000);

test("a stored version that another user could have planted is not used, and a link is not written through (review 2026-12-30)", () => {
  const root = mkdtempSync(join(tmpdir(), "codemux-version-planted-"));
  try {
    const dir = join(root, "versions"), path = join(dir, "program-1"), outside = join(root, "outside");
    storeVersion(path, "1.2.3");
    expect(storedVersion(path)?.version).toBe("1.2.3");
    chmodSync(path, 0o666);
    expect(storedVersion(path)).toBeNull();
    chmodSync(path, 0o600); chmodSync(dir, 0o777);
    expect(storedVersion(path)).toBeNull();
    storeVersion(path, "9.9.9");
    chmodSync(dir, 0o700);
    expect(storedVersion(path)?.version).toBe("1.2.3");
    writeFileSync(outside, "99.0.0", { mode: 0o600 });
    rmSync(path); symlinkSync(outside, path);
    expect(storedVersion(path)).toBeNull();
    storeVersion(path, "2.0.0");
    expect([readFileSync(outside, "utf8"), storedVersion(path)?.version]).toEqual(["99.0.0", "2.0.0"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a refusal that comes while the run is being closed still fails it (review 2026-12-30)", async () => {
  let refuse: (reason: string) => void = () => {};
  const result = await runCapturedCommand(["/bin/sh", "-c", "echo answer"], {
    cwd: "/", env: { PATH: "/usr/bin:/bin" }, stopWhen: new Promise((resolve) => { refuse = resolve; }),
    stdoutSink: { push: () => {}, finish: () => "answer\n", keptBytes: () => 0,
      closeProtocol: async () => { refuse("Error: too old"); await Bun.sleep(20); } },
  });
  expect(result).toMatchObject({ exitCode: 1, success: false });
  expect(result.stderr).toEndWith("Error: too old\n");
}, 20_000);

test("a refusal that is known before the start starts nothing (review 2026-12-30)", async () => {
  const root = mkdtempSync(join(tmpdir(), "codemux-known-refusal-"));
  try {
    const result = await runCapturedCommand(["/bin/sh", "-c", `: > ${root}/ran`], { cwd: "/", env: {}, stopWhen: Promise.resolve("Error: too old") });
    expect(result).toMatchObject({ exitCode: 1, success: false, stderr: "Error: too old\n" });
    expect(existsSync(join(root, "ran"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a check that is made after the limit ends stops the launch with exit 124", async () => {
  limitStart(performance.now() - 1);
  try {
    const error = await assertHarnessSupported("claude", "claude", "/", { PATH: "/usr/bin:/bin" }, "read-only").catch((reason: unknown) => reason);
    expect(String(error)).toContain("--timeout ended during the checks before the start, so the agent did not start");
    expect(unexpectedErrorExitCode(error)).toBe(124);
    // An experiment passes it on like a probe timeout, and does not call it its own failure.
    expect(error).toBeInstanceOf(VersionProbeTimeoutError);
  } finally { limitStart(Infinity); }
});

test("a refusal keeps its own reason when the limit ends just after it (review 2026-12-30)", () => {
  // The version is below the minimum and arrives in time; only a check that was cut off is a timeout.
  const fixture = launchFixture("copilot", { version: "0.0.1", versionSeconds: 1 });
  try {
    const run = launch(fixture, [...runArguments("copilot", true), "--timeout", "15"]);
    expect(run.stderr).toContain("copilot 0.0.1 is older than the ");
    expect(run.code).toBe(1);
  } finally { fixture.cleanup(); }
}, 60_000);

test("a limit that the start used up is a timeout, and the agent never runs (review 2026-12-29)", () => {
  // Copilot refuses an unknown version, so its version command answers first.
  // It ends with the limit too, and does not get 30 s of its own (review 2026-12-30).
  const fixture = launchFixture("copilot", { versionSeconds: 25 });
  try {
    const run = launch(fixture, [...runArguments("copilot", true), "--timeout", "2"]);
    expect([run.code, fixture.ran().includes("agent")]).toEqual([124, false]);
    expect(run.stderr).toContain("--timeout ended during the checks before the start, so the agent did not start");
    expect(run.seconds).toBeLessThan(20);
  } finally { fixture.cleanup(); }
}, 60_000);

test("a version refused after the run has ended still fails it; an answer that never comes does not (review 2026-12-30)", async () => {
  const root = mkdtempSync(join(tmpdir(), "codemux-late-"));
  const done = join(root, "done");
  const run = (stopWhen: Promise<string | null>) => runCapturedCommand(["/bin/sh", "-c", `echo answer; : > ${done}`],
    { cwd: "/", env: { PATH: "/usr/bin:/bin" }, stopWhen });
  const afterItsEnd = async (): Promise<string> => { while (!existsSync(done)) await Bun.sleep(5); await Bun.sleep(200); return "Error: too old"; };
  expect(await run(afterItsEnd())).toMatchObject({ exitCode: 1, success: false, stdout: "answer\n", stderr: "Error: too old\n" });
  expect(await run(new Promise(() => {}))).toMatchObject({ exitCode: 0, success: true, stdout: "answer\n" });
  expect(await run(Promise.resolve(null))).toMatchObject({ exitCode: 0, success: true });
  rmSync(root, { recursive: true, force: true });
}, 30_000);

test("an upgrade behind a wrapper ends a stored refusal at once (review 2026-12-30)", async () => {
  const root = mkdtempSync(join(tmpdir(), "codemux-version-upgrade-"));
  try {
    const binary = join(root, "claude"), real = join(root, "real");
    writeFileSync(binary, `#!/bin/sh\nexec /bin/cat ${real}\n`, { mode: 0o755 });
    // Without `beside` the launch must know the version (a session, a tool limit).
    const gate = (required: boolean) => assertSupportedHarnessVersion({ agent: "claude", binary, binaryName: "claude", workdir: root, override: false,
      autonomy: "read-only", sandboxed: true, beside: required ? undefined : () => { throw new Error("asked beside the agent"); },
      probeEnvironment: { PATH: "/usr/bin:/bin" } as never });
    writeFileSync(real, "0.0.1 (Claude Code)\n");
    await expect(gate(true)).rejects.toThrow("claude 0.0.1");
    writeFileSync(real, "2.1.317 (Claude Code)\n");
    expect(await gate(false)).toBe("2.1.317");
    // The stored good answer serves the next call without asking.
    writeFileSync(real, "not asked\n");
    expect(await gate(false)).toBe("2.1.317");
    // Where the version decides whether the launch is safe, a script is asked every time.
    writeFileSync(real, "0.0.2 (Claude Code)\n");
    await expect(gate(true)).rejects.toThrow("claude 0.0.2");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("a version that was refused once is refused before the next run starts (review 2026-12-29)", () => {
  const fixture = launchFixture("claude", { version: "0.0.1", agentSeconds: 40 });
  try {
    expect(launch(fixture, runArguments("claude", true)).code).toBe(1);
    const second = launch(fixture, runArguments("claude", true));
    expect(second.code).not.toBe(0);
    expect(second.stderr).toContain("claude 0.0.1 is older than the ");
    expect(fixture.ran().filter((line) => line === "agent").length).toBeLessThanOrEqual(1);
  } finally { fixture.cleanup(); }
}, 60_000);

test("--timeout counts from the start of codemux, and the message names the whole limit", () => {
  const fixture = launchFixture("claude", { agentSeconds: 40 });
  try {
    const run = launch(fixture, [...runArguments("claude", true), "--timeout", "3"]);
    expect(run.code).toBe(124);
    expect(run.stderr).toContain("agent timed out after 3000ms");
    // The agent ends on SIGTERM, so codemux ends at its limit.
    expect(run.seconds).toBeLessThan(8);
  } finally { fixture.cleanup(); }
}, 60_000);

test("a stored version belongs to one file; a small script's also to its directory and environment", () => {
  const root = mkdtempSync(join(tmpdir(), "codemux-version-store-"));
  try {
    const binary = join(root, "claude");
    const question = { binary, binaryName: "claude", args: ["--version"], workdir: root, environment: { A: "1" } };
    expect(versionStorePath(question)).toBeNull();
    writeFileSync(binary, "#!/bin/sh\n");
    chmodSync(binary, 0o755);
    const script = versionStorePath(question)!;
    expect(versionStorePath(question)).toBe(script);
    expect(versionStorePath({ ...question, workdir: "/" })).not.toBe(script);
    expect(versionStorePath({ ...question, environment: { A: "2" } })).not.toBe(script);
    writeFileSync(binary, Buffer.alloc(10_000_000));
    const program = versionStorePath(question)!;
    expect(program).not.toBe(script);
    expect(versionStorePath({ ...question, workdir: "/", environment: {} })).toBe(program);
    // A version manager's own program under another name can start any release.
    expect(versionStorePath({ ...question, binaryName: "codex", workdir: "/" })).not.toBe(versionStorePath({ ...question, binaryName: "codex" }));

    expect(storedVersion(program)).toBeNull();
    storeVersion(program, "2.1.337");
    expect(storedVersion(program)).toEqual({ version: "2.1.337", fresh: true });
    writeFileSync(program, "two words");
    expect(storedVersion(program)).toBeNull();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("--print-sandbox reads the version and writes nothing", () => {
  const fixture = launchFixture("claude");
  try {
    const run = launch(fixture, [...runArguments("claude", true), "--print-sandbox"]);
    expect(run.code, run.stderr).toBe(0);
    expect(probes(fixture)).toBe(1);
    expect(existsSync(join(fixture.cwd, "..", "state"))).toBe(false);
    expect(fixture.ran()).not.toContain("agent");
    expect(fixture.ran()).not.toContain("usagemux");
  } finally { fixture.cleanup(); }
}, 60_000);
