// When an agy (Antigravity) session runs over `agy acp`, so that its
// permission requests reach the caller (agy-ask-driver.ts).
//
// `--auto low` is the level at which the caller answers. `read-only` never
// grants, `medium` and `high` allow by themselves, and
// `--permission-policy deny` and `--tools none` are carried by the print
// mode's `--settings`. A provider override rides `--settings` too, which
// `agy acp` does not take, so such a session keeps the print mode.
//
// No live session has run the ACP path (the test host's account is at its
// quota limit), so it is taken only when codemux's environment sets
// CODEMUX_TRY_UNPROVEN=1 (src/unproven-carriers.ts). Without it a session
// runs the print mode, as before the carrier existed.
import { refusedAsUnproven } from "../unproven-carriers.js";
import type { AutonomyLevel } from "../types.js";

export interface AgyAskMode {
  autonomy: AutonomyLevel;
  denyPolicy?: boolean | undefined;
  tools?: "none" | "default" | undefined;
  providerOverride?: boolean | undefined;
}

/** Whether an agy session with these settings runs over `agy acp`. */
export function agyAsks(mode: AgyAskMode, environment: NodeJS.ProcessEnv = process.env): boolean {
  return mode.autonomy === "low" && mode.denyPolicy !== true && mode.tools !== "none" && mode.providerOverride !== true &&
    !refusedAsUnproven("session.permission-channel", "agy", environment);
}

/** Whether a session's command is the ACP server. */
export function agyCommandAsks(argv: readonly string[]): boolean {
  return argv.at(-1) === "acp" && argv.at(-2) === "agy";
}
