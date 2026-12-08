import { limitation, supported } from "./features.js";

const test = "tests/sandbox-strict-live-evidence.test.ts";
/** Fixture proof of the runtime grants. A strict cell is declared supported
 * only with a live OK probe recorded in tests/helpers/strict-live-evidence.ts. */
const grantsTest = "tests/sandbox-strict-grants.test.ts";
const liveOk = (harness: string, probe: string, condition: string) => supported(grantsTest,
  `Live on 2026-12-08, macOS, scode 0.7.0, ${harness}: ${probe} under --sandbox-strict answered OK (exit 0). ${condition}`);
const openCodeScode = "Requires scode 0.6.7 or newer; an older scode refuses the ordinary launch with exit 64.";
const cursorScode = "Requires scode 0.6.7 or newer for the read-only grant of the launcher's directory.";

/** Strict cells with a passing live probe. Every other strict cell stays a limitation. */
export const STRICT_SUPPORTED = {
  opencode: {
    run: liveOk("OpenCode 1.19.5", "a plain run", openCodeScode),
    check: liveOk("OpenCode 1.19.5", "a plain check", openCodeScode),
    session: liveOk("OpenCode 1.19.5", "one plain session turn", openCodeScode),
  },
  cursor: {
    run: liveOk("Cursor 2026.12.04", "a plain run", cursorScode),
    check: liveOk("Cursor 2026.12.04", "a plain check", cursorScode),
  },
};
const hookReason = "Strict does not grant operator hook programs outside the project or harness state. A blocked UserPromptSubmit hook can prevent the model call. Hermetic headless runs passed the live OK probe; ordinary runs with external hooks did not. Hermetic Codex and Z.AI sessions also answered OK in Round 3; Claude sessions remain untested because of quota. TUI has fixture coverage only.";
const hookEvidence = "2026-11-11, scode 0.6.5 on macOS: an external agentstat hook script was denied with Operation not permitted; its Python loader exited 2. Codex 0.166.0 returned a zero-token turn and no last message. Claude Code 2.1.317 (including Z.AI) reported UserPromptSubmit operation blocked by hook. Matching hermetic runs returned OK. Codex source hooks/src/events/user_prompt_submit.rs treats exit 2 as a block; exec/src/event_processor_with_jsonl_output.rs drops HookCompleted events.";

export const STRICT_LIMITATIONS = {
  agy: limitation(
    "Before scode 0.6.7, strict refuses env-wrapped executables outside system read grants with exit 64 at every wrapper depth. Scode 0.6.7+ uses exact-file --allow-ro grants. Runtime dependencies and hooks still need their own access; no newer live OK probe is claimed.",
    "2026-11-11, scode 0.6.5 --help: --allow PATH Request recursive access (subject to policy precedence; repeatable); --ro Mount project directory read-only. No read-only path grant exists. A non-agent strict cat of ~/.local/bin/agy failed with Operation not permitted; the installed wrapped launch is refused before spawn.",
    "strict sandbox cannot read env-wrapped executable", test),
  opencode: limitation(
    "The OpenCode TUI launch uses the same sandbox builder and strict runtime grants as run, check, and session, which answered OK live. No TUI was run live under strict, so no live TUI support is claimed. The remaining gap is the missing live TUI probe.",
    "2026-12-08, OpenCode 1.19.5 with scode 0.7.0 on macOS: plain run, check, and one session turn under --sandbox-strict answered OK (exit 0); a hermetic strict run also answered OK. tests/sandbox-strict-grants.test.ts covers the grants by fixture. No TUI was started.",
    "no live TUI run", test),
  cline: limitation(
    "Cline sessions use an env wrapper. Before scode 0.6.7, strict refuses installations outside system read grants. Scode 0.6.7+ uses exact-file --allow-ro grants. Cline is not installed locally, so no live strict support is claimed.",
    "2026-11-11, scode 0.6.5 --help: --allow PATH Request recursive access; --ro applies only to the project. A fixture-backed Cline session outside system roots exits 64 naming its env-wrapped executable. No installed Cline binary was probed.",
    "strict sandbox cannot read env-wrapped executable", test),
  aider: pythonLauncherLimitation("Aider", "~/.local/pipx/venvs/aider-chat/bin/aider"),
  openhands: pythonLauncherLimitation("OpenHands", "~/.local/share/uv/tools/openhands/bin/openhands"),
  goose: limitation(
    "On 2026-11-11 the installed Goose could not initialize its state database under strict. Strict now grants Goose's directories under the XDG state and data roots. No Goose login exists on the probe machine, so no live OK probe was run with the grants. The remaining gap is the missing live probe; every mode has fixture coverage only.",
    "2026-11-11, default-model probe with scode 0.6.5: logging at ~/.local/state/goose/logs failed with File exists, then session_manager.rs:930 panicked creating the session database directory; exit 1. No OK answer. 2026-12-08: tests/sandbox-strict-grants.test.ts covers the state and data grants by fixture; no live probe was run.",
    "Failed to create session database directory", test),
  droid: limitation(
    "Local validation limitation: the default-model probe failed on upstream authentication. No strict runtime success is claimed; this is not a demonstrated sandbox denial.",
    "2026-11-11, Droid 0.221.0 default-model strict probe: HTTP 503 auth_unavailable for claude-fable-5-1, exit 1. No denied filesystem path or OK answer.",
    "auth_unavailable", test),
  gemini: nodePackageLimitation("Gemini", " Strict does not grant Gemini's settings directory (it holds settings the CLI later loads outside a sandbox, and ~/.gemini also Antigravity's login token), so an ordinary strict launch still fails there."),
  pi: nodePackageLimitation("Pi", ""),
  qwen: nodePackageLimitation("Qwen", " Strict does not grant Qwen's settings directory (~/.qwen holds settings the CLI later loads outside a sandbox), so an ordinary strict launch still fails there."),
  codex: limitation(hookReason, hookEvidence, "codex exited 0 with an empty answer", test),
  claude: limitation(hookReason, hookEvidence, "UserPromptSubmit operation blocked by hook", test),
  zai: limitation(hookReason, hookEvidence, "UserPromptSubmit operation blocked by hook", test),
  kimi: limitation(
    "On 2026-11-11 Kimi 2.5.2 aborted under strict: it watches the shared .agents directory, which was outside its scode state grant. With scode 0.6.7 or newer, strict now grants that directory read-only when the launch keeps HOME. No Kimi probe was run with the grant. The remaining gap is the missing live probe; every mode has fixture coverage only.",
    "2026-11-11, installed Kimi 2.5.2 with scode 0.6.5: watch on ~/.agents raised EPERM; codemux exited 1 with an empty answer. The next clerk probe stopped before launch at 0% remaining quota. The installed main.cjs stack names Actor.start and syscall watch. 2026-12-08: tests/sandbox-strict-grants.test.ts covers the grant by fixture; no live probe was run.",
    "EPERM", test),
  cursorSession: limitation(
    "A strict Cursor session turn aborts at startup: the cursor process exits 134 inside Node's InitializeOncePerProcess, with the same grants under which strict run and check answer OK. The same session without --sandbox-strict answers. The cause has not been found.",
    "2026-12-08, Cursor 2026.12.04 with scode 0.7.0 on macOS: one session turn under --sandbox-strict printed a native stack trace naming node::InitializeOncePerProcessInternal; codemux reported that the cursor turn printed no result object (exited with code 134) and ended the session with harness_failed. The same session without --sandbox-strict answered OK (exit 0).",
    "the cursor turn printed no result object (exited with code 134)", test),
  cursor: limitation(
    "The Cursor TUI launch uses the same sandbox builder and strict runtime grants as run and check, which answered OK live. No TUI was run live under strict, and a strict session turn aborts, so no live TUI support is claimed. The remaining gap is the missing live TUI probe.",
    "2026-12-08, Cursor 2026.12.04 with scode 0.7.0 on macOS: plain run and check under --sandbox-strict answered OK (exit 0); a strict session turn exited 134. tests/sandbox-strict-grants.test.ts covers the launcher-directory grant by fixture. No TUI was started.",
    "no live TUI run", test),
  copilot: limitation(
    "Local validation limitation: the default-model probe is refused because an ancestor repository carries executable configuration. No live strict support is claimed.",
    "2026-11-11, default-model strict probe from the worktree's scratch directory: exit 64, Copilot refuses repository executable configuration at the worktree's .claude/settings.json. No sandbox was started, so there is no denied path.",
    "Copilot refuses repository executable configuration", test),
};

function nodePackageLimitation(name: string, stateGrant: string) {
  return limitation(
    `On 2026-11-11 the installed Node harness could not read the nearest package.json above the strict probe project. With scode 0.6.7 or newer, strict now grants that one manifest read-only by exact path; no broad ancestor grant is added.${stateGrant} No ${name} login exists on the probe machine, so no live OK probe was run with the grant. The remaining gap is the missing live probe; every mode has fixture coverage only.`,
    "2026-11-11, default-model strict probe under the codemux worktree with scode 0.6.5 and Node 26.12.1: Cannot read package config at the worktree's package.json: operation not permitted; ERR_INVALID_PACKAGE_CONFIG, exit 1. No OK answer. 2026-12-08: tests/sandbox-strict-grants.test.ts covers the manifest grant by fixture; no live probe was run.",
    "ERR_INVALID_PACKAGE_CONFIG", test);
}

function pythonLauncherLimitation(name: string, launcher: string) {
  return limitation(
    `On 2026-11-11 the installed Python launcher could not start under strict. With scode 0.6.7 or newer, strict now grants the launcher's virtual environment read-only, and its base interpreter when that is outside the system roots. No ${name} login exists on the probe machine, so no live OK probe was run with the grants. The remaining gap is the missing live probe; every mode has fixture coverage only.`,
    `2026-11-11, default-model probe with scode 0.6.5: sandbox-exec execvp of ${launcher} failed: Operation not permitted; exit 71. No OK answer. 2026-12-08: tests/sandbox-strict-grants.test.ts covers the environment grants by fixture; no live probe was run.`,
    "Operation not permitted", test);
}
