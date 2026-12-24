import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnGuarded } from "./guarded-spawn.js";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { sessionCanaryCommand } from "./hermetic-session-canary-driver.js";
import { lastScreen, TuiProbe, tuiProbeScreens, TUI_EXIT_KEYS, type TuiProbeTimings } from "./tui-probe-screen.js";
import type { AgentId } from "./types.js";
import { UsageRefusalError } from "./validation.js";

/** The parsed `check` options the TUI probe reads. */
export interface TuiCheckOptions {
  agent: AgentId;
  model?: string;
  auto?: string;
  effort?: string;
  maxBudgetUsd?: string;
  sandbox?: boolean;
  sandboxTrust?: string;
  sandboxNoNet?: boolean;
  sandboxProviderNet?: boolean;
  sandboxNoLoginStore?: boolean;
  sandboxLoginStore?: boolean;
  sandboxStrict?: boolean;
  sandboxScrubEnv?: boolean;
  sandboxBlock?: readonly string[];
  passEnv?: string;
  cwd?: string;
  quotaCeiling?: string;
  quotaGate?: boolean;
  hermetic?: boolean;
  session?: boolean;
  tools?: string;
  experimentMcp?: string;
  agyIsolationProbe?: string;
  printSandbox?: boolean;
  label?: readonly string[];
}

/** `check --tui` probes the interactive launch alone. The options that
 * select another probe, or that the TUI command does not take, are
 * refused by name before anything starts. */
export function assertTuiCheckRequest(options: TuiCheckOptions): void {
  const refused: Array<[boolean, string]> = [
    [Boolean(options.hermetic), "--hermetic"],
    [Boolean(options.session), "--session"],
    [options.tools !== undefined, "--tools"],
    [options.experimentMcp !== undefined, "--experiment-mcp"],
    [options.agyIsolationProbe !== undefined, "--agy-isolation-probe"],
    [Boolean(options.printSandbox), "--print-sandbox"],
    [(options.label?.length ?? 0) > 0, "--label"],
  ];
  const named = refused.filter(([set]) => set).map(([, name]) => name);
  if (named.length > 0) {
    throw new UsageRefusalError(`check --tui cannot be combined with ${named.join(", ")}: it probes the plain interactive launch`);
  }
}

/** The arguments of the `codemux tui` launch this check probes: the same
 * options, passed through, so the TUI command itself builds the sandbox
 * and the harness command exactly as an operator's launch would. A
 * login-store option is forwarded only when it was typed; a configured
 * default reaches the TUI command through the same configuration file. */
export function tuiCheckArguments(options: TuiCheckOptions, loginStoreTyped: boolean): string[] {
  const argv = ["tui", "-a", options.agent];
  if (options.model !== undefined) argv.push("-m", options.model);
  if (options.auto !== undefined) argv.push("--auto", options.auto);
  if (options.effort !== undefined) argv.push("--effort", options.effort);
  if (options.maxBudgetUsd !== undefined) argv.push("--max-budget-usd", options.maxBudgetUsd);
  if (options.sandbox === false) argv.push("--no-sandbox");
  if (options.sandboxTrust !== undefined) argv.push("--sandbox-trust", options.sandboxTrust);
  if (options.sandboxNoNet) argv.push("--sandbox-no-net");
  if (options.sandboxProviderNet) argv.push("--sandbox-provider-net");
  if (loginStoreTyped && options.sandboxNoLoginStore) argv.push("--sandbox-no-login-store");
  if (loginStoreTyped && options.sandboxLoginStore) argv.push("--sandbox-login-store");
  if (options.sandboxStrict) argv.push("--sandbox-strict");
  if (options.sandboxScrubEnv) argv.push("--sandbox-scrub-env");
  for (const blocked of options.sandboxBlock ?? []) argv.push("--sandbox-block", blocked);
  if (options.passEnv !== undefined) argv.push("--pass-env", options.passEnv);
  if (options.cwd !== undefined) argv.push("--cwd", options.cwd);
  if (options.quotaCeiling !== undefined) argv.push("--quota-ceiling", options.quotaCeiling);
  if (options.quotaGate === false) argv.push("--no-quota-gate");
  return argv;
}

/** What the probe needs from a process on a pseudo-terminal. */
export interface TuiTerminalProcess {
  write(data: string): void;
  /** Closes the terminal: the processes attached to it receive a hangup. */
  close(): void;
  kill(signal: NodeJS.Signals): void;
  readonly exited: Promise<number | null>;
}
export type TuiSpawn = (command: string[], env: NodeJS.ProcessEnv, onData: (text: string) => void) => TuiTerminalProcess;

interface BunTerminal { write(data: string): void; close(): void }
interface BunTerminalProcess { terminal: BunTerminal; pid: number; kill(signal?: NodeJS.Signals): void; exited: Promise<number | null> }

/** A process on a pseudo-terminal of the common 120 by 40 size. */
export const spawnOnTerminal: TuiSpawn = (command, env, onData) => {
  const decoder = new TextDecoder();
  // The guarded spawn: the TUI is a harness child like any other.
  const child = spawnGuarded(command, {
    env,
    terminal: { cols: 120, rows: 40, data: (_terminal: unknown, data: Uint8Array) => onData(decoder.decode(data, { stream: true })) },
  } as never) as unknown as BunTerminalProcess;
  return {
    write: (data) => { try { child.terminal.write(data); } catch { /* the terminal is gone */ } },
    close: () => { try { child.terminal.close(); } catch { /* already closed */ } },
    kill: (signal) => {
      // The TUI launch leads its own session on the terminal: signal the
      // group, then the process, so a sandboxed harness beneath it ends too.
      try { process.kill(-child.pid, signal); } catch { /* no such group */ }
      try { child.kill(signal); } catch { /* already gone */ }
    },
    exited: child.exited,
  };
};

/** The seams the tests point elsewhere: the codemux command the probe
 * drives, the terminal spawn, and the clock. */
export const tuiCheck = {
  command: sessionCanaryCommand,
  spawn: spawnOnTerminal,
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
  now: (): number => Date.now(),
  /** A new empty directory for a probe that was given no --cwd. */
  scratch: (): string => realpathSync(mkdtempSync(join(tmpdir(), "codemux-tui-probe-"))),
  nonce: (): string => [...randomBytes(8)].map((byte) => String.fromCharCode(97 + (byte % 26))).join(""),
};

export function tuiProbeTimings(timeoutMs: number): TuiProbeTimings {
  return {
    settleMs: 2_500,
    forceTypeMs: Math.min(45_000, Math.floor(timeoutMs / 3)),
    submitDelayMs: 700,
    resubmitMs: 20_000,
    timeoutMs,
  };
}

/** Names an absolute file that receives the probe's raw terminal output. */
export const TUI_TRANSCRIPT_ENV = "CODEMUX_CHECK_TUI_TRANSCRIPT";

export interface TuiCheckResult { ok: boolean; line: string; reason: string; screen: string; exitCode: number | null }

const within = <T>(promise: Promise<T>, ms: number, sleep: (ms: number) => Promise<void>): Promise<T | "timeout"> =>
  Promise.race([promise, sleep(ms).then(() => "timeout" as const)]);

/** Runs one probe: start the TUI launch on a terminal, type the prompt
 * once the interface settles, read the answer, then end the TUI. */
export async function runTuiProbe(
  agent: AgentId, argv: readonly string[], timeoutMs: number, timings = tuiProbeTimings(timeoutMs), tickMs = 200, ownDirectory = true
): Promise<TuiCheckResult> {
  // Diagnostic: the raw terminal output of the probe, for reading a startup
  // screen the probe does not handle yet. It can hold whatever the TUI drew.
  // Beside it, `<path>.events.json` lists each piece of output and each key
  // the probe sent with its time in milliseconds: the order of the two is
  // what tells a prompt typed too early from one that was ignored.
  const transcriptPath = process.env[TUI_TRANSCRIPT_ENV];
  const transcript: string[] | undefined = transcriptPath && isAbsolute(transcriptPath) ? [] : undefined;
  const events: Array<{ ms: number; output?: string; typed?: string; why?: string }> | undefined = transcript ? [] : undefined;
  const began = tuiCheck.now();
  const screens = tuiProbeScreens(agent, ownDirectory);
  const probe = new TuiProbe(tuiCheck.nonce(), timings, screens.dialogs, tuiCheck.now(), screens.blockers, screens.ready);
  const replies: string[] = [];
  const child = tuiCheck.spawn([...tuiCheck.command(), ...argv],
    { ...process.env, TERM: process.env.TERM && process.env.TERM !== "dumb" ? process.env.TERM : "xterm-256color" },
    (text) => { transcript?.push(text); events?.push({ ms: tuiCheck.now() - began, output: text }); replies.push(...probe.feed(text, tuiCheck.now())); });
  let exit: { code: number | null } | undefined;
  void child.exited.then((code) => { exit = { code }; }, () => { exit = { code: null }; });
  let result: TuiCheckResult | undefined;
  try {
    while (result === undefined) {
      for (const reply of replies.splice(0)) child.write(reply);
      const actions = exit !== undefined ? probe.exited(exit.code) : probe.tick(tuiCheck.now());
      for (const action of actions) {
        if (action.kind === "write") { events?.push({ ms: tuiCheck.now() - began, typed: action.data, why: action.why }); child.write(action.data); continue; }
        result = action.kind === "pass"
          ? { ok: true, line: action.line, reason: "", screen: lastScreen(probe.rows.join("\n")), exitCode: exit?.code ?? null }
          : { ok: false, line: "", reason: action.reason, screen: lastScreen(probe.rows.join("\n")), exitCode: exit?.code ?? null };
      }
      if (result === undefined) await tuiCheck.sleep(tickMs);
    }
  } finally {
    // End the TUI: its own exit keys, then a hangup, then signals.
    if (exit === undefined) {
      for (const keys of TUI_EXIT_KEYS) {
        child.write(keys);
        if (await within(child.exited, 400, tuiCheck.sleep) !== "timeout") break;
      }
    }
    if (exit === undefined && await within(child.exited, 3_000, tuiCheck.sleep) === "timeout") {
      child.close();
      if (await within(child.exited, 3_000, tuiCheck.sleep) === "timeout") {
        child.kill("SIGTERM");
        if (await within(child.exited, 5_000, tuiCheck.sleep) === "timeout") child.kill("SIGKILL");
      }
    }
    child.close();
    if (transcript && transcriptPath) {
      try { writeFileSync(transcriptPath, transcript.join(""), { mode: 0o600 }); } catch { /* diagnostic only */ }
      try { writeFileSync(`${transcriptPath}.events.json`, JSON.stringify(events), { mode: 0o600 }); } catch { /* diagnostic only */ }
    }
  }
  return result;
}

/** `codemux check --tui`: exit 0 with a `TUI <agent>: OK` row, or nonzero
 * with the reason and the last screen text. A TUI launch that ended by
 * itself with a failure code (a refused request exits 64) keeps that code. */
export async function runTuiCheck(
  options: TuiCheckOptions, loginStoreTyped: boolean, timeoutMs: number,
  out: (line: string) => void = (line) => { process.stdout.write(`${line}\n`); },
  err: (line: string) => void = (line) => { process.stderr.write(`${line}\n`); }
): Promise<number> {
  assertTuiCheckRequest(options);
  // Without --cwd the probe runs in an empty directory of its own. The
  // probe answers a harness's folder-trust question with yes, and a
  // harness can store that answer for good (Claude Code and Gemini do):
  // the stored trust must name a directory nothing will ever run in, never
  // the directory the operator happened to be in (review of 2026-12-09).
  // With --cwd the question is not answered at all (tuiProbeScreens).
  const scratch = options.cwd === undefined ? tuiCheck.scratch() : null;
  const argv = tuiCheckArguments(scratch === null ? options : { ...options, cwd: scratch }, loginStoreTyped);
  err(`Checking ${options.agent} TUI${options.sandbox === false ? "" : " (sandboxed)"}...`);
  let result: TuiCheckResult;
  try { result = await runTuiProbe(options.agent, argv, timeoutMs, undefined, undefined, scratch !== null); }
  finally { if (scratch !== null) rmSync(scratch, { recursive: true, force: true }); }
  if (result.ok) {
    err(`answer: ${result.line}`);
    out(`TUI ${options.agent}: OK`);
    return 0;
  }
  err(`Error: ${options.agent} TUI probe failed: ${result.reason}`);
  if (result.screen) err(result.screen);
  return result.exitCode !== null && result.exitCode > 0 ? result.exitCode : 1;
}
