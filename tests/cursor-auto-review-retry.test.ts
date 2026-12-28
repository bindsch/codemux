// Cursor's Auto-review fallback at start is a race in Cursor (its model
// list had not loaded), and the same launch succeeds on a second try. A
// run stopped by the fallback line before any model output or tool call
// is started again, up to two more times; --timeout bounds all attempts
// together. These tests pin the retry on the run paths and its limits.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CURSOR_AUTO_REVIEW_RETRIES,
  cursorAutoReviewRefusal,
  cursorAutoReviewRetryNotice,
  cursorAutoReviewStop,
  cursorOutputSeen,
} from "../src/cursor-auto-review.js";
import type { CapturedCommandOptions } from "../src/process-runner.js";
import { runWithStderrStopRetry } from "../src/process-stderr-retry.js";
import { joinStderr, recordStderrParts, type StderrParts } from "../src/stderr-parts.js";
import { STDERR_STOP_EXIT_CODE, type StderrStopRule } from "../src/process-stderr-stop.js";
import type { RunResult } from "../src/types.js";
import { createFakeBinaryEnv, runCli } from "./helpers/cli.js";
import { registerNoLeakedSignals } from "./helpers/signal-listeners.js";

registerNoLeakedSignals();

const FALLBACK_LINE =
  "Auto-review is unavailable for this session (it requires a classifier-capable model and team permission). " +
  "Falling back to Allowlist.";
const SCODE = 'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\n[ "$#" -gt 0 ] || exit 99\nshift\nexec "$@"';
const ASSISTANT = '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"working"}]}}';

/** A fake cursor-agent that counts its starts in `countFile`. Its first
 * `failures` starts print Cursor's fallback line and stay alive; a later
 * start answers. With `outputFirst`, a failing start prints an assistant
 * event before the line. */
function fakeCursor(countFile: string, failures: number, outputFirst = false): string {
  return [
    `if [ "$1" = "--version" ]; then printf '2026.12.23\\n'; exit 0; fi`,
    "cat >/dev/null",
    `count=$(cat ${JSON.stringify(countFile)} 2>/dev/null || printf 0)`,
    "count=$((count + 1))",
    `printf '%s\\n' "$count" > ${JSON.stringify(countFile)}`,
    `printf '{"type":"system","subtype":"init","permissionMode":"default"}\\n'`,
    `printf '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"p"}]}}\\n'`,
    `if [ "$count" -le ${failures} ]; then`,
    ...(outputFirst ? [`  printf '%s\\n' ${JSON.stringify(ASSISTANT)}`, "  sleep 1"] : []),
    `  printf '%s\\n' ${JSON.stringify(FALLBACK_LINE)} >&2`,
    "  exec sleep 600",
    "fi",
    `printf '{"type":"result","subtype":"success","is_error":false,"result":"probe-ok","session_id":"s"}\\n'`,
  ].join("\n");
}

async function run(failures: number, args: readonly string[] = [], outputFirst = false) {
  const dir = mkdtempSync(join(tmpdir(), "codemux-cursor-retry-"));
  const countFile = join(dir, "count");
  const fake = createFakeBinaryEnv({ "cursor-agent": fakeCursor(countFile, failures, outputFirst), scode: SCODE });
  const cwd = join(dir, "work");
  await Bun.$`mkdir -p ${cwd}`.quiet();
  try {
    const result = await runCli(
      ["run", "--sandbox", "--auto", "medium", "-a", "cursor", "-m", "composer-2.5", "--cwd", cwd,
        "--timeout", "120", ...args, "-p", "run probe.sh"],
      fake.env
    );
    const notices = result.stderr.split("\n").filter((line) => line.includes("starting the run again"));
    return { ...result, notices, starts: existsSync(countFile) ? Number(readFileSync(countFile, "utf8")) : 0 };
  } finally {
    fake.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("codemux run -a cursor --auto medium retries a start that fell back", () => {
  test.each([["plain", []], ["--result-json", ["--result-json"]]] as [string, string[]][])(
    "%s: a start that fails once succeeds on the second attempt", async (_name, args) => {
      const result = await run(1, args);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.starts).toBe(2);
      expect(result.notices).toEqual([cursorAutoReviewRetryNotice(2, 3)]);
      expect(result.stderr).not.toContain("cannot run at --auto medium");
      // The stopped attempt's own stderr is printed, before its retry notice.
      expect(result.stderr.indexOf(FALLBACK_LINE)).toBeGreaterThan(-1);
      expect(result.stderr.indexOf(FALLBACK_LINE)).toBeLessThan(result.stderr.indexOf("starting the run again"));
      if (args.length === 0) expect(result.stdout).toBe("probe-ok\n");
      else expect(JSON.stringify(JSON.parse(result.stdout))).toContain("probe-ok");
    }, 120_000);

  test("three failed starts fail the run with the stop's message, after two retry lines", async () => {
    const result = await run(3);
    expect(result.exitCode, result.stderr).toBe(STDERR_STOP_EXIT_CODE);
    expect(result.starts).toBe(3);
    expect(result.notices).toEqual([cursorAutoReviewRetryNotice(2, 3), cursorAutoReviewRetryNotice(3, 3)]);
    expect(result.stderr.split(cursorAutoReviewRefusal("composer-2.5")).length).toBe(2);
    // Each of the three attempts' stderr reaches the operator once.
    expect(result.stderr.split(FALLBACK_LINE).length).toBe(4);
    expect(result.stderr).not.toContain("timed out");
    expect(result.stdout).not.toContain("probe-ok");
  }, 120_000);

  test("model output before the line: the run is stopped and never started again", async () => {
    const result = await run(1, [], true);
    expect(result.exitCode, result.stderr).toBe(STDERR_STOP_EXIT_CODE);
    expect(result.starts).toBe(1);
    expect(result.notices).toEqual([]);
    expect(result.stderr).toContain(cursorAutoReviewRefusal("composer-2.5"));
  }, 120_000);
});

describe("cursorOutputSeen", () => {
  test("the start line and the prompt echo are not output; every other line is", () => {
    const start = '{"type":"system","subtype":"init"}\n{"type":"user","message":{}}\n\n';
    expect(cursorOutputSeen("")).toBe(false);
    expect(cursorOutputSeen(start)).toBe(false);
    for (const line of [ASSISTANT, '{"type":"tool_call","subtype":"started"}', '{"type":"thinking"}',
      '{"type":"usage","subtype":"model_call"}', '{"type":"result"}', "not json", "null", "{}"]) {
      expect(cursorOutputSeen(`${start}${line}\n`)).toBe(true);
    }
  });

  test("the medium rule carries the retry; its notice names the attempt", () => {
    const rule = cursorAutoReviewStop("medium", "m")!;
    expect(rule.retry?.retries).toBe(CURSOR_AUTO_REVIEW_RETRIES);
    expect(CURSOR_AUTO_REVIEW_RETRIES).toBe(2);
    expect(rule.retry?.outputSeen).toBe(cursorOutputSeen);
    expect(rule.retry?.notice(2, 3)).toContain("attempt 2 of 3");
  });
});

describe("runWithStderrStopRetry", () => {
  /** A result as the runner makes it: its stderr in recorded parts. */
  const made = (result: Omit<RunResult, "stderr">, parts: StderrParts): RunResult => {
    const whole = { ...result, stderr: joinStderr(parts) };
    recordStderrParts(whole, parts);
    return whole;
  };
  const stopResult = (stdout = "", notes = "", child = "line\n"): RunResult =>
    made({ stdout, exitCode: STDERR_STOP_EXIT_CODE, success: false }, { child, diagnostic: "reason\n", notes });
  const ok: RunResult = { stdout: "done", stderr: "", exitCode: 0, success: true };
  function rule(retries = 2): StderrStopRule {
    const stop: StderrStopRule = (stderr) => (stderr.includes("line") ? "reason" : null);
    stop.retry = { retries, outputSeen: (stdout) => stdout !== "", notice: (next, attempts) => `again ${next}/${attempts}` };
    return stop;
  }
  /** A runner that answers from `script`; a function entry gets the options. */
  function scripted(script: (RunResult | ((options: CapturedCommandOptions) => Promise<RunResult> | RunResult))[]) {
    const seen: CapturedCommandOptions[] = [];
    const runner = async (_command: string[], options: CapturedCommandOptions): Promise<RunResult> => {
      seen.push(options);
      const step = script[seen.length - 1]!;
      const result = typeof step === "function" ? await step(options) : step;
      if (result.exitCode === STDERR_STOP_EXIT_CODE) options.stderrStop?.("line\n");
      return result;
    };
    return { seen, runner };
  }
  const base = (extra: Partial<CapturedCommandOptions> = {}): CapturedCommandOptions =>
    ({ cwd: tmpdir(), env: {}, timeoutMs: 60_000, stderrStop: rule(), ...extra });
  async function quiet<T>(body: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { lines.push(args.join(" ")); };
    try { return { value: await body(), lines }; } finally { console.error = original; }
  }

  test("later attempts run on what is left of the timeout", async () => {
    const { seen, runner } = scripted([async () => { await Bun.sleep(300); return stopResult(); }, ok]);
    const { value, lines } = await quiet(() => runWithStderrStopRetry(["x"], base(), runner));
    expect(value).toBe(ok);
    expect(lines).toEqual(["again 2/3"]);
    expect(seen[0]!.timeoutMs).toBe(60_000);
    expect(seen[1]!.timeoutMs).toBeLessThanOrEqual(59_700);
    expect(seen[1]!.timeoutMs).toBeGreaterThan(50_000);
    expect(Number.isInteger(seen[1]!.timeoutMs)).toBe(true);
  });

  test("a later attempt's timeout reports the whole bound", async () => {
    const { runner } = scripted([stopResult(), (options) => made({
      stdout: "", exitCode: 124, success: false, timedOut: true,
    }, { child: "", diagnostic: `Error: agent timed out after ${options.timeoutMs}ms\n`, notes: "" })]);
    const { value } = await quiet(() => runWithStderrStopRetry(["x"], base(), runner));
    expect(value.exitCode).toBe(124);
    expect(value.stderr).toBe("Error: agent timed out after 60000ms\n");
  });

  test("only the runner's own timeout line is rewritten, not the same phrase in the harness's output (2.3.1 merge review, finding 9)", async () => {
    let harness = "";
    const note = "Note: a process out of the runner's reach kept the input open after the child exited; it may still be running\n";
    const { runner } = scripted([stopResult(), (options) => {
      harness = `Error: agent timed out after ${options.timeoutMs}ms\nchild: agent timed out after ${options.timeoutMs}ms\n`;
      return made({ stdout: "", exitCode: 124, success: false, timedOut: true },
        { child: harness, diagnostic: `Error: agent timed out after ${options.timeoutMs}ms\n`, notes: note });
    }]);
    const { value } = await quiet(() => runWithStderrStopRetry(["x"], base(), runner));
    expect(harness).not.toContain("60000ms");
    expect(value.stderr).toBe(`${harness}Error: agent timed out after 60000ms\n${note}`);
  });

  // Review of 2026-12-28, edges 4: the reason was removed only as the last
  // line, and the runner's notes follow it.
  test("a stopped attempt's reason is not printed when a note follows it, and the note is", async () => {
    const note = "Note: a process out of the runner's reach kept the output open after the stop; it may still be running\n";
    const { runner } = scripted([stopResult("", note), ok]);
    const printed: string[] = [];
    await quiet(() => runWithStderrStopRetry(["x"], base(), runner, (text) => { printed.push(text); }));
    expect(printed).toEqual([`line\n${note}`]);
  });

  test("the real runner records the parts: the harness may write the reason's own words", async () => {
    const count = join(mkdtempSync(join(tmpdir(), "codemux-retry-parts-")), "count");
    const script = `if [ -e "${count}" ]; then exit 0; fi; : > "${count}"; echo reason >&2; echo line >&2; exec sleep 30`;
    const printed: string[] = [];
    const { value } = await quiet(() => runWithStderrStopRetry(["/bin/sh", "-c", script],
      base({ env: { PATH: "/usr/bin:/bin" } }), undefined, (text) => { printed.push(text); }));
    expect(value.exitCode).toBe(0);
    expect(printed).toEqual(["reason\nline\n"]);
  });

  test("no time left: the stop stands and nothing is started", async () => {
    const { seen, runner } = scripted([async () => { await Bun.sleep(60); return stopResult(); }, ok]);
    const { value, lines } = await quiet(() => runWithStderrStopRetry(["x"], base({ timeoutMs: 50 }), runner));
    expect(value.exitCode).toBe(STDERR_STOP_EXIT_CODE);
    expect(seen.length).toBe(1);
    expect(lines).toEqual([]);
  });

  test("never retried: output seen, a stdout sink, a rule without retry, or an exit the rule did not cause", async () => {
    const sink = { push: () => {}, finish: () => "", keptBytes: () => 0 };
    const plain: StderrStopRule = (stderr) => (stderr.includes("line") ? "reason" : null);
    const cases: [CapturedCommandOptions, RunResult][] = [
      [base(), stopResult('{"type":"assistant"}\n')],
      [base({ stdoutSink: sink }), stopResult()],
      [base({ stderrStop: plain }), stopResult()],
      [base({ stderrStop: undefined }), { ...ok, exitCode: 1, success: false }],
      [base(), { stdout: "", stderr: "", exitCode: 1, success: false }],
    ];
    for (const [options, first] of cases) {
      const { seen, runner } = scripted([first, ok]);
      const { value, lines } = await quiet(() => runWithStderrStopRetry(["x"], options, runner));
      expect(value).toBe(first);
      expect(seen.length).toBe(1);
      expect(lines).toEqual([]);
    }
  });

  // Review round 1 of release 2.3.0, the same kind of defect as the
  // session's lost stderr: only the last attempt's result was returned, so
  // what the harness wrote to stderr in a stopped attempt was dropped.
  test("a stopped attempt's stderr is passed through before its retry notice, without the stop's reason", async () => {
    const order: string[] = [];
    const { runner } = scripted([stopResult(), stopResult("", "", ""), ok]);
    const original = console.error;
    console.error = (...args: unknown[]) => { order.push(`notice:${args.join(" ")}`); };
    try {
      const value = await runWithStderrStopRetry(["x"], base(), runner, (stderr) => { order.push(`stderr:${stderr}`); });
      expect(value).toBe(ok);
    } finally { console.error = original; }
    // The second attempt wrote nothing of its own: only its notice follows.
    expect(order).toEqual(["stderr:line\n", "notice:again 2/3", "notice:again 3/3"]);
  });

  test("the attempts end at retries + 1 with the last stop's result", async () => {
    const last = stopResult();
    const { seen, runner } = scripted([stopResult(), stopResult(), last, ok]);
    const { value, lines } = await quiet(() => runWithStderrStopRetry(["x"], base(), runner));
    expect(value).toBe(last);
    expect(seen.length).toBe(3);
    expect(lines).toEqual(["again 2/3", "again 3/3"]);
  });
});
