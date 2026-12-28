// Review round 1 of release 2.3.0 (edges 1): the run path called the stop
// rule with all captured stderr on every chunk, so a run that wrote
// several MiB of stderr in small chunks scanned it again and again. The
// rule is now shown each line once (src/process-stderr-stop.ts,
// stderrStopScanner), and a line split across chunks is still seen whole.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cursorAutoReviewRefusal, cursorAutoReviewStop } from "../src/cursor-auto-review.js";
import { runCapturedCommand } from "../src/process-runner.js";
import {
  STDERR_STOP_EXIT_CODE,
  STDERR_STOP_LINE_CHARS,
  stderrStopObserver,
  stderrStopScanner,
  type StderrStopRule,
} from "../src/process-stderr-stop.js";
import { registerNoLeakedSignals } from "./helpers/signal-listeners.js";

registerNoLeakedSignals();

const FALLBACK_LINE =
  "Auto-review is unavailable for this session (it requires a classifier-capable model and team permission). " +
  "Falling back to Allowlist.";

/** A rule that records what it was shown and never stops. */
function recording(): { rule: StderrStopRule; shown: string[] } {
  const shown: string[] = [];
  return { rule: (stderr) => { shown.push(stderr); return null; }, shown };
}

describe("the stderr stop scanner", () => {
  test("a line split across pieces is shown whole, from its start", () => {
    const scan = stderrStopScanner(cursorAutoReviewStop("medium", "m")!);
    expect(scan("Warning: something\nAuto-rev")).toBeNull();
    expect(scan("iew is unav")).toBeNull();
    expect(scan(`${FALLBACK_LINE.slice("Auto-review is unav".length)}\n`)).toBe(cursorAutoReviewRefusal("m"));
  });

  test("a split at every position of the line still stops, and a quoted line still does not", () => {
    const text = `Warning: x\n${FALLBACK_LINE}\nlater\n`;
    for (let cut = 0; cut <= text.length; cut++) {
      const scan = stderrStopScanner(cursorAutoReviewStop("medium", "m")!);
      const reasons = [scan(text.slice(0, cut)), scan(text.slice(cut))];
      expect(reasons.some((reason) => reason === cursorAutoReviewRefusal("m")), `cut ${cut}`).toBe(true);
    }
    const quoted = `note: "${FALLBACK_LINE}"\n`;
    for (let cut = 0; cut <= quoted.length; cut++) {
      const scan = stderrStopScanner(cursorAutoReviewStop("medium", "m")!);
      expect([scan(quoted.slice(0, cut)), scan(quoted.slice(cut))], `cut ${cut}`).toEqual([null, null]);
    }
  });

  test("every text shown starts at the start of a line, and a complete line is shown once", () => {
    const { rule, shown } = recording();
    const scan = stderrStopScanner(rule);
    scan("one\ntw");
    scan("o\nthree\n");
    scan("four");
    scan("\n");
    expect(shown).toEqual(["one\ntw", "two\nthree\n", "four", "four\n"]);
  });

  test("a finished line past the bound is cut too, when its newline arrives in the same piece (2.3.1 merge review, finding 6)", () => {
    const { rule, shown } = recording();
    const long = `${"x".repeat(STDERR_STOP_LINE_CHARS)}past the bound`;
    const cut = "x".repeat(STDERR_STOP_LINE_CHARS);
    stderrStopScanner(rule)(`before\n${long}\nafter\n${long}`);
    expect(shown).toEqual([`before\n${cut}\nafter\n${cut}`]);
    // The same for a line whose start was kept from an earlier piece.
    const split = recording();
    const scan = stderrStopScanner(split.rule);
    scan(long.slice(0, 100));
    scan(`${long.slice(100)}\nnext\n`);
    expect(split.shown.at(-1)).toBe(`${cut}\nnext\n`);
  });

  test("the cost is linear: stderr in many small chunks is not scanned again on each chunk", () => {
    const { rule, shown } = recording();
    const observe = stderrStopObserver(rule);
    const line = `${"x".repeat(1023)}\n`;
    let captured = "";
    for (let chunk = 0; chunk < 4_096; chunk++) {
      captured += line;
      observe(captured);
    }
    // 4 MiB of stderr. The rule before the fix was shown all of it on every
    // chunk: 4096 * 4097 / 2 KiB, about 8 GiB of text.
    const scanned = shown.reduce((total, text) => total + text.length, 0);
    expect(scanned).toBe(captured.length);
  });

  test("an unfinished line is shown again only up to the line bound", () => {
    const { rule, shown } = recording();
    const scan = stderrStopScanner(rule);
    const piece = "y".repeat(1024);
    for (let index = 0; index < 256; index++) scan(piece); // 256 KiB with no newline
    // Shown while it grew to the bound, then not again.
    expect(shown.length).toBeLessThanOrEqual(STDERR_STOP_LINE_CHARS / 1024 + 1);
    expect(Math.max(...shown.map((text) => text.length))).toBeLessThanOrEqual(STDERR_STOP_LINE_CHARS);
    const before = shown.length;
    // The rest of the long line is not shown, also not as the start of a line.
    expect(scan(`${FALLBACK_LINE}\nnext line\n`)).toBeNull();
    expect(shown.slice(before)).toEqual(["next line\n"]);
    const stop = stderrStopScanner(cursorAutoReviewStop("medium", "m")!);
    stop("z".repeat(STDERR_STOP_LINE_CHARS + 1));
    expect(stop(`${FALLBACK_LINE}\n`)).toBeNull();
    expect(stop(`${FALLBACK_LINE}\n`)).toBe(cursorAutoReviewRefusal("m"));
  });

  test("the observer passes on only what was added, and nothing without a rule", () => {
    const { rule, shown } = recording();
    const observe = stderrStopObserver(rule);
    observe("a\n");
    observe("a\n");
    observe("a\nb\n");
    expect(shown).toEqual(["a\n", "b\n"]);
    expect(stderrStopObserver(undefined)("anything\n")).toBeNull();
  });
});

describe("the runner's stderr stop over chunks", () => {
  test("a stop line the child writes in two parts stops the run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codemux-stderr-split-"));
    try {
      const result = await runCapturedCommand(
        ["/bin/sh", "-c", "echo before >&2; printf 'stop-' >&2; sleep 1; printf 'now\\n' >&2; sleep 600 & wait"],
        {
          cwd: dir, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 120_000,
          stderrStop: (stderr) => (/^stop-now$/m.test(stderr) ? "codemux: stopped by the rule" : null),
        }
      );
      expect(result.exitCode).toBe(STDERR_STOP_EXIT_CODE);
      expect(result.stderr).toBe("before\nstop-now\ncodemux: stopped by the rule\n");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 90_000);

  test("a run with much stderr shows the rule each line once and keeps all of it in the result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codemux-stderr-linear-"));
    try {
      let scanned = 0;
      const script = join(dir, "out");
      const result = await runCapturedCommand(
        ["/bin/sh", "-c", `i=0; while [ $i -lt 4000 ]; do echo "line $i ${"p".repeat(200)}" >&2; i=$((i+1)); done; echo done > ${JSON.stringify(script)}`],
        {
          cwd: dir, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 120_000,
          stderrStop: (stderr) => { scanned += stderr.length; return null; },
        }
      );
      expect(result.exitCode, result.stderr.slice(-200)).toBe(0);
      expect(readFileSync(script, "utf8")).toBe("done\n");
      expect(result.stderr.split("\n").length).toBe(4001);
      // Each character once, plus an unfinished line shown again when a
      // chunk ended inside it: far below the square of the size.
      expect(scanned).toBeGreaterThanOrEqual(result.stderr.length);
      expect(scanned).toBeLessThan(3 * result.stderr.length);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 90_000);
});
