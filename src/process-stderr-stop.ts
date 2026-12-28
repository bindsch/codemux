/**
 * A stop rule for one run's stderr. The runner calls it with stderr text
 * the child it started has written (`stderrStopScanner` below says which
 * text); a non-null return is the reason the run cannot continue. The runner then stops that child's own process
 * group (SIGTERM, the usual grace, SIGKILL) and fails the run with the
 * reason, instead of letting it run to the timeout.
 *
 * The rule exists for a harness that reports on stderr, after launch, that
 * it cannot honor what the command line asked for and continues in another
 * mode (Cursor's `--auto-review` fallback, src/cursor-auto-review.ts). The
 * target is always the child the runner spawned for this run: the rule
 * returns a reason, never a process.
 */
export type StderrStopRule = ((stderr: string) => string | null) & {
  /** Present when a stop at the harness's start may be tried again
   * (src/process-stderr-retry.ts). Run paths only; a session ignores it. */
  retry?: StderrStopRetry;
};

/** When a stopped launch is started again instead of failed. */
export interface StderrStopRetry {
  /** How many further attempts follow the first. */
  retries: number;
  /** Whether the stopped attempt's stdout shows that the harness got past
   * its start: any line the rule does not count as startup. Never retried then. */
  outputSeen(stdout: string): boolean;
  /** The stderr line codemux prints before attempt `next` of `attempts`. */
  notice(next: number, attempts: number): string;
}

/** The exit code of a run a stop rule ended: the invocation cannot be
 * honored as typed and the reason names the fixes, so it is the usage
 * refusal's 64, not a harness failure's 1 or the timeout's 124. */
export const STDERR_STOP_EXIT_CODE = 64;

/** The most of one stderr line a rule is shown: its first characters. */
export const STDERR_STOP_LINE_CHARS = 64 * 1024;

/** `text` with every line, finished or not, cut to that length. */
const boundedLines = (text: string): string =>
  text.length <= STDERR_STOP_LINE_CHARS ? text
    : text.split("\n").map((line) => line.slice(0, STDERR_STOP_LINE_CHARS)).join("\n");

/**
 * What a rule is shown, on the run path and the session path alike. The
 * returned function takes each newly decoded piece of stderr, in order,
 * and calls the rule with text that starts at the start of a line: the
 * unfinished line kept from earlier pieces, then the new piece. Every
 * complete line is shown once, a line split across pieces is shown again
 * from its start when the rest arrives, and older lines are not scanned
 * again. (The run path passed all captured stderr on every chunk, a cost
 * that grows with the square of the stderr size; the session path passed
 * the newest 64 KiB, which could start in the middle of a line. Review
 * round 1 of release 2.3.0.)
 *
 * A rule therefore matches inside one line. Of a line longer than
 * STDERR_STOP_LINE_CHARS it sees the first STDERR_STOP_LINE_CHARS
 * characters; the rest of that line is not shown.
 */
export function stderrStopScanner(rule: StderrStopRule): (added: string) => string | null {
  let pending = "";
  let skippingLine = false;
  return (added) => {
    let fresh = added;
    if (skippingLine) {
      const end = fresh.indexOf("\n");
      if (end === -1) return null;
      fresh = fresh.slice(end + 1);
      skippingLine = false;
    }
    const text = pending + fresh;
    if (text === "") return null;
    const lineStart = text.lastIndexOf("\n") + 1;
    skippingLine = text.length - lineStart > STDERR_STOP_LINE_CHARS;
    pending = skippingLine ? "" : text.slice(lineStart);
    return rule(boundedLines(text));
  };
}

/** The scanner for a caller that holds all stderr captured so far (the
 * runner's capture): each call passes on what was added since the previous
 * call. Without a rule every call returns null. */
export function stderrStopObserver(rule: StderrStopRule | undefined): (captured: string) => string | null {
  if (rule === undefined) return () => null;
  const scan = stderrStopScanner(rule);
  let seen = 0;
  return (captured) => {
    const added = captured.slice(seen);
    seen = captured.length;
    return added === "" ? null : scan(added);
  };
}
