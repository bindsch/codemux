import { expect, test } from "bun:test";
import { terminalReplies, TuiProbe, TUI_BLOCKERS, TUI_DIALOGS, TUI_READY, tuiProbePrompt, tuiProbeScreens, type TuiProbeAction } from "../src/tui-probe-screen.js";
import type { AgentId } from "../src/types.js";

// Startup screens as the harnesses drew them in the live probes of
// 2026-12-09 on Linux (escape sequences removed, paths generalized).
// No harness and no model is started here.
const timings = { settleMs: 100, forceTypeMs: 1_000, submitDelayMs: 50, resubmitMs: 30_000, timeoutMs: 60_000 };
const NONCE = "abcdefgh";
const { prompt } = tuiProbePrompt(NONCE);
const INTERFACE = "\x1b[?25l";

/** Feeds each screen once the previous one was answered; returns what the probe wrote. */
function drive(agent: AgentId, screens: readonly string[]): { writes: string[]; whys: string[]; verdict: TuiProbeAction | undefined } {
  const probe = new TuiProbe(NONCE, timings, TUI_DIALOGS[agent] ?? [], 0, TUI_BLOCKERS[agent] ?? [], TUI_READY[agent]);
  const writes: string[] = [];
  const whys: string[] = [];
  let verdict: TuiProbeAction | undefined;
  let now = 0;
  const run = (until: number) => {
    for (; now < until && !verdict; now += 10) {
      for (const action of probe.tick(now)) {
        if (action.kind === "write") { writes.push(action.data); whys.push(action.why); } else verdict = action;
      }
    }
  };
  // The next screen follows its predecessor's answer at once, as a redraw does.
  for (const [index, screen] of screens.entries()) {
    probe.feed(INTERFACE + screen.replace(/\n/g, "\r\n"), now);
    run(now + (index === screens.length - 1 ? 400 : 130));
  }
  return { writes, whys, verdict };
}

const CLAUDE_THEME = ` ❯ ✔ Dark mode
 Light mode
 Dark mode (colorblind-friendly)
 Light mode (colorblind-friendly)
 Dark mode (ANSI colors only)
 Light mode (ANSI colors only)
  1  function greet() {
  2 -  console.log("Hello, World!");
  2 +  console.log("Hello, Claude!");
  3  }
  Syntax theme: Monokai Extended (ctrl+t to disable)`;
const CLAUDE_SECURITY = `Security notes:
1. Claude can make mistakes.
   You're responsible for Claude's actions and should always
review them, especially when running code.
2. Due to prompt injection risks, only use it with code you trust
Learn more: https://code.claude.com/docs/en/security
Press Enter to continue…`;
const CLAUDE_TRUST = ` Accessing workspace:
 /work/project
 Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source
 project, or work from your team). If not, take a moment to review what's in this folder first.
 Claude Code'll be able to read, edit, and execute files here.
 Security guide
 ❯ No, exit
 Yes, I trust this folder
 Enter to confirm · Esc to cancel`;
const CLAUDE_READY = `❯
? for shortcuts · ← for agents`;

test("Claude Code: theme, security notes, then the trust list whose selection starts on No", () => {
  for (const agent of ["claude", "zai"] as const) {
    const { writes, whys } = drive(agent, [CLAUDE_THEME, CLAUDE_SECURITY, CLAUDE_TRUST, CLAUDE_READY]);
    expect(writes).toEqual(["\r", "\r", "\x1b[B", "\r", prompt, "\r"]);
    expect(whys.slice(0, 4)).toEqual(["answer the theme dialog", "answer the safety notes dialog",
      "answer the workspace trust dialog", "answer the workspace trust dialog"]);
  }
  // A machine past its first run shows the trust list alone.
  expect(drive("claude", [CLAUDE_TRUST, CLAUDE_READY]).writes).toEqual(["\x1b[B", "\r", prompt, "\r"]);
  // The selection already on yes is not moved: only the list that starts on No matches.
  const onYes = CLAUDE_TRUST.replace(" ❯ No, exit\n Yes, I trust this folder", "   No, exit\n ❯ Yes, I trust this folder");
  expect(drive("claude", [onYes]).writes.slice(0, 2)).not.toEqual(["\x1b[B", "\r"]);
});

const AGY_TRUST = ` ⣟
 ⡿
Accessing workspace:
/work/project
Do you trust the contents of this project?
Antigravity CLI requires permission to read, edit, and execute files here.
> Yes, I trust this folder
  No, exit
  ↑/↓ Navigate · enter Confirm`;
const AGY_NOTICE = `plan · Gemini 4 Neon · high
 ▄▀▀▄        Antigravity CLI 1.5.25
 ┃ Auto is now the default agent mode
 ┃ Press Shift+Tab to switch agent modes, or change Agent Mode in /config.
 ┃ esc to dismiss
> Plan mode: research & plan only (shift+tab to cycle)
? for shortcuts plan · Gemini 4 Neon · high`;

test("Antigravity: the trust question is confirmed and the mode notice dismissed", () => {
  const { writes, whys } = drive("agy", [AGY_TRUST, AGY_NOTICE]);
  expect(writes).toEqual(["\r", "\x1b", prompt, "\r"]);
  expect(whys.slice(0, 2)).toEqual(["answer the workspace trust dialog", "answer the agent mode notice dialog"]);
});

test("a dialog under a spinner that never stops is still answered", () => {
  const probe = new TuiProbe(NONCE, timings, TUI_DIALOGS.agy!, 0);
  probe.feed(INTERFACE + AGY_TRUST.replace(/\n/g, "\r\n"), 0);
  const writes: string[] = [];
  for (let now = 10; now <= 400; now += 10) {
    probe.feed("\r ⣟", now);
    for (const action of probe.tick(now)) if (action.kind === "write") writes.push(action.data);
  }
  expect(writes[0]).toBe("\r");
});

const COPILOT_TRUST = `│ Confirm folder trust                                   │
│ /work/project                                          │
│ Copilot may read files in this folder. Reading untrusted files may lead Copilot to behave in unexpected ways. With your
│ permission, Copilot may execute code or bash commands in this folder. Executing untrusted code is unsafe. It will
│ remember your permissions for the rest of this session. │
│ Do you trust the files in this folder?        │
│ ❯ 1. Yes                                                                                                             │
│   2. Yes, and remember this folder for future sessions │
│   3. No (Esc)                                │
│ ↑/↓ to navigate · enter to select · esc to cancel │`;

test("Copilot: the folder trust question takes the first entry, yes for this session only", () => {
  const { writes, whys } = drive("copilot", [COPILOT_TRUST, "❯\n ← open sidebar · plan · / commands · ? help"]);
  expect(writes).toEqual(["\r", prompt, "\r"]);
  expect(whys[0]).toBe("answer the workspace trust dialog");
});

// Codex 0.172.0 on macOS, live probes of 2026-12-11. The first frame takes
// keys before the session exists; the update notice can follow it.
const CODEX_FIRST = `  >_ OpenAI Codex (v0.172.0)
     loading

› Ask Codex to do anything
  ? for shortcuts`;
const CODEX_UPDATE = `  Update available · 0.172.0 → 0.177.1
  Release notes: https://github.com/openai/codex/releases/latest

› 1. Update now (runs \`brew upgrade --cask codex\`)
  2. Skip
  3. Skip until next version

  enter continue · esc skip`;
const CODEX_FIRST_AGAIN = CODEX_FIRST.replace("loading", "/work/project");
const CODEX_READY = `  >_ OpenAI Codex (v0.172.0)
     /work/project

  permissions: YOLO mode

  To get started, describe a task or try one of these commands:

  /init - create an AGENTS.md file with instructions for Codex
  /status - show current session configuration

› Ask Codex to do anything
  GPT-6.1-Sol default · /work/project
  ← for agents · ? for shortcuts`;

test("Codex: the update notice is skipped with Escape, and nothing is typed before the session's screen", () => {
  // Before the fix the prompt went into the first frame, and from there into
  // the notice, where its letters chose "Skip until next version".
  const { writes, whys } = drive("codex", [CODEX_FIRST, CODEX_UPDATE, CODEX_FIRST_AGAIN, CODEX_READY]);
  expect(writes).toEqual(["\x1b", prompt, "\r"]);
  expect(whys[0]).toBe("answer the update notice dialog");
  // Enter would run the update: the answer is Escape alone.
  expect(TUI_DIALOGS.codex!.map((dialog) => dialog.keys)).toEqual([["\x1b"]]);
  // No notice: the first frame alone gets no prompt, the session's screen does.
  expect(drive("codex", [CODEX_FIRST, CODEX_FIRST_AGAIN, CODEX_FIRST_AGAIN]).writes).toEqual([]);
  expect(drive("codex", [CODEX_FIRST, CODEX_READY]).writes).toEqual([prompt, "\r"]);
  // The title box of the releases before 0.172.0 counts as ready too.
  expect(drive("codex", ["│ >_ OpenAI Codex (v0.166.0)       │\n│ model:     gpt-6 /model to change │\n│ directory: /work/project │\n›"]).writes)
    .toEqual([prompt, "\r"]);
  expect(tuiProbeScreens("codex", true).ready).toBe(TUI_READY.codex);
  expect(tuiProbeScreens("codex", false).ready).toBe(TUI_READY.codex);
});

test("a harness that never draws its known ready screen is still typed into at the forced time", () => {
  const probe = new TuiProbe(NONCE, timings, [], 0, [], TUI_READY.codex);
  probe.feed(INTERFACE + CODEX_FIRST.replace(/\n/g, "\r\n"), 0);
  const typedAt: number[] = [];
  for (let now = 0; now <= 1_200; now += 10) {
    for (const action of probe.tick(now)) if (action.kind === "write" && action.data === prompt) typedAt.push(now);
  }
  expect(typedAt).toEqual([timings.forceTypeMs]);
});

const AIDER_GIT ="No git repo found, create one to track aider's changes (recommended)? (Y)es/(N)o [Yes]:";

test("Aider: the offer to create a git repository is declined", () => {
  const { writes, whys } = drive("aider", [AIDER_GIT, "Aider v0.86.2\nModel: openai/glm-5.3 with whole edit format\nGit repo: none\n>"]);
  expect(writes).toEqual(["n", "\r", prompt, "\r"]);
  expect(whys[0]).toBe("answer the git repository question dialog");
});

const GEMINI_TRUST = ` │ Do you trust the files in this folder?                                                                             │
 │                                                                                                                    │
 │ Trusting a folder allows Gemini CLI to load its local configurations, including custom commands, hooks, MCP        │
 │ servers, agent skills, and settings. These configurations could execute code on your behalf or change the behavior │
 │ of the CLI.                                                                                                        │
 │                                                                                                                    │
 │ ● 1. Trust folder (project)                                                                                        │
 │   2. Trust parent folder (work)                                                                                    │
 │   3. Don't trust                                                                                                   │`;

test("Gemini: the folder trust question takes its first entry, this folder only", () => {
  const { writes, whys } = drive("gemini", [GEMINI_TRUST, " >   Type your message or @path/to/file"]);
  expect(writes).toEqual(["\r", prompt, "\r"]);
  expect(whys[0]).toBe("answer the workspace trust dialog");
  // With the selection elsewhere the probe does not confirm it.
  const moved = GEMINI_TRUST.replace("● 1. Trust folder", "  1. Trust folder").replace("  3. Don't trust", "● 3. Don't trust");
  expect(drive("gemini", [moved]).whys).not.toContain("answer the workspace trust dialog");
});

const CLINE_NOTICE = `Introducing Cline Desktop
  A native app for working with open weights models. Use
  it with ClinePass and our free models, or BYOK.
  Available for macOS and Windows.
https://cline.bot/desktop
Get Cline Desktop
Press Enter to open, any other key to close`;

test("Cline: the announcement is closed with a key that is not Enter", () => {
  const { writes, whys } = drive("cline", [CLINE_NOTICE, "What can I do for you?\n❯\nPlan something..."]);
  expect(writes).toEqual(["\x1b", prompt, "\r"]);
  expect(whys[0]).toBe("answer the announcement dialog");
});

const GOOSE_SETUP = `◆  How would you like to set up your provider?
│  ● OpenRouter Login (Recommended) (Sign in with OpenRouter to automatically configure models)
│  ○ Tetrate Agent Router Service Login
│  ○ Manual Configuration
└`;
const DROID_LOGIN = `│ Welcome to Factory CLI                                                                                               │
If the link does not open automatically, please visit https://auth.factory.ai/device and enter code ABCD-EFGH to
complete authentication.
Waiting for authentication to complete...`;

const GEMINI_AUTH = `│ ? Get started                                                                                                        │
│   How would you like to authenticate for this project?                                                               │
│   ● 1. Sign in with Google                                                                                           │
│     2. Use Gemini API Key                                                                                            │
│     3. Vertex AI                                                                                                     │
│   (Use Enter to select)                                                                                              │`;

test("Gemini's authentication question stops the probe before it types anything", () => {
  const gemini = drive("gemini", [GEMINI_AUTH]);
  expect(gemini.writes).toEqual([]);
  expect(gemini.verdict).toEqual({ kind: "fail", reason: "the harness asks for a login" });
});

test("Goose's provider setup and Droid's login stop the probe before it types anything", () => {
  const goose = drive("goose", [GOOSE_SETUP]);
  expect(goose.writes).toEqual([]);
  expect(goose.verdict).toEqual({ kind: "fail", reason: "the harness asks to set up a provider" });
  const droid = drive("droid", [DROID_LOGIN]);
  expect(droid.writes).toEqual([]);
  expect(droid.verdict).toEqual({ kind: "fail", reason: "the harness asks for a login" });
});

test("every dialog answer is keystrokes only, and no blocker shares a harness with a dialog for the same screen", () => {
  for (const list of Object.values(TUI_DIALOGS)) {
    for (const dialog of list!) {
      expect(dialog.keys.length).toBeGreaterThan(0);
      for (const key of dialog.keys) expect(["\r", "\x1b[B", "\x1b", "n"]).toContain(key);
    }
  }
  for (const [agent, blockers] of Object.entries(TUI_BLOCKERS)) {
    for (const blocker of blockers!) {
      for (const dialog of TUI_DIALOGS[agent as AgentId] ?? []) expect(dialog.pattern.source).not.toBe(blocker.pattern.source);
    }
  }
});

test("terminal queries get the answers of a plain terminal, as OpenCode's startup sends them", () => {
  // The opening bytes of OpenCode 1.19.5's interface.
  const opening = "\x1b[?2031h\x1b]10;?\x07\x1b]11;?\x07\x1b[>0q\x1b[?25l\x1b[s\x1b[6n\x1bP+q4d73\x1b\\\x1b[?1016$p\x1b[?2026$p\x1b[?u" +
    "\x1b[14t\x1b]4;0;?\x07\x1b[c";
  expect(terminalReplies(opening)).toEqual([
    "\x1b]10;rgb:ffff/ffff/ffff\x1b\\", "\x1b]11;rgb:0000/0000/0000\x1b\\", "\x1bP>|codemux check\x1b\\", "\x1b[1;1R",
    "\x1b[?1016;0$y", "\x1b[?2026;0$y", "\x1b[?0u", "\x1b[4;800;1200t", "\x1b]4;0;rgb:0000/0000/0000\x1b\\", "\x1b[?62;22c",
  ]);
  expect(terminalReplies("plain text \x1b[1;32mcolor\x1b[0m \x1b[?25h")).toEqual([]);
  expect(terminalReplies("\x1b[18t")).toEqual(["\x1b[8;40;120t"]);
  // A query cut by a chunk boundary is answered once the rest arrives.
  const probe = new TuiProbe(NONCE, timings, [], 0);
  expect(probe.feed("text\x1b[6", 0)).toEqual([]);
  expect(probe.feed("n more", 10)).toEqual(["\x1b[1;1R"]);
  expect(probe.feed("\x1b[6n\x1b[?2004$p", 20)).toEqual(["\x1b[1;1R", "\x1b[?2004;0$y"]);
});

test("the screen grid keeps what stands on each row after moves, erases, and scrolling", async () => {
  const { screenRows } = await import("../src/tui-screen-grid.js");
  // Text, a carriage return overwrite, and an erase to end of line.
  expect(screenRows("hello world\rHELLO\x1b[K\r\nnext")).toEqual(expect.arrayContaining(["HELLO", "next"]));
  // Cursor placement, relative moves, and a column jump.
  const moved = screenRows("\x1b[3;5Habc\x1b[2D\x1b[1AX\x1b[2B\x1b[1GY\x1b[4;10HZ\x1b[2;2H\x1b[1Eq\x1b[1Fr\x1b[6d!");
  expect(moved[1]).toBe("r    X");
  expect(moved[2]).toBe("q   abc");
  expect(moved[3]).toBe("Y        Z");
  expect(moved[5]).toBe(" !");
  // Erase forms: to end of screen, whole line, start of line, whole screen.
  expect(screenRows("one\r\ntwo\r\nthree\x1b[2;2H\x1b[J").slice(0, 3)).toEqual(["one", "t", ""]);
  expect(screenRows("abcdef\x1b[1;3H\x1b[1K")[0]).toBe("   def");
  expect(screenRows("abcdef\x1b[2K")[0]).toBe("");
  expect(screenRows("abc\x1b[2Jx").filter((row) => row !== "")).toEqual(["   x"]);
  // Leaving the main screen for the alternate one starts empty; colors, titles and unknown commands print nothing.
  expect(screenRows("old\x1b[?1049h\x1b[1;32mnew\x1b[0m\x1b]0;title\x07\x1b[5n\x1b=").filter((row) => row !== "")).toEqual(["new"]);
  // Rows that scroll off the top are kept, and a long line wraps.
  const scrolled = screenRows(Array.from({ length: 5 }, (_, index) => `row${index}`).join("\r\n"), 4, 3);
  expect(scrolled).toEqual(["row0", "row1", "row2", "row3", "row4"]);
  expect(screenRows("abcdef", 4, 3).slice(0, 2)).toEqual(["abcd", "ef"]);
  expect(screenRows("a\tb\bc")[0]).toBe("a       c");
});

// Review of 2026-12-11: with --cwd the probe answered the trust question for
// the caller's directory, and Claude Code and Gemini keep that answer.
test("in a directory the caller named, a trust question stops the probe and nothing is typed", () => {
  for (const agent of ["claude", "zai", "copilot", "gemini", "agy"] as const) {
    const own = tuiProbeScreens(agent, true), named = tuiProbeScreens(agent, false);
    expect(own.dialogs.some((dialog) => dialog.name.startsWith("workspace trust")), agent).toBe(true);
    expect(named.dialogs.some((dialog) => dialog.name.startsWith("workspace trust")), agent).toBe(false);
    expect(named.blockers.length, agent).toBe(own.blockers.length + own.dialogs.length - named.dialogs.length);
  }
  const screens = tuiProbeScreens("claude", false);
  const probe = new TuiProbe(NONCE, timings, screens.dialogs, 0, screens.blockers);
  probe.feed(INTERFACE + CLAUDE_TRUST.replace(/\n/g, "\r\n"), 0);
  const actions: TuiProbeAction[] = [];
  for (let now = 0; now < 2_000 && !actions.some((action) => action.kind !== "write"); now += 10) actions.push(...probe.tick(now));
  expect(actions.filter((action) => action.kind === "write")).toEqual([]);
  const verdict = actions.find((action) => action.kind === "fail");
  expect(verdict?.kind === "fail" ? verdict.reason : "").toContain("the directory given with --cwd");
});
