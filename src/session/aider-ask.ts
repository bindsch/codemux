/**
 * The permission channel of an aider session.
 *
 * Aider 0.86.2 has no request protocol. Every confirmation goes through
 * `InputOutput.confirm_ask` (aider/io.py): it prints the subject on its
 * own line or lines after an empty line, then calls `input(question)`
 * where the question is `<text> (Y)es/(N)o[/(A)ll][/(S)kip all][/(D)on't
 * ask again] [Yes]: `. With a pipe on stdin, Python writes that question
 * to stdout without a newline, flushes, and reads one line.
 *
 * A turn at `--auto low` used to feed `n` to every read. It now reads the
 * process's stdout itself (`AiderAsk.bytes`), and when the unterminated
 * end of the output is one of aider's questions it answers that one
 * question with one line:
 *
 * - `Create new file?`, `Allow edits to file that has not been added to
 *   the chat?`, `Run shell command?` / `Run shell commands?` and `Add URL
 *   to the chat?` go to the caller as `permission_request`
 *   (caller-permissions.ts): a write, an execution, a network call. The
 *   caller's allow writes `y`, everything else `n`.
 * - `Add file to the chat?` is a read. Inside the working directory it is
 *   answered `y` without a request (asking-rule.ts); outside it the caller
 *   is asked.
 * - Aider's other questions, by their exact text (lint and test fixes,
 *   adding command output, pip installs, opening a documentation URL, and
 *   the start-up questions), are answered `n`, as before.
 * - A yes/no question in aider's format whose text is none of these is
 *   not answered: an answer nobody asked for would stay in the pipe and
 *   answer a later question. The session emits one `warning`, and the
 *   turn waits until the caller interrupts it or `--turn-timeout` ends it.
 *
 * What keeps other output from being taken for a question:
 *
 * - Only the unterminated end of stdout is looked at, and it must be the
 *   whole of a line: one of the question texts listed here, followed by
 *   aider's option list and default, with nothing before or after.
 * - It must stay the end of the output for `settleMs`. Aider prints a
 *   model's reply in one write that ends with a newline, so a reply that
 *   contains such a line is followed by more output at once; a real
 *   question is followed by nothing, because the process waits for input.
 * - A question that carries a subject (all five above do) must come after
 *   aider's own layout: an empty line, then the subject.
 * - Exactly one line is written per recognized question, never more, so
 *   no answer is left in the pipe for a later question.
 *
 * Aider cancels nothing by itself: a question waits until it is answered
 * or the turn's process is stopped.
 */
import type { AutonomyLevel, ToolSelection } from "../types.js";
import { insideWorkingDirectory } from "./asking-rule.js";
import { CallerPermissions, DEFAULT_PERMISSION_TIMEOUT_MS, type CallerPermissionHost } from "./caller-permissions.js";
import { excerptOf, type SessionFatal } from "./process-fatal.js";
import type { InputMessage } from "./protocol.js";

/** The longest stdout line a session accepts (process.ts MAX_HARNESS_LINE_BYTES). */
const MAX_LINE_BYTES = 16 * 1024 * 1024;
/** How long a question must stay the end of the output before it is answered. */
export const AIDER_ASK_SETTLE_MS = 250;

/** Whether a session's turns ask the caller: `--auto low` without the deny policy or `--tools none`. */
export function aiderSessionAsks(options: { autonomy: AutonomyLevel; permissionPolicy?: "default" | "deny" | undefined; tools?: ToolSelection | undefined }): boolean {
  return options.autonomy === "low" && options.permissionPolicy !== "deny" && options.tools !== "none";
}

type AskKind = "write" | "execute" | "network" | "read";
/** Aider's questions that the asking rule covers, with the `tool` of the request and the key the subject gets in `input`. */
const QUESTIONS: Readonly<Record<string, { kind: AskKind; tool: string; key: string }>> = {
  "Create new file?": { kind: "write", tool: "write", key: "path" },
  "Allow edits to file that has not been added to the chat?": { kind: "write", tool: "edit", key: "path" },
  "Run shell command?": { kind: "execute", tool: "shell", key: "command" },
  "Run shell commands?": { kind: "execute", tool: "shell", key: "command" },
  "Add URL to the chat?": { kind: "network", tool: "fetch", key: "url" },
  "Add file to the chat?": { kind: "read", tool: "read", key: "path" },
};

/** The questions answered no without a request: every other `confirm_ask` and `offer_url` text of aider 0.86.2. */
const DECLINED: readonly (string | RegExp)[] = [
  "Try to proceed anyway?", "Attempt to fix lint errors?", "Attempt to fix test errors?", "Add command output to the chat?", "Edit the files?",
  "Run pip install?", "Install playwright?", "Open URL for more info?", "Open documentation url for more info?", "Open documentation URL for more info?",
  "Open documentation about edit formats?", "Would you like to see what's new in this version?", "Login to OpenRouter or create a free account?",
  "No git repo found, create one to track aider's changes (recommended)?", "Allow collection of anonymous analytics to help improve aider?",
  /^Add \S.* to \.gitignore \(recommended\)\?$/,
];

/** The one other question aider reads an answer to: its crash report asks with a plain input() (aider/report.py). Answered no. */
const CRASH_REPORT = "Open a GitHub Issue pre-filled with the above error in your browser? (Y/n) ";

/** `confirm_ask`'s option list and default, as it builds them. */
const OPTIONS = /^(.+\?) \(Y\)es\/\(N\)o(?:\/\(A\)ll)?(?:\/\(S\)kip all)?(?:\/\(D\)on't ask again)? \[(?:Yes|No)\]: $/;

export type AiderPrompt =
  /** One of the questions above, with its subject. */
  | { kind: AskKind; tool: string; input: Record<string, unknown> }
  /** Another question of aider's: answered no. */
  | { kind: "other" }
  /** A yes/no question in aider's format that is not one of its known texts, or a known one without its subject: not answered. */
  | { kind: "unknown"; question: string };

/**
 * Reads the unterminated end of aider's stdout as a question. `before`
 * holds the complete lines printed since the last empty line, oldest
 * first, and `afterBlank` says an empty line preceded them. Null when the
 * text is no question in `confirm_ask`'s format.
 */
export function parseAiderPrompt(tail: string, before: readonly string[], afterBlank: boolean): AiderPrompt | null {
  if (tail === CRASH_REPORT) return { kind: "other" };
  const match = OPTIONS.exec(tail);
  if (match === null) return null;
  const question = QUESTIONS[match[1]!];
  if (question === undefined) {
    return DECLINED.some((text) => (typeof text === "string" ? text === match[1] : text.test(match[1]!))) ? { kind: "other" } : { kind: "unknown", question: match[1]! };
  }
  // The subject layout of confirm_ask: an empty line, then the subject's lines (padded to one width).
  const subject = before.map((line) => line.trimEnd()).join("\n");
  if (!afterBlank || subject === "") return { kind: "unknown", question: match[1]! };
  return { kind: question.kind, tool: question.tool, input: { [question.key]: subject, question: match[1]! } };
}

export interface AiderAskHost extends CallerPermissionHost {
  cwd: string;
  permissionTimeoutMs?: number | undefined;
  settleMs?: number | undefined;
  /** One complete stdout line, as the line reader of the other turns delivers it. */
  line(text: string): void;
  fatal(fatal: SessionFatal): void;
  /** A notice for the caller: a question that is not answered. */
  warn(message: string): void;
  /** Whether the caller can still be asked: false once the session is ending. */
  open(): boolean;
}

/** What the turn's process takes an answer through. */
export interface AiderAskChild { writeRaw(text: string): { ok: boolean } }

export class AiderAsk {
  private readonly permissions: CallerPermissions;
  private readonly settleMs: number;
  private child: AiderAskChild | null = null;
  private tail: Uint8Array = new Uint8Array(0);
  /** The complete lines since the last empty line, and whether an empty line came before them. */
  private block: string[] = [];
  private afterBlank = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** The end of the output was answered: nothing more is written until new output arrives. */
  private answered = false;
  private dead = false;

  constructor(private readonly host: AiderAskHost) {
    this.settleMs = host.settleMs ?? AIDER_ASK_SETTLE_MS;
    this.permissions = new CallerPermissions(host, { autonomy: "low", policy: "default", timeoutMs: host.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS });
  }

  /** The ids a `permission_decision` may name now. */
  ids(): Set<string> { return this.permissions.ids(); }
  decide(inputSeq: number, message: Extract<InputMessage, { type: "permission_decision" }>): void { this.permissions.decide(inputSeq, message); }
  /** Denies what is pending: an interrupt, the turn's end, or the session's. */
  supersede(): void { this.permissions.supersede(); }

  /** A new turn: nothing of the last turn's output or process is kept. */
  reset(): void {
    this.supersede();
    this.clearTimer();
    this.child = null;
    this.tail = new Uint8Array(0);
    this.block = [];
    this.afterBlank = false;
    this.answered = false;
    this.dead = false;
  }

  /** The turn's process is running: questions are answered through it from now on. */
  attach(child: AiderAskChild): void {
    this.child = child;
    this.schedule();
  }

  /** One chunk of the process's stdout. */
  bytes(chunk: Uint8Array): void {
    if (this.dead) return;
    this.clearTimer();
    this.answered = false;
    let data = chunk;
    if (this.tail.byteLength > 0) {
      data = new Uint8Array(this.tail.byteLength + chunk.byteLength);
      data.set(this.tail);
      data.set(chunk, this.tail.byteLength);
    }
    let start = 0;
    for (let newline = data.indexOf(10, start); newline !== -1 && !this.dead; newline = data.indexOf(10, start)) {
      this.deliver(data.subarray(start, newline));
      start = newline + 1;
    }
    if (this.dead) return;
    this.tail = data.slice(start);
    if (this.tail.byteLength > MAX_LINE_BYTES) { this.fail("line-overflow", this.tail); return; }
    this.schedule();
  }

  /** The process closed its stdout: what is left is its last line. */
  end(): void {
    this.clearTimer();
    if (this.dead || this.tail.byteLength === 0) return;
    const rest = this.tail;
    this.tail = new Uint8Array(0);
    this.deliver(rest);
  }

  private fail(kind: "line-overflow" | "invalid-utf8", bytes: Uint8Array): void {
    this.dead = true;
    this.clearTimer();
    this.host.fatal({ kind, excerpt: excerptOf(bytes), bytes: bytes.byteLength });
  }

  private decode(bytes: Uint8Array): string | null {
    try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return null; }
  }

  /** One complete line: the blank lines the shared reader drops are dropped here too, after they marked the block's start. */
  private deliver(bytes: Uint8Array): void {
    if (bytes.byteLength === 0 || (bytes.byteLength === 1 && bytes[0] === 0x0d)) { this.block = []; this.afterBlank = true; return; }
    if (bytes.byteLength > MAX_LINE_BYTES) { this.fail("line-overflow", bytes); return; }
    const line = this.decode(bytes);
    if (line === null) { this.fail("invalid-utf8", bytes); return; }
    // A long block is no subject: only its last lines are kept.
    if (this.block.length >= 64) { this.block.shift(); this.afterBlank = false; }
    this.block.push(line);
    this.host.line(line);
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Looks at the end of the output again once it has stayed unchanged for the settle time. */
  private schedule(): void {
    this.clearTimer();
    if (this.dead || this.answered || this.child === null || this.tail.byteLength === 0 || this.tail.byteLength > 1024) return;
    this.timer = setTimeout(() => { this.timer = null; this.settle(); }, this.settleMs);
    this.timer.unref?.();
  }

  private settle(): void {
    const child = this.child;
    if (child === null || this.dead || this.answered) return;
    const text = this.decode(this.tail);
    const prompt = text === null ? null : parseAiderPrompt(text, this.block, this.afterBlank);
    if (text === null || prompt === null) return;
    if (prompt.kind === "unknown") {
      // Looked at once: the same end of the output is not reported again.
      this.answered = true;
      this.host.warn(`aider asked a question codemux does not answer (${JSON.stringify(prompt.question)}); the turn waits until it is interrupted or --turn-timeout ends it`);
      return;
    }
    // The question is taken out of the output as a line of its own: the process prints no newline after the answer it reads.
    this.answered = true;
    this.tail = new Uint8Array(0);
    this.block = [];
    this.afterBlank = false;
    this.host.line(text);
    const answer = (choice: "allow" | "deny"): void => { if (this.child === child) child.writeRaw(choice === "allow" ? "y\n" : "n\n"); };
    if (prompt.kind === "other" || !this.host.open()) { answer("deny"); return; }
    if (prompt.kind === "read" && insideWorkingDirectory(prompt.input["path"], this.host.cwd)) { answer("allow"); return; }
    void this.permissions.ask(prompt.tool, prompt.input, text).then(answer);
  }
}
