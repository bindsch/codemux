import { limitation, supported } from "./features.js";

const test = "tests/sandbox-strict-live-evidence.test.ts";
/** Fixture proof of the runtime grants. A strict cell is declared supported
 * only with a live OK probe recorded in tests/helpers/strict-live-evidence.ts. */
const grantsTest = "tests/sandbox-strict-grants.test.ts";
const liveOk = (harness: string, probe: string, condition: string) => supported(grantsTest,
  `Live on 2026-12-08, macOS, scode 0.7.0, ${harness}: ${probe} under --sandbox-strict answered OK (exit 0). ${condition}`);
const openCodeScode = "A strict launch on the operator's home runs with a cache and a state directory of its own under OpenCode's data directory (.codemux-strict) and is granted nothing writable in the operator's cache, state, or install directory. Requires scode 0.6.7 or newer; an older scode refuses the ordinary launch with exit 64.";
const cursorScode = "Requires scode 0.6.7 or newer for the read-only grant of the launcher's directory.";
/** Headless probes of 2026-12-09: run, check, and one session turn each answered OK. */
const headless = (harness: string, platform: "macOS" | "Linux", launch: string, condition: string, date = "2026-12-09") => {
  const cell = (probe: string) => supported(grantsTest,
    `Live on ${date}, ${platform}, scode 0.7.0, ${harness}: ${probe} under --sandbox-strict answered OK (exit 0), ${launch}. ${condition}`);
  return { run: cell("a run"), check: cell("a check"), session: cell("one session turn") };
};
const LOGIN = "from the plain launch on the harness's own login";
const OVERRIDE = "through the provider override on a GLM 5.3 endpoint (the harness has no login on the probe machines)";
const HOOKS = "Hook programs outside the project and the harness state need the sandboxAllowRo configuration list.";
/** A strict TUI on macOS needs the scode release that allows terminal control requests under --strict. */
const TUI_FLOOR = "On macOS a strict TUI requires scode 0.7.1 or newer (src/cli-runtime/strict-tui-scode-floor.ts); an older scode refuses the launch with exit 64.";
/** A TUI cell whose live probe (codemux check --tui) answered under strict. */
const tuiOk = (harness: string, platform: "macOS" | "Linux", scode: string, launch: string, condition = "", date = "2026-12-13") => supported(grantsTest,
  `Live on ${date}, ${platform}, scode ${scode}, ${harness}: the TUI probe (codemux check --tui) under --sandbox-strict answered OK (exit 0), ${launch}. ${TUI_FLOOR}${condition === "" ? "" : ` ${condition}`}`);
const STRICT_HOME_TUI = "The TUI runs from the private home a strict run uses (src/strict-tui-launch.ts), created for the launch and removed when the TUI exits.";
/** Strict cells with a passing live probe. Every other strict cell stays a limitation. */
export const STRICT_SUPPORTED = {
  opencode: headless("OpenCode 1.19.5", "Linux", LOGIN, openCodeScode, "2026-12-12"),
  cursor: {
    run: liveOk("Cursor 2026.12.04", "a plain run", cursorScode),
    check: liveOk("Cursor 2026.12.04", "a plain check", cursorScode),
    session: supported(grantsTest, `Live on 2026-12-09, macOS, scode 0.7.0, Cursor 2026.12.04: one session turn under --sandbox-strict answered OK (exit 0), from the plain launch on the harness's own login, with codemux's stderr redirected to a file and to a pipe. ${cursorScode} The 2026-12-08 abort (exit 134) came from the session child inheriting a stderr file outside the sandbox; the session now copies such a stderr through a pipe.`),
  },
  agy: headless("Antigravity 1.5.25", "Linux", LOGIN, "Requires scode 0.6.7 or newer for the exact-file read-only grant of the wrapped executable."),
  claude: headless("Claude Code 2.1.317", "Linux", LOGIN, `${HOOKS} With it, a plain run on macOS (Claude Code 2.1.337) also answered OK.`),
  codex: headless("Codex 0.169.0", "Linux", LOGIN, HOOKS),
  zai: headless("Claude Code 2.1.337", "macOS", "from the plain Z.AI launch, with the operator's hook directories listed in sandboxAllowRo", HOOKS),
  pi: headless("Pi 0.85.1", "Linux", OVERRIDE, "Strict grants the nearest package.json above the project read-only."),
  cline: headless("Cline 3.0.74", "Linux", OVERRIDE, "A harness installed as a package outside the system roots gets its node_modules directory read-only."),
  copilot: headless("Copilot 1.0.85", "Linux", OVERRIDE, "A harness installed as a package outside the system roots gets its node_modules directory read-only."),
  droid: headless("Droid 0.221.0", "Linux", OVERRIDE, "The first session probe sent its shutdown during a slow first turn and was cut by the 30-second shutdown grace; two reruns answered OK."),
  qwen: headless("Qwen 0.24.0", "Linux", OVERRIDE, "Every strict Qwen launch runs from a private Qwen home that inherits the settings file, because strict grants nothing under the operator's .qwen directory; a session keeps its home for its turns and a resume. The OAuth login path, which copies the access token only, has fixture coverage only."),
  aider: headless("Aider 0.86.2", "Linux", OVERRIDE, "Strict grants the launcher's virtual environment and codemux's own Aider configuration files read-only. A plain Aider run prints its interface text around the answer line."),
  openhands: headless("OpenHands 1.16.0", "Linux", OVERRIDE, "Strict grants the launcher's virtual environment read-only."),
  goose: headless("Goose 1.50.1", "Linux", OVERRIDE, "Strict grants Goose's directories under the XDG state and data roots."),
  kimi: headless("Kimi 2.7.2", "macOS", LOGIN, "Every strict Kimi launch runs from a private Kimi home that receives copies of the operator's config.toml, mcp.json, and AGENTS.md. Codemux grants that home, the operator's credentials directory, and the refresh-lock directory beside it, and nothing else under the operator's .kimi-code directory; the login stays shared because Kimi's 15-minute access token needs its rotating refresh token. For the native binary, which scode knows by name, scode itself also opens the operator's .kimi-code directory (its harness-state rule, as for Claude and Codex); the probe ran that binary. The npm package form gets codemux's three grants only and has fixture coverage only.", "2026-12-11"),
  gemini: headless("Gemini 0.60.0", "Linux", "through the provider override on a loopback stand-in provider that answers OK (a sandbox probe; no model and no Google login were involved)",
    "Every strict Gemini launch runs from a private home that inherits the settings file and receives an access-token-only copy of the login, because strict grants nothing under the operator's .gemini directory. Runs and checks need scode 0.6.7 or newer for it; an older scode refuses them with exit 64. The login path has fixture coverage only."),
};
/** The TUI cells. Supported only with a live TUI answer under strict. */
export const STRICT_TUI = {
  agy: tuiOk("Antigravity 1.5.29", "Linux", "0.7.0", LOGIN),
  codex: tuiOk("Codex 0.169.0", "Linux", "0.7.0", LOGIN, HOOKS),
  claude: tuiOk("Claude Code 2.1.317", "Linux", "0.7.0", LOGIN,
    `${HOOKS} On 2026-12-13 the same probe on that host started the TUI under strict and submitted the prompt, and the account's weekly limit refused it. Z.AI, which runs the Claude Code binary (2.1.337), answered under strict on macOS with scode 0.7.1 that day.`, "2026-12-09"),
  zai: tuiOk("Claude Code 2.1.337", "macOS", "0.7.1", "from the plain Z.AI launch", HOOKS),
  cursor: tuiOk("Cursor 2026.12.10", "macOS", "0.7.1", LOGIN, cursorScode),
  pi: tuiOk("Pi 0.85.1", "Linux", "0.7.0", OVERRIDE),
  cline: tuiOk("Cline 3.0.74", "Linux", "0.7.0", OVERRIDE),
  copilot: tuiOk("Copilot 1.0.85", "Linux", "0.7.0", OVERRIDE),
  aider: tuiOk("Aider 0.86.2", "Linux", "0.7.0", OVERRIDE,
    "The TUI reads the operator's .aider.conf.yml; a file its read list names outside the project needs the sandboxAllowRo configuration list."),
  openhands: tuiOk("OpenHands 1.16.0", "Linux", "0.7.0", OVERRIDE),
  opencode: tuiOk("OpenCode 1.19.5", "Linux", "0.7.0", "through the provider override on a GLM 5.3 endpoint", openCodeScode),
  qwen: tuiOk("Qwen 0.24.0", "Linux", "0.7.0", OVERRIDE, STRICT_HOME_TUI),
  goose: tuiOk("Goose 1.50.1", "Linux", "0.7.0", OVERRIDE,
    "An override TUI starts `goose session`: bare `goose` with no Goose config file opens the provider setup screen and ignores the override."),
  gemini: tuiOk("Gemini 0.60.0", "Linux", "0.7.0",
    "through the provider override on a loopback stand-in provider that answers the probe word (a sandbox probe; no model and no Google login were involved)", STRICT_HOME_TUI),
  droid: limitation(
    "Interactive Droid asks for a Factory account login before it accepts a prompt, also under a provider override, and no probe machine holds that login. The Droid TUI launch uses the same sandbox builder and strict runtime grants as run, check, and session, which answered OK live through the override. The remaining gap is a live TUI answer under strict from a signed-in Droid.",
    "2026-12-13, Droid 0.221.0 on Linux with scode 0.7.0: codemux check --tui under --sandbox-strict through the provider override stopped at 'Please login with your Factory account' (exit 1: the harness asks for a login). The same screen appeared without strict on 2026-12-09, and on macOS on 2026-12-12, where Droid is not signed in either. tests/sandbox-strict-grants.test.ts covers the grants by fixture.",
    "the harness asks for a login", test),
  kimi: tuiOk("Kimi 2.10.0", "macOS", "0.7.1", LOGIN,
    `${STRICT_HOME_TUI} The home carries Kimi's own .skip-migration-from-kimi-cli marker: without it Kimi 2.10.0 opens the kimi-cli import dialog on a new home and never reaches the prompt. The probe used the clerk model and typed its prompt a second time, because Kimi 2.10.0 discards input while its fullscreen interface starts. The same probe answered on Linux with scode 0.7.0 that day.`),
};
