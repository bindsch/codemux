/**
 * Cursor's `--auto-review` (codemux `--auto medium`) is granted at start,
 * not on the command line: the agent asks its backend whether a model with
 * `supportsSmartModeClassifier` is available and whether the team allows
 * Auto-review. When either answer is no, it writes one line to stderr and
 * continues in Allowlist mode:
 *
 *   Auto-review is unavailable for this session (it requires a
 *   classifier-capable model and team permission). Falling back to Allowlist.
 *
 * (cursor-agent 2026.12.23, 4222.index.js chat startup and 5356.index.js
 * reasons `no-classifier-model` / `team-disabled`, read 2026-12-25.) In
 * `--print` nobody can approve, so Allowlist rejects every command that
 * needs approval and the model retries until the timeout.
 *
 * The first answer is not a property of the `--model` value alone. The
 * startup asks whether ANY entry of the backend's parameterized model list
 * is classifier-capable, and that list is set only when its fetch reports
 * `loaded` (140.index.js `fetchAndApplyModelCatalog`), so a start whose
 * list did not load gets the fallback too. Seen in the live gate of
 * 2026-12-25 with Composer 2.5 on a heavily loaded machine; three later
 * runs with `--model composer-2.5` on the same account got Auto-review.
 *
 * codemux stops such a run when the line appears (the stderr stop rule,
 * src/process-stderr-stop.ts). It never substitutes `--force`: that is
 * high, a level the caller did not ask for.
 *
 * The unloaded list is a startup race, so a run is started again, up to
 * CURSOR_AUTO_REVIEW_RETRIES times, when stdout held nothing but the start
 * line and the prompt echo at the stop (src/process-stderr-retry.ts). The run's
 * --timeout bounds all attempts together. Only the last attempt's stop
 * fails the run. A session turn is not retried: its events were already
 * sent to the caller and the first attempt's `system` line may have named
 * the session, so a second process would be a different session.
 *
 * No check before launch exists: `--list-models` prints ids and display
 * names only, and the classifier flag rides the backend's model reply that
 * only the chat startup reads. `autoReviewAvailabilityCache` in
 * `~/.cursor/cli-config.json` is one boolean per account, not per model,
 * and the startup replaces it.
 */
import type { StderrStopRule } from "./process-stderr-stop.js";
import type { AutonomyLevel } from "./types.js";

const UNAVAILABLE_LINE = /^Auto-review is unavailable\b/m;

/** Further attempts after a start that fell back: three attempts in all. */
export const CURSOR_AUTO_REVIEW_RETRIES = 2;

/** Whether a stream-json capture shows model output or a tool call. The
 * `system` start line and the `user` echo of the prompt come before the
 * model is asked; every other event, and any line that is not an event,
 * counts as output. */
export function cursorOutputSeen(stdout: string): boolean {
  return stdout.split("\n").some((line) => {
    if (line.trim() === "") return false;
    try {
      const type = (JSON.parse(line) as { type?: unknown } | null)?.type;
      return type !== "system" && type !== "user";
    } catch {
      return true;
    }
  });
}

export function cursorAutoReviewRetryNotice(next: number, attempts: number): string {
  return (
    "codemux: Cursor reported that Auto-review is unavailable before the model answered, which happens when " +
    `its model list has not loaded at start; starting the run again (attempt ${next} of ${attempts})`
  );
}

export function cursorAutoReviewRefusal(model: string | undefined): string {
  const subject = model === undefined ? "Cursor's current model" : `the model ${JSON.stringify(model)}`;
  return (
    `codemux: cursor cannot run at --auto medium with ${subject}: Cursor reported that Auto-review is ` +
    "unavailable for this session (it needs a classifier-capable model and the team's permission) and fell " +
    "back to its Allowlist mode, where a headless run rejects every command that needs approval. codemux " +
    "stopped the run instead of letting it continue at a lower level. Run it again (Cursor decides this at " +
    "each start from its backend's model list), name a classifier-capable model (for example -m auto), or " +
    "choose another level (--auto low or --auto high)"
  );
}

/** The stop rule for a launch that carries `--auto-review`; undefined for
 * every other level, whose launches never ask for Auto-review. */
export function cursorAutoReviewStop(
  autonomy: AutonomyLevel | undefined,
  model: string | undefined
): StderrStopRule | undefined {
  if (autonomy !== "medium") return undefined;
  const rule: StderrStopRule = (stderr) => (UNAVAILABLE_LINE.test(stderr) ? cursorAutoReviewRefusal(model) : null);
  rule.retry = { retries: CURSOR_AUTO_REVIEW_RETRIES, outputSeen: cursorOutputSeen, notice: cursorAutoReviewRetryNotice };
  return rule;
}
