import { screenRows, trimTerminalOutput } from "./tui-screen-grid.js";
import type { AgentId } from "./types.js";

/** Terminal output reduced to text: escape sequences removed, cursor
 * placement turned into line breaks or spaces so words drawn at separate
 * positions stay separate, and every other control byte dropped. */
export function stripAnsi(text: string): string {
  return text
    // OSC and other string sequences, ended by BEL or ST.
    .replace(/\x1b[\]PX^_][\s\S]*?(?:\x07|\x1b\\)/g, "")
    // CSI: cursor placement becomes a line break, a horizontal move a space.
    .replace(/\x1b\[[0-?]*[ -/]*([@-~])/g, (_match, final: string) =>
      "HfABEFd".includes(final) ? "\n" : "CG".includes(final) ? " " : "")
    // Two-byte escapes (charset selection, keypad modes, save and restore).
    .replace(/\x1b[ -/]*[0-~]/g, "")
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "");
}

/** The answers a terminal gives to the queries in `text`, in order. A TUI
 * may wait for them before it reads the keyboard, so the probe answers as
 * a plain 120 by 40 terminal with no optional feature: cursor position,
 * device attributes, the keyboard protocol and private mode states (all
 * "not supported"), its name, its size, and its colors. */
export function terminalReplies(text: string): string[] {
  const replies: string[] = [];
  const query = /\x1b\[6n|\x1b\[0?c|\x1b\[\?u|\x1b\[\?(\d+)\$p|\x1b\[>0?q|\x1b\[(1[48])t|\x1b\](1[01]|4;\d+);\?(?:\x07|\x1b\\)?/g;
  for (const match of text.matchAll(query)) {
    const found = match[0];
    if (found === "\x1b[6n") replies.push("\x1b[1;1R");
    else if (found.endsWith("c")) replies.push("\x1b[?62;22c");
    else if (found === "\x1b[?u") replies.push("\x1b[?0u");
    else if (match[1] !== undefined) replies.push(`\x1b[?${match[1]};0$y`);
    else if (found.endsWith("q")) replies.push("\x1bP>|codemux check\x1b\\");
    else if (match[2] === "14") replies.push("\x1b[4;800;1200t");
    else if (match[2] === "18") replies.push("\x1b[8;40;120t");
    else if (match[3] !== undefined) replies.push(`\x1b]${match[3]};rgb:${match[3] === "10" ? "ffff/ffff/ffff" : "0000/0000/0000"}\x1b\\`);
  }
  return replies;
}

/** The last `count` non-empty lines of stripped terminal text. */
export function lastScreen(text: string, count = 30): string {
  return text.split("\n").map((line) => line.trimEnd()).filter((line) => line.trim() !== "").slice(-count).join("\n");
}

/** The probe prompt and the answer it asks for. The answer is the
 * uppercase of a random lowercase word, so the terminal's echo of the
 * typed prompt can never contain it: only the model's reply can. */
export function tuiProbePrompt(nonce: string): { prompt: string; answer: string } {
  if (!/^[a-z]{6,16}$/.test(nonce)) throw new Error("the TUI probe nonce is 6 to 16 lowercase letters");
  return { prompt: `Reply with only this word converted to UPPERCASE letters: ok${nonce}`, answer: `OK${nonce.toUpperCase()}` };
}

/** One startup screen a harness shows before its prompt accepts input, and
 * the keys that answer it, sent one group at a time. Each is answered at
 * most once per probe, and only on text printed since the previous answer.
 * They are first-run notices and the trust question about the probe's
 * working directory, which is answered yes because the caller chose that
 * directory; none changes a sandbox or autonomy setting. */
export interface TuiDialog { name: string; pattern: RegExp; keys: readonly string[] }

const ENTER = "\r";
const DOWN = "\x1b[B";
const ESCAPE = "\x1b";
/** Claude Code's first-run screens, in the order it shows them, then its
 * trust question in both forms: the list whose selection starts on "No,
 * exit" (move down, then confirm) and the older numbered one whose first
 * entry is yes. */
const CLAUDE_DIALOGS: readonly TuiDialog[] = [
  { name: "theme", pattern: /Dark mode[\s\S]*Light mode[\s\S]*Syntax theme/, keys: [ENTER] },
  { name: "safety notes", pattern: /Securit[y] notes:[\s\S]*Press Enter to continue/, keys: [ENTER] },
  { name: "workspace trust", pattern: /❯\s*No, exit\s+Yes, I trust this folder/, keys: [DOWN, ENTER] },
  { name: "workspace trust (numbered)", pattern: /Do you trust the files in this folder\?[\s\S]*❯\s*1\. Yes/, keys: [ENTER] },
];
export const TUI_DIALOGS: Partial<Record<AgentId, readonly TuiDialog[]>> = {
  claude: CLAUDE_DIALOGS,
  zai: CLAUDE_DIALOGS,
  copilot: [
    { name: "workspace trust", pattern: /Do you trust the files in this folder\?[\s\S]*❯\s*1\. Yes\b/, keys: [ENTER] },
  ],
  codex: [
    // Shown when a newer release exists. Its selection starts on "Update
    // now", which Enter would run, and it reads letters and digits as
    // choices: the probe's prompt typed into it picked "Skip until next
    // version" and was lost (0.172.0, 2026-12-11). Escape is its own key
    // for "skip": nothing is updated and no choice is stored.
    { name: "update notice", pattern: /Update available[\s\S]*1\. Update now[\s\S]*3\. Skip until next version[\s\S]*esc skip/, keys: [ESCAPE] },
  ],
  aider: [
    // The probe's directory is not a repository; the probe does not make it one.
    { name: "git repository question", pattern: /No git repo found, create one[^\n]*\(Y\)es\/\(N\)o \[Yes\]:/, keys: ["n", ENTER] },
  ],
  gemini: [
    { name: "workspace trust", pattern: /Do you trust the files in this folder\?[\s\S]*●\s*1\. Trust folder/, keys: [ENTER] },
  ],
  cline: [
    // An announcement that Enter would open in a browser: any other key closes it.
    { name: "announcement", pattern: /Press Enter to open, any other key to close/, keys: [ESCAPE] },
  ],
  agy: [
    { name: "workspace trust", pattern: /Do you trust the contents of this project\?[\s\S]*>\s*Yes, I trust this folder/, keys: [ENTER] },
    { name: "agent mode notice", pattern: /Auto is now the default agent mode[\s\S]*esc to dismiss/, keys: [ESCAPE] },
  ],
};

/** A screen the probe must not type into: the harness asks for a login or
 * a provider setup, which only the operator can give. The probe fails at
 * once with the reason. */
export interface TuiBlocker { pattern: RegExp; reason: string }
export const TUI_BLOCKERS: Partial<Record<AgentId, readonly TuiBlocker[]>> = {
  goose: [{ pattern: /How would you like to set up your provider\?/, reason: "the harness asks to set up a provider" }],
  gemini: [{ pattern: /How would you like to authenticate for this project\?/, reason: "the harness asks for a login" }],
  droid: [{ pattern: /auth\.factory\.ai\/device|Waiting for authentication to complete/, reason: "the harness asks for a login" }],
};

/** A line that stands on the screen once a harness has finished starting.
 * Where one is known, the prompt is not typed into a quiet screen before
 * it shows; the forced typing time still applies, so a release that draws
 * none of these lines is probed later, not never.
 * Codex 0.172.0 draws its title, the directory and an input line first and
 * accepts keys there, but its session starts later: a prompt submitted
 * there waits ("Waiting for startup"), and keys typed there are read by
 * the update notice when one follows. The session's own lines are the
 * permissions row, the agents hint and the command list; "/model to
 * change" is the title box of the releases before it. */
export const TUI_READY: Partial<Record<AgentId, RegExp>> = {
  codex: /^\s*permissions: \S|← for agents|\/model to change|To get started, describe a task/m,
};

/** The dialogs and blockers of one probe. In a directory the caller named
 * (`--cwd`) the probe does not answer a folder-trust question: a harness
 * can store that answer for good, and the caller asked for a health check,
 * not to trust the folder (review of 2026-12-11). The question becomes a
 * blocker there. */
export function tuiProbeScreens(agent: AgentId, ownDirectory: boolean): { dialogs: readonly TuiDialog[]; blockers: readonly TuiBlocker[]; ready?: RegExp } {
  const dialogs = TUI_DIALOGS[agent] ?? [], blockers = TUI_BLOCKERS[agent] ?? [], ready = TUI_READY[agent];
  if (ownDirectory) return { dialogs, blockers, ready };
  const trust = dialogs.filter((dialog) => dialog.name.startsWith("workspace trust"));
  return {
    ready,
    dialogs: dialogs.filter((dialog) => !trust.includes(dialog)),
    blockers: [...blockers, ...trust.map((dialog) => ({ pattern: dialog.pattern,
      reason: "the harness asks whether to trust the directory given with --cwd, which the probe does not answer; trust it in the harness first, or run the probe without --cwd" }))],
  };
}

/** Keys that ask a TUI to end, sent one group at a time. Interrupt twice
 * and end of input covers every harness probed so far. */
export const TUI_EXIT_KEYS: readonly string[] = ["\x03", "\x03", "\x04"];

/** Whether terminal output shows an interface taking over the terminal:
 * a private mode set (alternate screen, bracketed paste, hidden cursor,
 * mouse or focus reporting), a keyboard protocol request, a cursor
 * placement, or a screen clear. The lines
 * codemux and scode print before the harness starts carry none of these,
 * so the prompt is not typed into a terminal nothing reads yet. */
export function interfaceStarted(raw: string): boolean {
  return /\x1b\[\?[0-9;]+[hl]|\x1b\[>[0-9;]*u|\x1b\[[0-9;]*[HfJ]/.test(raw);
}

/** Pause between the keys of one dialog answer, and the quiet time a
 * dialog needs before it is answered. */
const KEY_GAP_MS = 250;
const DIALOG_SETTLE_MS = 400;
const DIALOG_FORCE_MS = 3_000;

export interface TuiProbeTimings {
  /** Output must be quiet this long before the prompt is typed. */
  settleMs: number;
  /** Once the interface has started, the prompt is typed after this long
   * even if output never goes quiet. With no sign of an interface, it is
   * typed at two thirds of the budget as a last attempt. */
  forceTypeMs: number;
  /** Pause between typing the prompt and pressing Enter. */
  submitDelayMs: number;
  /** Enter is pressed again when the answer is this late, at most twice. */
  resubmitMs: number;
  /** The whole probe's budget. */
  timeoutMs: number;
}

export type TuiProbeAction =
  | { kind: "write"; data: string; why: string }
  | { kind: "pass"; line: string }
  | { kind: "fail"; reason: string };

type Phase = "starting" | "typed" | "waiting" | "done";

/** The probe's state machine. It owns no terminal and no clock: the caller
 * feeds it output and the time, and performs the actions it returns. */
export class TuiProbe {
  private raw = "";
  private phase: Phase = "starting";
  private readonly started: number;
  private lastOutput: number;
  private typedAt = 0;
  private interfaceAt: number | null = null;
  private submits = 0;
  private lastSubmit = 0;
  private retyped = false;
  private readonly answered = new Set<string>();
  /** Raw output since the last dialog answer, and keys still to send. */
  private sinceDialog = "";
  private pendingKeys: string[] = [];
  private queryCarry = "";
  private lastDialogScan = 0;
  private readonly dialogSeen = new Map<string, number>();
  private pendingWhy = "";
  private lastKey = 0;
  private readonly prompt: string;
  private readonly answer: string;

  constructor(
    nonce: string,
    private readonly timings: TuiProbeTimings,
    private readonly dialogs: readonly TuiDialog[],
    now: number,
    private readonly blockers: readonly TuiBlocker[] = [],
    private readonly ready?: RegExp
  ) {
    ({ prompt: this.prompt, answer: this.answer } = tuiProbePrompt(nonce));
    this.started = now;
    this.lastOutput = now;
  }

  get screen(): string { return stripAnsi(this.raw); }
  /** The rows of the terminal as they stand after all output so far. */
  get rows(): string[] { return screenRows(this.raw); }
  get finished(): boolean { return this.phase === "done"; }

  /** Takes terminal output; returns the replies to any terminal queries
   * in it, for the caller to write back at once. */
  feed(chunk: string, now: number): string[] {
    if (chunk.length === 0) return [];
    // Bounded: a TUI that redraws for minutes must not grow without limit.
    // The kept part starts at an escape or after a line feed, never inside a sequence.
    this.raw = trimTerminalOutput(this.raw + chunk, 400_000);
    this.sinceDialog = trimTerminalOutput(this.sinceDialog + chunk, 100_000);
    this.lastOutput = now;
    if (this.interfaceAt === null && interfaceStarted(this.raw)) this.interfaceAt = now;
    // A query cut by the chunk boundary is completed by the next chunk.
    const text = this.queryCarry + chunk;
    const cut = text.lastIndexOf("\x1b");
    const open = cut >= 0 && text.length - cut < 24 && !/^\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/.test(text.slice(cut));
    this.queryCarry = open ? text.slice(cut) : "";
    return terminalReplies(open ? text.slice(0, cut) : text);
  }

  /** The child ended. Before a pass that is a failure, whatever the code. */
  exited(code: number | null): TuiProbeAction[] {
    if (this.phase === "done") return [];
    const verdict = this.verdict();
    if (verdict) return [verdict];
    this.phase = "done";
    return [{ kind: "fail", reason: `the TUI exited (code ${code === null ? "none" : code}) before answering` }];
  }

  tick(now: number): TuiProbeAction[] {
    if (this.phase === "done") return [];
    const verdict = this.verdict();
    if (verdict) return [verdict];
    if (now - this.started >= this.timings.timeoutMs) {
      this.phase = "done";
      const where = this.phaseDescription();
      return [{ kind: "fail", reason: `no answer within ${Math.round(this.timings.timeoutMs / 1000)} s (${where})` }];
    }
    if (this.blockers.length > 0) {
      const screen = this.screen;
      const blocker = this.blockers.find((candidate) => candidate.pattern.test(screen));
      if (blocker) {
        this.phase = "done";
        return [{ kind: "fail", reason: blocker.reason }];
      }
    }
    if (this.pendingKeys.length > 0) {
      if (now - this.lastKey < Math.min(KEY_GAP_MS, this.timings.settleMs / 2)) return [];
      this.lastKey = now;
      this.lastOutput = now;
      return [{ kind: "write", data: this.pendingKeys.shift()!, why: this.pendingWhy }];
    }
    // A dialog is answered once it has stopped drawing, so the keys reach
    // the finished screen and not one still being painted.
    // A dialog under a running spinner never goes quiet: it is answered
    // anyway once it has been on screen for a while.
    const quietDialog = now - this.lastOutput >= Math.min(DIALOG_SETTLE_MS, this.timings.settleMs / 2);
    if (quietDialog || now - this.lastDialogScan >= Math.min(DIALOG_SETTLE_MS, this.timings.settleMs / 2)) {
      this.lastDialogScan = now;
      const recent = stripAnsi(this.sinceDialog);
      for (const dialog of this.dialogs) {
        if (this.answered.has(dialog.name) || !dialog.pattern.test(recent)) continue;
        const seen = this.dialogSeen.get(dialog.name) ?? now;
        this.dialogSeen.set(dialog.name, seen);
        if (!quietDialog && now - seen < Math.min(DIALOG_FORCE_MS, this.timings.settleMs * 2)) continue;
        this.answered.add(dialog.name);
        this.sinceDialog = "";
        this.pendingKeys = dialog.keys.slice(1);
        this.pendingWhy = `answer the ${dialog.name} dialog`;
        // The interface redraws after the dialog: wait for it to settle again.
        this.lastOutput = now;
        this.lastKey = now;
        return [{ kind: "write", data: dialog.keys[0]!, why: this.pendingWhy }];
      }
    }
    if (this.phase === "starting") {
      const quiet = this.interfaceAt !== null && now - this.lastOutput >= this.timings.settleMs;
      const forced = this.interfaceAt !== null ? now - this.interfaceAt >= this.timings.forceTypeMs
        : this.raw.length > 0 && now - this.started >= Math.floor(this.timings.timeoutMs * 2 / 3);
      if (!quiet && !forced) return [];
      // A quiet screen that is not the harness's ready screen yet is left alone.
      if (!forced && this.ready !== undefined && !this.ready.test(this.rows.join("\n"))) return [];
      this.phase = "typed";
      this.typedAt = now;
      return [{ kind: "write", data: this.prompt, why: "type the probe prompt" }];
    }
    if (this.phase === "typed") {
      if (now - this.typedAt < this.timings.submitDelayMs) return [];
      this.phase = "waiting";
      this.submits = 1;
      this.lastSubmit = now;
      return [{ kind: "write", data: "\r", why: "submit the prompt" }];
    }
    // Waiting. A first Enter can be lost while the interface is still
    // drawing; a later one on an empty or already submitted line is harmless.
    if (this.submits < 3 && now - this.lastSubmit >= this.timings.resubmitMs && now - this.lastOutput >= this.timings.settleMs) {
      // An interface that discards its input while it starts (Kimi 2.10.0's
      // fullscreen mode) never shows the typed prompt: neither the probe
      // word nor its answer is on the screen. The prompt is typed once more.
      if (!this.retyped && !this.rows.join("\n").toLowerCase().includes(this.answer.toLowerCase())) {
        this.retyped = true;
        this.phase = "typed";
        this.typedAt = now;
        return [{ kind: "write", data: this.prompt, why: "type the probe prompt again" }];
      }
      this.submits += 1;
      this.lastSubmit = now;
      return [{ kind: "write", data: "\r", why: "submit the prompt again" }];
    }
    return [];
  }

  private verdict(): TuiProbeAction | null {
    if (this.phase === "starting") return null;
    // The text as printed, then the text as it stands on the screen: a
    // reply redrawn cell by cell is whole only on the screen's own rows.
    const line = this.screen.split("\n").find((candidate) => candidate.includes(this.answer))
      ?? this.rows.find((candidate) => candidate.includes(this.answer));
    if (line === undefined) return null;
    this.phase = "done";
    return { kind: "pass", line: line.trim() };
  }

  private phaseDescription(): string {
    return this.raw.length === 0 ? "the TUI printed nothing"
      : this.typedAt === 0 ? "the prompt was never typed"
        : this.interfaceAt === null ? "no interface took over the terminal; the prompt was typed as a last attempt"
          : "the prompt was typed and submitted";
  }
}
