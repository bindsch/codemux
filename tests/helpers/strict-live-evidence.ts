import type { AgentId } from "../../src/types.js";

export const STRICT_MODES = ["run", "check", "session", "tui"] as const;
export type StrictMode = (typeof STRICT_MODES)[number];

/** One failed or missing live probe. `code` is null when no probe was run;
 * `stderr` then says so. `date` is the day of the observation, which the
 * declaration's evidence must name. */
export interface StrictLiveFailure { code: number | null; stdout: string; stderr: string; date: string }
/** One live probe that answered OK. `stdout` is the answer text. */
export interface StrictLiveOk {
  code: number; stdout: string; date: string; scode: string; harness: string; command: string;
  /** Where the probe ran. */
  platform: "macOS" | "Linux";
  /** How the harness reached a model: its own login, codemux's provider
   * override on a real endpoint, or the override on a loopback stand-in
   * that answers every request with OK (a sandbox probe with no model). */
  launch: "login" | "provider override" | "stand-in provider";
  /** The harness prints its whole transcript in a plain run; the answer is one line of it. */
  transcript?: true;
  /** A TUI probe (codemux check --tui): the answer is the probe word in uppercase. */
  tui?: true;
}

/** Excerpts of the live probes per launch mode. Paths are generalized
 * here; the scratch reports retain exact commands, paths, and full logs.
 * A transport exit of zero is insufficient: the OK probe must answer.
 */
export const STRICT_LIVE_FAILURES: Partial<Record<AgentId, Partial<Record<StrictMode, StrictLiveFailure>>>> = {
  // 2026-12-13, Linux, through the provider override: interactive Droid
  // stops at the Factory login screen with or without strict.
  droid: { tui: { code: 1, stdout: "", stderr: "Error: droid TUI probe failed: the harness asks for a login", date: "2026-12-13" } },
};

const ok = (harness: string, command: string): StrictLiveOk =>
  ({ code: 0, stdout: "OK\n", date: "2026-12-08", scode: "0.7.0", harness, command, platform: "macOS", launch: "login" });
/** The run, check, and session probes for one harness (2026-12-09 unless dated). */
const headless = (harness: string, platform: StrictLiveOk["platform"], launch: StrictLiveOk["launch"],
  run: Partial<StrictLiveOk> = {}, date = "2026-12-09"): Partial<Record<StrictMode, StrictLiveOk>> => {
  const probe = (mode: StrictMode): StrictLiveOk =>
    ({ code: 0, stdout: "OK\n", date, scode: "0.7.0", harness, command: `${mode} -s --sandbox-strict`, platform, launch });
  return { run: { ...probe("run"), ...run }, check: probe("check"), session: probe("session") };
};
/** Aider prints its interface text around the answer in a plain run. */
const AIDER_RUN_STDOUT = "Aider v0.86.2\nModel: openai/glm-5.3 with whole edit format\nGit repo: none\nRepo-map: disabled\n\nOK\n\nTokens: 586 sent, 2 received.\n";

/** Live probes that answered OK under --sandbox-strict, from plain launches.
 * A strict cell may be declared supported only with an entry here. */
export const STRICT_LIVE_OK: Partial<Record<AgentId, Partial<Record<StrictMode, StrictLiveOk>>>> = {
  // Probed again on Linux on 2026-12-12, after strict launches got a cache
  // and a state directory of their own (review 20).
  opencode: headless("OpenCode 1.19.5", "Linux", "login", {}, "2026-12-12"),
  cursor: {
    run: ok("Cursor 2026.12.04", "run -s --sandbox-strict"),
    check: ok("Cursor 2026.12.04", "check -s --sandbox-strict"),
    session: { ...ok("Cursor 2026.12.04", "session -s --sandbox-strict"), date: "2026-12-09" },
  },
  agy: headless("Antigravity 1.5.25", "Linux", "login"),
  claude: headless("Claude Code 2.1.317", "Linux", "login"),
  codex: headless("Codex 0.169.0", "Linux", "login"),
  zai: headless("Claude Code 2.1.337", "macOS", "login"),
  pi: headless("Pi 0.85.1", "Linux", "provider override"),
  cline: headless("Cline 3.0.74", "Linux", "provider override"),
  copilot: headless("Copilot 1.0.85", "Linux", "provider override"),
  droid: headless("Droid 0.221.0", "Linux", "provider override"),
  qwen: headless("Qwen 0.24.0", "Linux", "provider override"),
  aider: headless("Aider 0.86.2", "Linux", "provider override", { stdout: AIDER_RUN_STDOUT, transcript: true }),
  openhands: headless("OpenHands 1.16.0", "Linux", "provider override"),
  goose: headless("Goose 1.50.1", "Linux", "provider override"),
  gemini: headless("Gemini 0.60.0", "Linux", "stand-in provider"),
  // 2026-12-11, native binary, clerk model, from the private strict home.
  kimi: headless("Kimi 2.7.2", "macOS", "login", {}, "2026-12-11"),
};

/** One TUI probe (codemux check --tui) that answered under strict. The
 * probe asks for a random lowercase word in uppercase; `stdout` is the
 * answer the probe read from the screen. */
const tui = (harness: string, platform: StrictLiveOk["platform"], launch: StrictLiveOk["launch"], answer: string,
  scode = "0.7.0", date = "2026-12-13"): StrictLiveOk =>
  ({ code: 0, stdout: `${answer}\n`, date, scode, harness, command: "check --tui -s --sandbox-strict", platform, launch, tui: true });

/** Live TUI probes that answered under --sandbox-strict. */
export const STRICT_LIVE_TUI_OK: Partial<Record<AgentId, StrictLiveOk>> = {
  // Linux, 2026-12-13, scode 0.7.0, the tree of that day.
  agy: tui("Antigravity 1.5.29", "Linux", "login", "OKWCEYNEEB"),
  codex: tui("Codex 0.169.0", "Linux", "login", "OKAEPTMWCG"),
  pi: tui("Pi 0.85.1", "Linux", "provider override", "OKKAVHTLGO"),
  cline: tui("Cline 3.0.74", "Linux", "provider override", "OKNVTVATVK"),
  copilot: tui("Copilot 1.0.85", "Linux", "provider override", "OKOQTPOGOF"),
  aider: tui("Aider 0.86.2", "Linux", "provider override", "OKDXBYMRUZ"),
  openhands: tui("OpenHands 1.16.0", "Linux", "provider override", "OKKUYFHUCR"),
  opencode: tui("OpenCode 1.19.5", "Linux", "provider override", "OKPSVHPYPQ"),
  qwen: tui("Qwen 0.24.0", "Linux", "provider override", "OKRDSQURAD"),
  goose: tui("Goose 1.50.1", "Linux", "provider override", "OKPPEMDBYT"),
  gemini: tui("Gemini 0.60.0", "Linux", "stand-in provider", "OKIWYFQSYS"),
  // macOS, 2026-12-13, scode 0.7.1.
  zai: tui("Claude Code 2.1.337", "macOS", "login", "OKASFDRJIV", "0.7.1"),
  cursor: tui("Cursor 2026.12.10", "macOS", "login", "OKKRPTNKYE", "0.7.1"),
  // The clerk model, from the private strict home. Linux answered too (OKDGWOQJMS).
  kimi: tui("Kimi 2.10.0", "macOS", "login", "OKRXQCEXQQ", "0.7.1"),
  // Linux, 2026-12-09. The 2026-12-13 rerun reached the provider, which
  // refused the prompt for the account's weekly limit.
  claude: tui("Claude Code 2.1.317", "Linux", "login", "OKRMIZSMGH", "0.7.0", "2026-12-09"),
};

for (const [agent, entry] of Object.entries(STRICT_LIVE_TUI_OK)) (STRICT_LIVE_OK[agent as AgentId] ??= {}).tui = entry;

export function strictOkProbePassed(result: { code: number | null; stdout: string; transcript?: true; tui?: true }): boolean {
  if (result.code !== 0) return false;
  // A TUI probe answers the uppercase of its random word (ok plus letters).
  if (result.tui === true) return /^OK[A-Z]{6,16}$/.test(result.stdout.trim());
  if (result.transcript !== true) return result.stdout.trim() === "OK";
  // A transcript must hold the answer as a line of its own, and no hook refusal.
  return !result.stdout.includes("blocked by hook") && result.stdout.split("\n").some((line) => line.trim() === "OK");
}
