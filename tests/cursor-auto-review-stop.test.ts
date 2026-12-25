// Cursor's `--auto-review` (codemux `--auto medium`) can be refused by
// Cursor after launch: it prints one stderr line and continues in
// Allowlist mode, where a headless run rejects every command until the
// timeout (live gate 2026-12-25, cursor-agent 2026.12.23, Composer 2.5).
// These tests pin the fail-fast stop on every path
// that carries the flag: the rule itself, the runner's generic stderr
// stop, `codemux run` plain and --result-json (cursor medium requires
// the sandbox, so every run here goes through a fake scode), and a
// session turn.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { CursorAdapter } from "../src/adapters/cursor.js";
import { cursorAutoReviewRefusal, cursorAutoReviewStop } from "../src/cursor-auto-review.js";
import { runCapturedCommand } from "../src/process-runner.js";
import { STDERR_STOP_EXIT_CODE } from "../src/process-stderr-stop.js";
import { createFakeBinaryEnv, runCli } from "./helpers/cli.js";
import { outcomeEvents, runSessionCommand, waitForEvent } from "./helpers/session-command.js";
import { PASS_ENV, turnLaunchFixture } from "./helpers/session-turn-launch.js";
import { registerNoLeakedSignals } from "./helpers/signal-listeners.js";

registerNoLeakedSignals();

const FALLBACK_LINE =
  "Auto-review is unavailable for this session (it requires a classifier-capable model and team permission). " +
  "Falling back to Allowlist.";

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

async function waitGone(pid: number): Promise<boolean> {
  for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(50);
  return !alive(pid);
}

/** A fake cursor-agent. With `--auto-review` on its argv and any model
 * but `auto` (the fake's stand-in for a start that gets Auto-review), it prints Cursor's fallback line, records its
 * pid, and then stays alive the way the real run did until the timeout.
 * Any other launch answers on the stream-json wire. */
function fakeCursor(pidFile: string): string {
  return [
    `if [ "$1" = "--version" ]; then printf '2026.12.23\\n'; exit 0; fi`,
    "cat >/dev/null",
    'review=0; model=""; previous=""',
    'for argument in "$@"; do',
    '  [ "$argument" = "--auto-review" ] && review=1',
    '  [ "$previous" = "--model" ] && model="$argument"',
    '  previous="$argument"',
    "done",
    `printf '{"type":"system","subtype":"init","permissionMode":"default"}\\n'`,
    'if [ "$review" = 1 ] && [ "$model" != "auto" ]; then',
    `  printf '%s\\n' ${JSON.stringify(FALLBACK_LINE)} >&2`,
    `  printf '%s\\n' "$$" > ${JSON.stringify(pidFile)}`,
    "  exec sleep 600",
    "fi",
    `printf '{"type":"result","subtype":"success","is_error":false,"result":"probe-ok","session_id":"s"}\\n'`,
  ].join("\n");
}

describe("cursor Auto-review stop rule", () => {
  test("only a medium launch carries the rule, and medium stays --auto-review", () => {
    const adapter = new CursorAdapter((name) => (name === "cursor-agent" ? "/fake/cursor-agent" : null), {});
    expect(adapter.mapAutonomy("medium")).toEqual(["--auto-review"]);
    for (const autonomy of ["read-only", "low", "high"] as const) {
      expect(adapter.stderrStopRule({ agent: "cursor", prompt: "p", autonomy })).toBeUndefined();
    }
    expect(adapter.stderrStopRule({ agent: "cursor", prompt: "p" })).toBeUndefined();
    const rule = adapter.stderrStopRule({ agent: "cursor", prompt: "p", autonomy: "medium", model: "composer-2.5" })!;
    expect(rule("Warning: cursor is newer\n")).toBeNull();
    // The line must start a stderr line: text that only quotes it does not stop the run.
    expect(rule(`note: "${FALLBACK_LINE}"\n`)).toBeNull();
    const reason = rule(`Warning: x\n${FALLBACK_LINE}\n`)!;
    expect(reason).toBe(cursorAutoReviewRefusal("composer-2.5"));
    expect(reason).toContain('the model "composer-2.5"');
    expect(reason).toContain("Run it again");
    expect(reason).toContain("-m auto");
    expect(reason).toContain("--auto low or --auto high");
    expect(reason).not.toContain("--force");
    expect(cursorAutoReviewRefusal(undefined)).toContain("Cursor's current model");
    expect(cursorAutoReviewStop("medium", undefined)!(FALLBACK_LINE)).toBe(cursorAutoReviewRefusal(undefined));
  });
});

describe("the runner's stderr stop", () => {
  test("a reason stops the run's own process group and fails the run with it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codemux-stderr-stop-"));
    const pidFile = join(dir, "pid");
    try {
      const started = performance.now();
      const result = await runCapturedCommand(
        ["/bin/sh", "-c", `echo before >&2; echo stop-now >&2; echo "$$" > "${pidFile}"; sleep 600 & wait`],
        {
          cwd: dir, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 120_000,
          stderrStop: (stderr) => (stderr.includes("stop-now") ? "codemux: stopped by the rule" : null),
        }
      );
      expect(performance.now() - started).toBeLessThan(60_000);
      expect(result.success).toBe(false);
      expect(result.exitCode).toBe(STDERR_STOP_EXIT_CODE);
      expect(result.timedOut).toBeUndefined();
      expect(result.stderr).toContain("before\n");
      expect(result.stderr).toEndWith("codemux: stopped by the rule\n");
      expect(result.stderr).not.toContain("timed out");
      expect(await waitGone(Number(readFileSync(pidFile, "utf8")))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 90_000);

  test("a rule that never answers leaves the run as it was", async () => {
    const result = await runCapturedCommand(["/bin/sh", "-c", "echo fine >&2; echo out"], {
      cwd: tmpdir(), env: { PATH: "/usr/bin:/bin" }, timeoutMs: 60_000, stderrStop: () => null,
    });
    expect(result).toEqual({ stdout: "out\n", stderr: "fine\n", exitCode: 0, success: true });
  });
});

describe("codemux run -a cursor --auto medium", () => {
  // A scode that execs what it wraps: cursor refuses medium without --sandbox.
  const SCODE = 'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\n[ "$#" -gt 0 ] || exit 99\nshift\nexec "$@"';
  async function run(args: readonly string[]) {
    const dir = mkdtempSync(join(tmpdir(), "codemux-cursor-medium-"));
    const pidFile = join(dir, "pid");
    const fake = createFakeBinaryEnv({ "cursor-agent": fakeCursor(pidFile), scode: SCODE });
    const cwd = join(dir, "work");
    await Bun.$`mkdir -p ${cwd}`.quiet();
    try {
      const started = performance.now();
      const result = await runCli(
        ["run", "--sandbox", "--auto", "medium", "-a", "cursor", "--cwd", cwd,
          "--timeout", "120", ...args, "-p", "run probe.sh"],
        fake.env
      );
      const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : null;
      return { ...result, elapsedMs: performance.now() - started, gone: pid === null ? null : await waitGone(pid) };
    } finally {
      fake.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test.each([
    ["plain", ["-m", "composer-2.5"]],
    ["the sticky current model", []],
    ["--result-json", ["-m", "composer-2.5", "--result-json"]],
  ] as [string, string[]][])("%s: stops at Cursor's fallback line instead of running to the timeout", async (_name, args) => {
    const result = await run(args);
    expect(result.exitCode, result.stderr).toBe(STDERR_STOP_EXIT_CODE);
    expect(result.elapsedMs).toBeLessThan(90_000);
    expect(result.stderr).toContain(FALLBACK_LINE);
    expect(result.stderr).toContain("codemux: cursor cannot run at --auto medium with");
    expect(result.stderr).toContain(args.length === 0 ? "Cursor's current model" : 'the model "composer-2.5"');
    expect(result.stderr).toContain("-m auto");
    expect(result.stderr).not.toContain("timed out");
    expect(result.stdout).not.toContain("probe-ok");
    expect(result.gone).toBe(true);
    // A stopped run has no result line, so --result-json carries no envelope.
    if (args.includes("--result-json")) expect(result.stderr).toContain("printed no result line");
  }, 120_000);

  test("a classifier-capable model still runs at medium", async () => {
    const result = await run(["-m", "auto"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe("probe-ok\n");
    expect(result.stderr).not.toContain("cannot run at --auto medium");
    expect(result.gone).toBeNull();
  }, 120_000);
});

describe("codemux session -a cursor --auto medium", () => {
  test("a turn that falls back ends the session with the reason and stops the turn process", async () => {
    const s = turnLaunchFixture("cursor");
    const pidFile = join(s.state, "pid");
    const stdin = new PassThrough();
    try {
      const outcome = await runSessionCommand(
        ["-a", "cursor", "-s", "--auto", "medium", "-m", "composer-2.5", "--cwd", s.workdir,
          "--timeout", "120", "--shutdown-grace", "1", "--pass-env", PASS_ENV.join(",")],
        { ...s.binaries, "cursor-agent": fakeCursor(pidFile) },
        {
          registryFile: s.registryFile, stdin, env: s.env, setup: s.setup,
          drive: async ({ chunks }) => {
            try {
              stdin.write(`${JSON.stringify({ type: "user", text: "run probe.sh" })}\n`);
              await waitForEvent(chunks, "session_ended", (event) => event.type === "session_ended", 60_000);
            } finally { stdin.end(); }
          },
        }
      );
      const events = outcomeEvents([outcome.stdout]);
      const error = events.find((event) => event.type === "error");
      expect(error?.message).toBe(cursorAutoReviewRefusal("composer-2.5"));
      expect(error?.fatal).toBe(true);
      expect(events.at(-1)?.type).toBe("session_ended");
      expect(events.some((event) => event.type === "turn_completed" && event.finish === "end")).toBe(false);
      expect(outcome.exitCode).toBe(STDERR_STOP_EXIT_CODE);
      expect(await waitGone(Number(readFileSync(pidFile, "utf8")))).toBe(true);
    } finally { s.cleanup(); }
  }, 120_000);
});
