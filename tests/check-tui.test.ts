import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertTuiCheckRequest, runTuiCheck, runTuiProbe, spawnOnTerminal, tuiCheck, tuiCheckArguments, tuiProbeTimings,
  type TuiSpawn,
} from "../src/check-tui.js";
import { interfaceStarted, lastScreen, stripAnsi, TuiProbe, tuiProbePrompt, type TuiProbeAction } from "../src/tui-probe-screen.js";

// Fake terminals and a shell stand-in only: no harness and no model is started.
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/check-tui-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); });

const timings = { settleMs: 100, forceTypeMs: 1_000, submitDelayMs: 50, resubmitMs: 400, timeoutMs: 5_000 };
const NONCE = "abcdefgh";
const { prompt, answer } = tuiProbePrompt(NONCE);
const writes = (actions: TuiProbeAction[]) => actions.flatMap((action) => action.kind === "write" ? [action.data] : []);

test("terminal output strips to text, with cursor placement as separators", () => {
  expect(stripAnsi("\x1b[1;32mgreen\x1b[0m plain")).toBe("green plain");
  expect(stripAnsi("\x1b]0;window title\x07body")).toBe("body");
  expect(stripAnsi("\x1b]8;;https://example.invalid\x1b\\link\x1b]8;;\x1b\\")).toBe("link");
  expect(stripAnsi("one\x1b[2;1Htwo\x1b[5Cthree")).toBe("one\ntwo three");
  expect(stripAnsi("a\r\nb\rc\x00\x07\x1b(B")).toBe("a\nb\nc");
  expect(stripAnsi("\x1b[?25l\x1b[2J\x1b[Hhome")).toBe("\nhome");
  expect(lastScreen("a\n\n  \nb   \nc", 2)).toBe("b\nc");
});

test("the prompt asks for a word its own echo cannot contain", () => {
  expect(prompt).toBe("Reply with only this word converted to UPPERCASE letters: okabcdefgh");
  expect(answer).toBe("OKABCDEFGH");
  expect(prompt.includes(answer)).toBe(false);
  for (const bad of ["", "abc", "ABCDEFGH", "abc1defg", "a".repeat(17)]) expect(() => tuiProbePrompt(bad)).toThrow("nonce");
});

test("the probe types after the interface settles, submits, and passes on the answer", () => {
  const probe = new TuiProbe(NONCE, timings, [], 0);
  // Nothing printed yet: nothing is typed, however quiet.
  expect(probe.tick(500)).toEqual([]);
  probe.feed("\x1b[2JWelcome\r\n> ", 600);
  expect(probe.tick(650)).toEqual([]);
  expect(writes(probe.tick(700))).toEqual([prompt]);
  probe.feed(prompt, 710);
  // The echo holds the lowercase word only: no verdict from it.
  expect(probe.tick(720)).toEqual([]);
  expect(writes(probe.tick(750))).toEqual(["\r"]);
  expect(probe.tick(800)).toEqual([]);
  probe.feed(`\r\n\x1b[1m${answer}\x1b[0m\r\n> `, 900);
  expect(probe.tick(910)).toEqual([{ kind: "pass", line: answer }]);
  expect(probe.finished).toBe(true);
  expect(probe.tick(920)).toEqual([]);
});

test("an interface that never goes quiet gets the prompt at the forced time", () => {
  const probe = new TuiProbe(NONCE, timings, [], 0);
  probe.feed("\x1b[?25l", 0);
  for (let now = 0; now < 1_000; now += 50) { probe.feed(".", now); expect(probe.tick(now)).toEqual([]); }
  probe.feed(".", 1_000);
  expect(writes(probe.tick(1_000))).toEqual([prompt]);
});

test("launcher lines before the interface starts do not trigger the prompt", () => {
  expect(interfaceStarted("Warning: quota gate skipped\r\n\x1b[1;33mscode: strict mode\x1b[0m\r\n")).toBe(false);
  for (const sign of ["\x1b[?1049h", "\x1b[?2004h", "\x1b[?25l\x1b[?1004h", "\x1b[>1u", "\x1b[2J\x1b[H", "\x1b[3;1H"]) expect(interfaceStarted(sign)).toBe(true);
  const probe = new TuiProbe(NONCE, timings, [], 0);
  probe.feed("Warning: quota gate skipped\r\n", 10);
  // Quiet for far longer than the settle time, and past the forced time: still nothing typed.
  expect(probe.tick(2_000)).toEqual([]);
  probe.feed("\x1b[?2004h> ", 2_100);
  expect(probe.tick(2_150)).toEqual([]);
  expect(writes(probe.tick(2_200))).toEqual([prompt]);
  // With no sign of an interface at all, the prompt is typed once, at two thirds of the budget.
  const plain = new TuiProbe(NONCE, timings, [], 0);
  plain.feed("line-oriented prompt> ", 10);
  expect(plain.tick(3_000)).toEqual([]);
  expect(writes(plain.tick(3_334))).toEqual([prompt]);
  plain.tick(3_400);
  expect(plain.tick(5_000)).toEqual([{ kind: "fail", reason: "no answer within 5 s (no interface took over the terminal; the prompt was typed as a last attempt)" }]);
});

test("a startup dialog is answered once it stops drawing, key by key, before the prompt", () => {
  const dialog = { name: "question", pattern: /Proceed\?/, keys: ["\x1b[B", "\r"] };
  const probe = new TuiProbe(NONCE, timings, [dialog], 0);
  probe.feed("\x1b[?25lProceed?\r\n> No\r\n  Yes", 10);
  // Still drawing: no key yet.
  expect(probe.tick(30)).toEqual([]);
  expect(probe.tick(60)).toEqual([{ kind: "write", data: "\x1b[B", why: "answer the question dialog" }]);
  expect(probe.tick(80)).toEqual([]);
  expect(probe.tick(110)).toEqual([{ kind: "write", data: "\r", why: "answer the question dialog" }]);
  // The answer restarts the settle wait, and old text does not trigger the dialog again.
  expect(probe.tick(150)).toEqual([]);
  probe.feed("> ", 160);
  expect(probe.tick(200)).toEqual([]);
  expect(writes(probe.tick(260))).toEqual([prompt]);
});

test("a lost Enter is sent again, at most twice more", () => {
  const probe = new TuiProbe(NONCE, timings, [], 0);
  probe.feed("\x1b[?2004h> ", 0);
  expect(writes(probe.tick(100))).toEqual([prompt]);
  // The interface echoes the prompt: only Enter was lost, so only Enter is
  // repeated (a prompt that never appeared is typed again, check-tui-retype.test.ts).
  probe.feed(prompt, 0);
  expect(writes(probe.tick(150))).toEqual(["\r"]);
  expect(probe.tick(300)).toEqual([]);
  expect(writes(probe.tick(550))).toEqual(["\r"]);
  expect(writes(probe.tick(950))).toEqual(["\r"]);
  expect(probe.tick(1_500)).toEqual([]);
});

test("an answer drawn in pieces at separate cursor positions still passes", () => {
  const probe = new TuiProbe(NONCE, timings, [], 0);
  probe.feed("\x1b[?2004h> ", 0);
  probe.tick(100); probe.tick(150);
  // As Cline drew it live: the first piece, a spinner glyph elsewhere, then the rest on the same row.
  probe.feed(`\x1b[5;3H${answer.slice(0, 2)}\x1b[9;1H*\x1b[5;5H${answer.slice(2)}`, 200);
  expect(probe.tick(210)).toEqual([{ kind: "pass", line: answer }]);
  // Pieces on different rows are not one word.
  const apart = new TuiProbe(NONCE, timings, [], 0);
  apart.feed("\x1b[?2004h> ", 0);
  apart.tick(100); apart.tick(150);
  apart.feed(`\x1b[5;3H${answer.slice(0, 4)}\x1b[7;3H${answer.slice(4)}`, 200);
  expect(apart.tick(210)).toEqual([]);
});

test("a timeout and an early exit fail with what happened", () => {
  const silent = new TuiProbe(NONCE, timings, [], 0);
  expect(silent.tick(5_000)).toEqual([{ kind: "fail", reason: "no answer within 5 s (the TUI printed nothing)" }]);
  const typed = new TuiProbe(NONCE, timings, [], 0);
  typed.feed("\x1b[?2004h> ", 0); typed.tick(100); typed.tick(150);
  expect(typed.tick(5_000)).toEqual([{ kind: "fail", reason: "no answer within 5 s (the prompt was typed and submitted)" }]);
  const gone = new TuiProbe(NONCE, timings, [], 0);
  gone.feed("Error: refused\r\n", 0);
  expect(gone.exited(64)).toEqual([{ kind: "fail", reason: "the TUI exited (code 64) before answering" }]);
  expect(gone.exited(64)).toEqual([]);
  // An answer that arrived with the exit still counts.
  const late = new TuiProbe(NONCE, timings, [], 0);
  late.feed("\x1b[?2004h> ", 0); late.tick(100); late.tick(150); late.feed(`\r\n${answer}`, 160);
  expect(late.exited(0)).toEqual([{ kind: "pass", line: answer }]);
});

test("the TUI launch carries the check's options, and other probes are refused", () => {
  expect(tuiCheckArguments({ agent: "claude", auto: "read-only" }, true)).toEqual(["tui", "-a", "claude", "--auto", "read-only"]);
  expect(tuiCheckArguments({
    agent: "codex", model: "clerk", auto: "low", effort: "high", sandboxTrust: "standard", sandboxNoNet: true,
    sandboxProviderNet: true, sandboxNoLoginStore: true, sandboxLoginStore: true, sandboxStrict: true, sandboxScrubEnv: true,
    sandboxBlock: ["/a", "/b"], passEnv: "X,Y", cwd: "/work", quotaCeiling: "5", quotaGate: false,
  }, true)).toEqual(["tui", "-a", "codex", "-m", "clerk", "--auto", "low", "--effort", "high", "--sandbox-trust", "standard",
    "--sandbox-no-net", "--sandbox-provider-net", "--sandbox-no-login-store", "--sandbox-login-store", "--sandbox-strict",
    "--sandbox-scrub-env", "--sandbox-block", "/a", "--sandbox-block", "/b", "--pass-env", "X,Y", "--cwd", "/work",
    "--quota-ceiling", "5", "--no-quota-gate"]);
  // A configured login-store default is not a typed flag; no sandbox is passed on.
  expect(tuiCheckArguments({ agent: "claude", sandbox: false, sandboxLoginStore: true }, false)).toEqual(["tui", "-a", "claude", "--no-sandbox"]);
  for (const [extra, name] of [[{ hermetic: true }, "--hermetic"], [{ session: true }, "--session"], [{ tools: "none" }, "--tools"],
    [{ experimentMcp: "x.json" }, "--experiment-mcp"], [{ agyIsolationProbe: "login" }, "--agy-isolation-probe"],
    [{ printSandbox: true }, "--print-sandbox"], [{ label: ["a=b"] }, "--label"]] as const) {
    expect(() => assertTuiCheckRequest({ agent: "claude", ...extra })).toThrow(`check --tui cannot be combined with ${name}`);
  }
  expect(() => assertTuiCheckRequest({ agent: "claude", label: [] })).not.toThrow();
});

/** A terminal process that answers the typed prompt as `reply` decides. */
function fakeSpawn(reply: (typed: string) => string | null, log: string[], dieOn?: NodeJS.Signals | "close"): TuiSpawn {
  return (command, _env, onData) => {
    let typed = "";
    let end!: (code: number | null) => void;
    const exited = new Promise<number | null>((resolve) => { end = resolve; });
    log.push(`spawn ${command.slice(-2).join(" ")}`);
    queueMicrotask(() => onData("\x1b[?2004hready> "));
    return {
      write: (data) => {
        log.push(`write ${JSON.stringify(data)}`);
        if (data === "\x04" && dieOn === undefined) { end(0); return; }
        if (data !== "\r") { typed += data; onData(data); return; }
        const answered = reply(typed);
        if (answered !== null) onData(`\r\n${answered}\r\n`);
      },
      close: () => { log.push("close"); if (dieOn === "close") end(null); },
      kill: (signal) => { log.push(`kill ${signal}`); if (dieOn === signal) end(null); },
      exited,
    };
  };
}
const quick = { ...timings, settleMs: 20, submitDelayMs: 10, timeoutMs: 600 };
const fakes = (spawn: TuiSpawn) => {
  spies.push(spyOn(tuiCheck, "spawn").mockImplementation(spawn), spyOn(tuiCheck, "command").mockReturnValue(["codemux"]),
    spyOn(tuiCheck, "nonce").mockReturnValue(NONCE), spyOn(tuiCheck, "sleep").mockImplementation((ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5)))));
};

test("a passing probe ends the TUI with its exit keys", async () => {
  const log: string[] = [];
  fakes(fakeSpawn((typed) => typed.replace(/^.*: /, "").toUpperCase(), log));
  const result = await runTuiProbe("claude", ["tui", "-a", "claude"], 600, quick, 5);
  expect(result).toMatchObject({ ok: true, line: answer });
  expect(log[0]).toBe("spawn -a claude");
  expect(log.slice(-4)).toEqual(['write "\\u0003"', 'write "\\u0003"', 'write "\\u0004"', "close"]);
});

test("the transcript variable also keeps the output and the keys sent, in order, with their times", async () => {
  const path = join(root, "transcript.raw");
  const before = process.env.CODEMUX_CHECK_TUI_TRANSCRIPT;
  process.env.CODEMUX_CHECK_TUI_TRANSCRIPT = path;
  try {
    fakes(fakeSpawn((typed) => typed.replace(/^.*: /, "").toUpperCase(), []));
    expect((await runTuiProbe("claude", ["tui", "-a", "claude"], 600, quick, 5)).ok).toBe(true);
  } finally {
    if (before === undefined) delete process.env.CODEMUX_CHECK_TUI_TRANSCRIPT; else process.env.CODEMUX_CHECK_TUI_TRANSCRIPT = before;
  }
  expect(readFileSync(path, "utf8")).toContain("ready> ");
  const events = JSON.parse(readFileSync(`${path}.events.json`, "utf8")) as Array<{ ms: number; output?: string; typed?: string; why?: string }>;
  const order = events.map((event) => event.typed !== undefined ? `typed ${event.why}` : "output");
  expect(order.slice(0, 2)).toEqual(["output", "typed type the probe prompt"]);
  expect(order).toContain("typed submit the prompt");
  expect(order.indexOf("typed submit the prompt")).toBeLessThan(order.lastIndexOf("output"));
  expect(events.every((event, index) => index === 0 || event.ms >= events[index - 1]!.ms)).toBe(true);
  expect(statSync(`${path}.events.json`).mode & 0o777).toBe(0o600);
});

test("a failing probe reports the screen, and a TUI that ignores its keys is hung up, then signaled", async () => {
  for (const dieOn of ["close", "SIGTERM", "SIGKILL"] as const) {
    const log: string[] = [];
    fakes(fakeSpawn(() => "I cannot do that", log, dieOn));
    // The stand-in never draws Codex's ready screen: the prompt is typed at the forced time.
    const result = await runTuiProbe("codex", ["tui", "-a", "codex"], 600, { ...quick, forceTypeMs: 40 }, 5);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("no answer within");
    expect(result.screen).toContain("I cannot do that");
    const ending = log.filter((line) => line === "close" || line.startsWith("kill"));
    expect(ending).toEqual(dieOn === "close" ? ["close", "close"] : dieOn === "SIGTERM" ? ["close", "kill SIGTERM", "close"]
      : ["close", "kill SIGTERM", "kill SIGKILL", "close"]);
    for (const spy of spies.splice(0)) spy.mockRestore();
  }
});

test("the check prints its row on a pass and keeps a refused launch's exit code", async () => {
  const log: string[] = [];
  fakes(fakeSpawn((typed) => typed.replace(/^.*: /, "").toUpperCase(), log));
  const out: string[] = []; const err: string[] = [];
  expect(await runTuiCheck({ agent: "zai", sandboxStrict: true }, true, 2_000, (line) => out.push(line), (line) => err.push(line))).toBe(0);
  expect(out).toEqual(["TUI zai: OK"]);
  expect(err).toEqual(["Checking zai TUI (sandboxed)...", `answer: ${answer}`]);
  for (const spy of spies.splice(0)) spy.mockRestore();
  // The launch refuses and exits 64 before any prompt.
  fakes((_command, _env, onData) => {
    queueMicrotask(() => onData("Error: zai does not support that\r\n"));
    return { write: () => {}, close: () => {}, kill: () => {}, exited: Promise.resolve(64) };
  });
  const errors: string[] = [];
  expect(await runTuiCheck({ agent: "zai", sandbox: false }, true, 2_000, () => {}, (line) => errors.push(line))).toBe(64);
  expect(errors).toEqual(["Checking zai TUI...", "Error: zai TUI probe failed: the TUI exited (code 64) before answering", "Error: zai does not support that"]);
  await expect(runTuiCheck({ agent: "zai", hermetic: true }, true, 2_000)).rejects.toThrow("check --tui cannot be combined with --hermetic");
});

test("on a real pseudo-terminal, a stand-in program is driven from prompt to answer", async () => {
  const script = join(root, "stand-in.sh");
  writeFileSync(script, [
    "#!/bin/sh",
    "test -t 0 || { echo not-a-terminal; exit 3; }",
    "printf '\\033[2J\\033[HWelcome\\r\\n> '",
    "read line",
    "word=${line##*: }",
    "printf '\\r\\n%s\\r\\n> ' \"$(printf %s \"$word\" | tr a-z A-Z)\"",
    "read rest",
    "",
  ].join("\n"));
  chmodSync(script, 0o755);
  spies.push(spyOn(tuiCheck, "command").mockReturnValue(["/bin/sh", script]), spyOn(tuiCheck, "nonce").mockReturnValue(NONCE));
  expect(tuiCheck.spawn).toBe(spawnOnTerminal);
  const result = await runTuiProbe("claude", [], 20_000, { ...tuiProbeTimings(20_000), settleMs: 300, submitDelayMs: 100 }, 50);
  expect(result).toMatchObject({ ok: true, line: answer });
}, 30_000);

test("the default timings scale the forced typing time with the budget", () => {
  expect(tuiProbeTimings(60_000)).toEqual({ settleMs: 2_500, forceTypeMs: 20_000, submitDelayMs: 700, resubmitMs: 20_000, timeoutMs: 60_000 });
  expect(tuiProbeTimings(600_000).forceTypeMs).toBe(45_000);
  expect(tuiCheck.nonce()).toMatch(/^[a-z]{8}$/);
});

// Review of 2026-12-09: the probe answers folder-trust dialogs with yes, and
// Claude Code and Gemini store that answer for good. Without --cwd it must
// not run in the directory the operator happens to be in.
test("without --cwd the probe runs in an empty directory of its own and removes it", async () => {
  const commands: string[][] = [];
  const reply = fakeSpawn((typed) => typed.replace(/^.*: /, "").toUpperCase(), []);
  fakes((command, env, onData) => { commands.push([...command]); return reply(command, env, onData); });
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "codemux-tui-probe-test-")));
  spies.push(spyOn(tuiCheck, "scratch").mockReturnValue(scratch));
  expect(await runTuiCheck({ agent: "zai" }, true, 2_000, () => {}, () => {})).toBe(0);
  expect(commands[0]!.slice(-2)).toEqual(["--cwd", scratch]);
  expect(existsSync(scratch)).toBe(false);
  // A caller's own --cwd is passed through untouched.
  expect(await runTuiCheck({ agent: "zai", cwd: "/work/project" }, true, 2_000, () => {}, () => {})).toBe(0);
  expect(commands[1]!.slice(-2)).toEqual(["--cwd", "/work/project"]);
  expect(commands[1]!.filter((part) => part === "--cwd")).toHaveLength(1);
  for (const spy of spies.splice(0)) spy.mockRestore();
  // The real directory is new, empty, and outside the working directory.
  const made = tuiCheck.scratch();
  try { expect(readdirSync(made)).toEqual([]); expect(made.startsWith(process.cwd())).toBe(false); }
  finally { rmSync(made, { recursive: true, force: true }); }
});
