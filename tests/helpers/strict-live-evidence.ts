import type { AgentId } from "../../src/types.js";

export const STRICT_MODES = ["run", "check", "session", "tui"] as const;
export type StrictMode = (typeof STRICT_MODES)[number];

/** One failed or missing live probe. `code` is null when no probe was run;
 * `stderr` then says so. `date` is the day of the observation, which the
 * declaration's evidence must name. The 2026-11-11 probes were run-mode
 * probes: `everyMode` records that one result under all four modes, as
 * the reason a mode is not supported, not as a probe of that mode. */
export interface StrictLiveFailure { code: number | null; stdout: string; stderr: string; date: string }
/** One live probe that answered OK. `stdout` is the answer text. */
export interface StrictLiveOk { code: number; stdout: string; date: string; scode: string; harness: string; command: string }

const everyMode = (failure: Omit<StrictLiveFailure, "date">): Record<StrictMode, StrictLiveFailure> => {
  const dated = { ...failure, date: "2026-11-11" };
  return { run: dated, check: dated, session: dated, tui: dated };
};
const noTui: StrictLiveFailure = { code: null, stdout: "", stderr: "no live TUI run", date: "2026-12-08" };

/** Excerpts of the macOS probes of 2026-11-11 (scode 0.6.5) and 2026-12-08
 * (scode 0.7.0), per launch mode. Paths are generalized here; the scratch
 * reports retain exact commands, paths, and full logs.
 * A transport exit of zero is insufficient: the OK probe must answer OK.
 */
export const STRICT_LIVE_FAILURES: Partial<Record<AgentId, Partial<Record<StrictMode, StrictLiveFailure>>>> = {
  codex: everyMode({ code: 1, stdout: "", stderr: "Error: codex exited 0 with an empty answer" }),
  claude: everyMode({ code: 0, stdout: "UserPromptSubmit operation blocked by hook: external hook script: Operation not permitted", stderr: "" }),
  zai: everyMode({ code: 0, stdout: "UserPromptSubmit operation blocked by hook: external hook script: Operation not permitted", stderr: "" }),
  kimi: everyMode({ code: 1, stdout: "", stderr: "syscall: watch, code: EPERM, path: ~/.agents; Error: kimi exited 0 with an empty answer" }),
  copilot: everyMode({ code: 64, stdout: "", stderr: "Copilot refuses repository executable configuration: <worktree>/.claude/settings.json" }),
  agy: everyMode({ code: 64, stdout: "", stderr: "strict sandbox cannot read env-wrapped executable ~/.local/bin/agy; scode has no read-only path grant" }),
  cline: everyMode({ code: 64, stdout: "", stderr: "strict sandbox cannot read env-wrapped executable <fixture>/cline; scode has no read-only path grant" }),
  aider: everyMode({ code: 71, stdout: "", stderr: "sandbox-exec: execvp() of '~/.local/pipx/venvs/aider-chat/bin/aider' failed: Operation not permitted" }),
  openhands: everyMode({ code: 71, stdout: "", stderr: "sandbox-exec: execvp() of '~/.local/share/uv/tools/openhands/bin/openhands' failed: Operation not permitted" }),
  goose: everyMode({ code: 1, stdout: "", stderr: "Failed to create session database directory: Os { code: 17, kind: AlreadyExists, message: File exists }" }),
  droid: everyMode({ code: 1, stdout: "", stderr: "droid reported 503 auth_unavailable: no auth available" }),
  gemini: everyMode({ code: 1, stdout: "", stderr: "Cannot read package config <worktree>/package.json: operation not permitted; ERR_INVALID_PACKAGE_CONFIG" }),
  pi: everyMode({ code: 1, stdout: "", stderr: "Cannot read package config <worktree>/package.json: operation not permitted; ERR_INVALID_PACKAGE_CONFIG" }),
  qwen: everyMode({ code: 1, stdout: "", stderr: "Cannot read package config <worktree>/package.json: operation not permitted; ERR_INVALID_PACKAGE_CONFIG" }),
  opencode: { tui: noTui },
  cursor: {
    session: { code: 1, stdout: "", date: "2026-12-08",
      stderr: "unusable harness output: the cursor turn printed no result object (exited with code 134); node::InitializeOncePerProcessInternal" },
    tui: noTui,
  },
};

const ok = (harness: string, command: string): StrictLiveOk =>
  ({ code: 0, stdout: "OK\n", date: "2026-12-08", scode: "0.7.0", harness, command });

/** Live probes that answered OK under --sandbox-strict, from plain launches.
 * A strict cell may be declared supported only with an entry here. */
export const STRICT_LIVE_OK: Partial<Record<AgentId, Partial<Record<StrictMode, StrictLiveOk>>>> = {
  opencode: {
    run: ok("OpenCode 1.19.5", "run -s --sandbox-strict"),
    check: ok("OpenCode 1.19.5", "check -s --sandbox-strict"),
    session: ok("OpenCode 1.19.5", "session -s --sandbox-strict"),
  },
  cursor: {
    run: ok("Cursor 2026.12.04", "run -s --sandbox-strict"),
    check: ok("Cursor 2026.12.04", "check -s --sandbox-strict"),
  },
};

export function strictOkProbePassed(result: { code: number | null; stdout: string }): boolean {
  return result.code === 0 && result.stdout.trim() === "OK";
}
