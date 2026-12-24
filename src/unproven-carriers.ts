/**
 * Carriers that are implemented and have no live run yet.
 *
 * A parity cell turns supported only after a live run through codemux on
 * that harness (docs/RELEASE-GATE.md). A carrier whose harness has no
 * login on the test host cannot get that run there. Such a carrier is
 * listed here: its launch is refused with the cell's own refusal text, as
 * before the carrier existed, so the cell stays a blocking gap (a session
 * whose permission channel is unproven is not refused: it runs as before
 * the carrier existed, without the channel). Setting
 * `CODEMUX_TRY_UNPROVEN=1` in codemux's own environment lets the launch
 * through, which is how the live run is made. Each entry names the
 * command that proves it. After the proof the entry is removed and the
 * cell is declared supported. A proof is two launches: one under a limit
 * it does not reach, which ends with its reading, and one that reaches its
 * limit and is stopped the documented way. Proven on 2026-12-24 (macOS,
 * Claude Code 2.1.337, Cursor 2026.12.23) and removed from the list: the
 * TUI limit on Claude Code, Z.AI and Cursor (src/tui-budget.ts) and the
 * session limit on Z.AI (src/session/session-budget-carriers.ts).
 */
import type { AgentId } from "./types.js";

export const TRY_UNPROVEN_ENV = "CODEMUX_TRY_UNPROVEN";

export type UnprovenCell = "session.max-budget-usd" | "tui.max-budget-usd" | "tui.provider-override.max-context-tokens" | "session.permission-channel" | "run.events-out" | "run.max-budget-usd.own-login";

/** The unproven carriers, by cell and harness, each with the command of its live proof. */
export const UNPROVEN_CARRIERS: Readonly<Record<UnprovenCell, Partial<Record<AgentId, string>>>> = {
  "tui.max-budget-usd": {
    // 2026-12-24: Pi on the test host has no provider login ("No models available"); its TUI did load the extension.
    // The Mac that proved Claude Code and Z.AI the same day has no Pi login either (an empty auth.json).
    pi: "CODEMUX_TRY_UNPROVEN=1 codemux check -a pi --tui --max-budget-usd 0.01",
  },
  "session.max-budget-usd": {
    pi: "CODEMUX_TRY_UNPROVEN=1 codemux session -a pi --max-budget-usd 0.01",
    // 2026-12-24, macOS, Cursor 2026.12.23: a session under a limit it did not reach ended with its reading
    // (1 model request, 0.005088 of 0.05 USD). No session reached its limit: a Cursor session's second turn did not end that day, with or without a limit.
    cursor: "CODEMUX_TRY_UNPROVEN=1 codemux session -a cursor -m <model with a list price> --max-budget-usd 0.01",
  },
  "session.permission-channel": {
    // Cursor is not installed on the test host. Its turns at --auto low keep the print mode, which asks nobody,
    // unless the launch asks to try the ACP server (src/session/cursor-acp.ts).
    cursor: "CODEMUX_TRY_UNPROVEN=1 codemux session -a cursor --auto low",
    // 2026-12-24: the test host's Antigravity account is at its quota limit, so no turn got far enough to ask
    // (src/session/agy-ask-driver.ts).
    agy: "CODEMUX_TRY_UNPROVEN=1 codemux session -a agy --auto low",
  },
  // A harness is listed until a live run through codemux shows its two files with a message, a tool call and a
  // tool result (docs/events-out.md). The path is outside the working directory. Pass: exit 0 and those counts above zero.
  "run.events-out": {
    // The test host has no Codex login. 2026-12-24, on the Mac that has one: the account was at its usage limit; the
    // run wrote both files and ended in the provider's refusal ("You've hit your usage limit").
    codex:"CODEMUX_TRY_UNPROVEN=1 codemux run -a codex --auto medium --sandbox-strict --result-json --events-out <new file outside the working directory> -p 'Create alpha.txt containing ok, then read it back.'",
    // 2026-12-24: the test host's Antigravity account was at its quota limit; the run wrote both files and ended in the provider's refusal.
    agy: "CODEMUX_TRY_UNPROVEN=1 codemux run -a agy --auto medium --sandbox-strict --result-json --events-out <new file outside the working directory> -p 'Create alpha.txt containing ok, then read it back.'",
  },
  // A limit kept from the harness's own usage records on its own login. The proof is two runs on that login type: one
  // under a limit it does not reach (exit 0, a `budget` block whose requests and spent_usd are above zero), and the same
  // command with --max-budget-usd 0.01 and a stated price of 100000 USD per million tokens (exit 1, failure_code budget-limit).
  "run.max-budget-usd.own-login": {
    // The test host has no GitHub login. 2026-12-24, Copilot 1.0.85 against a stand-in for the GitHub and Copilot APIs:
    // within the limit, stopped at it, an unpriced model and a usage event without counts (src/adapters/copilot-spend.ts).
    copilot: "CODEMUX_TRY_UNPROVEN=1 codemux run -a copilot -m gpt-5-mini --result-json --max-budget-usd 1 -p 'Reply with the word ok.'",
    // The test host has no Qwen OAuth login. 2026-12-24, Qwen Code 0.24.0 on an API-key login against a stand-in endpoint, with the
    // meter route turned off so that the limit came from the stream's usage (src/adapters/qwen-spend.ts). The price is stated:
    // the models of a Qwen OAuth login have no list price.
    qwen: "CODEMUX_TRY_UNPROVEN=1 CODEMUX_QWEN_PROVIDER_INPUT_USD_PER_MTOK=1 CODEMUX_QWEN_PROVIDER_OUTPUT_USD_PER_MTOK=4 codemux run -a qwen --result-json --max-budget-usd 1 -p 'Reply with the word ok.'",
    // The test host has no Google account login. 2026-12-24, Gemini CLI 0.60.0 on an API-key login against a stand-in endpoint, with the
    // meter route turned off (an env file names the endpoint) so that the limit came from Gemini's chat record (src/adapters/gemini-spend.ts).
    // The price is stated: the table the carrier reads holds no Gemini model.
    gemini: "CODEMUX_TRY_UNPROVEN=1 CODEMUX_GEMINI_PROVIDER_INPUT_USD_PER_MTOK=1 CODEMUX_GEMINI_PROVIDER_OUTPUT_USD_PER_MTOK=4 codemux run -a gemini --result-json --max-budget-usd 1 -p 'Reply with the word ok.'",
    // The test host has no Factory login. 2026-12-24, Droid 0.221.0 on a model of its own customModels list against a stand-in endpoint, with the
    // meter route turned off (the entry sets extraHeaders) so that the limit came from the totals of Droid's session (src/adapters/droid-spend.ts).
    droid: "CODEMUX_TRY_UNPROVEN=1 codemux run -a droid -m <Factory model with a list price> --result-json --max-budget-usd 1 -p 'Reply with the word ok.'",
  },
  "tui.provider-override.max-context-tokens": {
    droid: "CODEMUX_TRY_UNPROVEN=1 CODEMUX_DROID_PROVIDER_BASE_URL=<url> CODEMUX_DROID_PROVIDER_API_KEY=<key> CODEMUX_DROID_PROVIDER_MODEL=<model> CODEMUX_DROID_PROVIDER_MAX_CONTEXT_TOKENS=1000 codemux check -a droid --tui",
  },
};

/** Whether codemux's own environment asks to try unproven carriers. */
export function tryingUnproven(environment: NodeJS.ProcessEnv = process.env): boolean {
  return environment[TRY_UNPROVEN_ENV]?.trim() === "1";
}

/** Whether this cell's carrier on this harness is implemented and has no live run. */
export function isUnproven(cell: UnprovenCell, agent: AgentId): boolean {
  return Object.hasOwn(UNPROVEN_CARRIERS[cell], agent);
}

/** Whether a launch must still be refused: the carrier is unproven and the launch did not ask to try it. */
export function refusedAsUnproven(cell: UnprovenCell, agent: AgentId, environment: NodeJS.ProcessEnv = process.env): boolean {
  return isUnproven(cell, agent) && !tryingUnproven(environment);
}

/** What a refusal of an unproven carrier adds to the cell's own text. */
export const UNPROVEN_HINT = `the carrier is implemented and no live run has shown it; set ${TRY_UNPROVEN_ENV}=1 to try it`;

/** The line a tried launch prints on stderr. */
export function unprovenNotice(cell: UnprovenCell, agent: AgentId): string {
  return `codemux: ${cell} on ${agent} has no live proof yet (${TRY_UNPROVEN_ENV}=1): check what the launch reports before relying on it`;
}
