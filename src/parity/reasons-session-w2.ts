/**
 * Qwen, Agy, and OpenHands session limitations, with the native evidence
 * and current CLI gates that determine availability.
 */
import { limitation, supported, type FeatureState } from "./features.js";

// -- qwen -----------------------------------------------------------------


export const QWEN_SESSION_PERMISSION_POLICY: FeatureState = limitation(
  "A qwen session fixes its approval contract at spawn (--approval-mode bounds the whole turn) and the headless json wire only reports permission_denials in the result message — it never issues an askable permission request — so there is no separate deny channel for a session to bind.",
  "2026-11-09: installed @qwen-code/qwen-code 0.24.0 chunk-6XRR4RYH.js byte 29697 buildResultMessage (permission_denials on the result message; the can_use_tool control_request frame lives on the interactive stream-json wire); src/session/cli-agents.ts qwen approvals='none' note",
  "--permission-policy deny is unavailable for 'qwen'",
  "tests/qwen-session.test.ts",
);

// -- agy ------------------------------------------------------------------

export const AGY_SESSION_INTERRUPT: FeatureState = supported(
  "tests/session-agy-interrupt.test.ts",
  "agy's stream input accepts user events only (1.5.25 strings 'ignoring unknown stream input message event %q', 'stream input message is missing the \"event\" field'), so an interrupt stops the session's process and starts another on the same conversation with --conversation=<id>; the id comes from the session's first result or, on a first turn, from the init event agy prints at start. A first turn interrupted before that event ends the session. --turn-timeout uses the same stop. Live on 2026-12-11, Linux, scode 0.7.0, Antigravity 1.5.25, on its own login: turn 2 of a session, interrupted 20 s after it began a shell sleep, completed with finish interrupted, and turn 3 recalled the word turn 1 was given (exit 0); a first turn interrupted after 40 s kept its session under the init event's id and the next turn answered (exit 0); with --turn-timeout 40 a sleeping turn completed as interrupted and the next turn recalled the word (exit 0).",
);

export const AGY_SESSION_TOOLS: FeatureState = supported(
  "tests/session-agy-interrupt.test.ts",
  "--tools none passes the deny rule for every action family through --settings, as the run path's tools-none mode does; it requires --hermetic, whose private settings the rules extend. Live on 2026-12-11, Linux, scode 0.7.0, Antigravity 1.5.25, on its own login, --hermetic --auto high: asked to create a file, the control session created it (exit 0); with --tools none no file appeared and the answer quoted 'Permission denied for write_file(...). Matches user-configured deny rule.' (exit 0).",
);

// -- openhands ------------------------------------------------------------



export const OPENHANDS_SESSION_USAGE: FeatureState = supported("tests/openhands-usage.test.ts",
  "No openhands event carries token usage. A turn reports the difference between the accumulated counts in the conversation's saved state (base_state.json) after and before the turn; a resumed turn whose earlier state cannot be read reports nothing.");
