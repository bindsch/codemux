import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PARITY, agentsSupporting } from "../src/parity/index.js";
import { STRICT_LIVE_FAILURES, STRICT_LIVE_OK, STRICT_MODES, strictOkProbePassed } from "./helpers/strict-live-evidence.js";
import { AGENT_IDS } from "../src/types.js";
import { CodexPlainFold } from "../src/plain-unwrap.js";
import { enforceNonEmptyResult } from "../src/result-empty.js";
import { buildScodeCommand } from "../src/sandbox.js";

const strictCells = AGENT_IDS.flatMap((agent) => STRICT_MODES.map((mode) => [agent, mode] as const));

test.each(strictCells)("%s %s strict cell is supported only with a live OK result", (agent, mode) => {
  const state = PARITY[agent][`${mode}.sandbox-strict`];
  const passed = STRICT_LIVE_OK[agent]?.[mode];
  const failure = STRICT_LIVE_FAILURES[agent]?.[mode];
  // Exactly one live result per cell: argv and fixture checks decide nothing.
  expect(passed === undefined).toBe(failure !== undefined);
  if (passed !== undefined) {
    expect(strictOkProbePassed(passed)).toBe(true);
    expect(passed.command).toContain(`${mode} -s --sandbox-strict`);
    expect(state.state).toBe("supported");
    if (state.state !== "supported") throw new Error("missing strict support");
    for (const part of [passed.date, passed.platform, `scode ${passed.scode}`, passed.harness, "answered OK"]) expect(state.note).toContain(part);
    // The note says how the harness reached a model, so an override or a
    // stand-in probe is never read as a login launch.
    if (passed.launch === "provider override") expect(state.note).toContain("through the provider override on a GLM 5.3 endpoint");
    if (passed.launch === "stand-in provider") expect(state.note).toContain("loopback stand-in provider");
    if (passed.launch === "login") expect(state.note).not.toContain("provider override");
    // The cited test proves the grants by fixture and names the harness.
    expect(state.test).toBe("tests/sandbox-strict-grants.test.ts");
    return;
  }
  expect(strictOkProbePassed(failure!)).toBe(false);
  expect(state.state).toBe("harness-limitation");
  if (state.state !== "harness-limitation") throw new Error("missing strict limitation");
  expect(failure!.stdout + failure!.stderr).toContain(state.refusal);
  expect(state.evidence).toContain(failure!.date);
  if (failure!.code === null) expect(state.reason).toContain("The remaining gap is a live TUI answer under strict on macOS.");
});

/** The harnesses whose TUI probe answered under strict. */
const TUI_ANSWERED: (typeof AGENT_IDS)[number][] = ["agy", "aider", "claude", "cline", "codex", "copilot", "cursor", "gemini", "goose", "kimi", "opencode", "openhands", "pi", "qwen", "zai"];

test("the live OK table holds exactly the probes that answered", () => {
  const cells = Object.entries(STRICT_LIVE_OK).flatMap(([agent, modes]) => Object.keys(modes).map((mode) => `${agent} ${mode}`));
  const headless = ["agy", "aider", "claude", "cline", "codex", "copilot", "droid", "gemini", "goose", "kimi", "openhands", "opencode", "pi", "qwen", "zai"];
  expect(cells.sort()).toEqual(["cursor check", "cursor run", "cursor session",
    ...headless.flatMap((agent) => ["check", "run", "session"].map((mode) => `${agent} ${mode}`)),
    ...TUI_ANSWERED.map((agent) => `${agent} tui`)].sort());
  expect([...agentsSupporting("tui.sandbox-strict")].sort()).toEqual(TUI_ANSWERED);
  // Only Gemini was probed against a stand-in provider, and only Aider prints a transcript.
  const entries = Object.entries(STRICT_LIVE_OK).flatMap(([agent, modes]) => Object.values(modes).map((entry) => [agent, entry] as const));
  expect([...new Set(entries.filter(([, entry]) => entry.launch === "stand-in provider").map(([agent]) => agent))]).toEqual(["gemini"]);
  expect(entries.filter(([, entry]) => entry.transcript === true).map(([agent, entry]) => `${agent} ${entry.command}`)).toEqual(["aider run -s --sandbox-strict"]);
  // The Cursor session cell names the cause of the earlier abort.
  const session = PARITY.cursor["session.sandbox-strict"];
  if (session.state !== "supported") throw new Error("cursor strict session answered OK on 2026-12-09");
  expect(session.note).toContain("inheriting a stderr file outside the sandbox");
});

test("a TUI cell without a live answer stays a limitation that names what the probe showed", () => {
  const open = AGENT_IDS.filter((agent) => !TUI_ANSWERED.includes(agent));
  expect([...open].sort()).toEqual(["droid"]);
  for (const agent of open) {
    const state = PARITY[agent]["tui.sandbox-strict"];
    if (state.state !== "harness-limitation") throw new Error(`${agent} has no live TUI answer`);
    expect(state.reason).toContain("The remaining gap is a live TUI answer under strict");
    expect(state.evidence).toContain("2026-12-13");
    expect(state.evidence).toContain("codemux check --tui");
    // The macOS terminal-control refusal is no longer the cause: scode 0.7.1 lifted it.
    expect(state.reason).not.toContain("refuses terminal control requests");
  }
});

test("every answered TUI cell names the macOS scode floor, and a TUI answer is the probe word", () => {
  for (const agent of TUI_ANSWERED) {
    const state = PARITY[agent]["tui.sandbox-strict"];
    if (state.state !== "supported") throw new Error(`${agent} TUI answered under strict`);
    expect(state.note).toContain("the TUI probe (codemux check --tui)");
    expect(state.note).toContain("On macOS a strict TUI requires scode 0.7.1 or newer");
  }
  expect(strictOkProbePassed({ code: 0, stdout: "OKWCEYNEEB\n", tui: true })).toBe(true);
  expect(strictOkProbePassed({ code: 0, stdout: "OK\n", tui: true })).toBe(false);
  expect(strictOkProbePassed({ code: 0, stdout: "okwceyneeb\n", tui: true })).toBe(false);
  expect(strictOkProbePassed({ code: 1, stdout: "OKWCEYNEEB\n", tui: true })).toBe(false);
});

test("OK requires the answer, not exit zero or the prompt echoed in a hook failure", () => {
  expect(strictOkProbePassed({ code: 0, stdout: "OK\n" })).toBe(true);
  expect(strictOkProbePassed({ code: 1, stdout: "OK" })).toBe(false);
  expect(strictOkProbePassed({ code: 0, stdout: "" })).toBe(false);
  expect(strictOkProbePassed({ code: 0, stdout: "UserPromptSubmit operation blocked by hook. Original prompt: Reply with the single word OK." })).toBe(false);
  // A transcript passes only with the answer on a line of its own.
  expect(strictOkProbePassed({ code: 0, stdout: "Aider v0.86.2\n\nOK\n\nTokens: 586 sent\n", transcript: true })).toBe(true);
  expect(strictOkProbePassed({ code: 0, stdout: "Aider v0.86.2\nReply with the single word OK.\n", transcript: true })).toBe(false);
  expect(strictOkProbePassed({ code: 1, stdout: "OK\n", transcript: true })).toBe(false);
  expect(strictOkProbePassed({ code: 0, stdout: "blocked by hook\nOK\n", transcript: true })).toBe(false);
});

test("the actual Codex zero-token wire remains a failed empty answer", () => {
  const fold = new CodexPlainFold();
  fold.push('{"type":"thread.started","thread_id":"01a1c7c0-2191-79a1-9ddb-f43c29ac4f0a"}\n');
  fold.push('{"type":"turn.started"}\n');
  fold.push('{"type":"turn.completed","usage":{"input_tokens":0,"cached_input_tokens":0,"output_tokens":0}}\n');
  const raw = { stdout: fold.finish(), stderr: "Warning: no last agent message", exitCode: 0, success: true };
  const result = enforceNonEmptyResult(fold.verdict(raw), { agent: "codex", prompt: "Reply with the single word OK." }, 0);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("codex exited 0 with an empty answer");
});

test("the scode policy reference names strict, precedence, and its version boundary", () => {
  const doc = readFileSync(join(import.meta.dir, "../docs/autonomy-and-sandboxing.md"), "utf8");
  expect(doc).toContain("| `--sandbox-strict` | Requires `--sandbox`.");
  expect(doc).toContain("Overrides trusted's strict-off setting");
  expect(doc).toContain("The flag exists in scode 0.2.0");
  expect(doc).toContain("Live runtime grants were checked against scode 0.6.5 and 0.7.0 on macOS");
});

test("strict support prose states the live outcome per harness and mode", () => {
  const doc = readFileSync(join(import.meta.dir, "../docs/harnesses.md"), "utf8");
  const summary = doc.split("## Harness limitations\n")[1]!.split("Every row is a declared limitation.")[0]!;
  expect(summary).toContain("installed Antigravity wrapped launch is refused before spawn with exit 64");
  expect(summary).toContain("On 2026-12-09, with scode 0.7.0, run, check, and one session turn answered OK under strict for thirteen more harnesses.");
  expect(summary).toContain("loopback stand-in provider, which is a sandbox probe with no model");
  expect(summary).toContain("On 2026-12-11, on macOS, Kimi 2.7.2 answered OK under strict in run, check, and one session turn from its own login");
  expect(summary).toContain("Before scode 0.6.7");
  expect(summary).toContain("exact-file `--allow-ro` grants");
  expect(summary).toContain("On 2026-12-08, on macOS with scode 0.7.0, plain OpenCode 1.19.5 answered OK under strict in run, check, and one session turn");
  expect(summary).toContain("Plain Cursor 2026.12.04 answered OK in run and check");
  expect(summary).toContain("A strict Cursor session turn answered OK on 2026-12-09");
  expect(summary).toContain("On macOS a strict TUI needs scode 0.7.1 or newer");
  expect(summary).not.toContain("On macOS no TUI starts under strict");
  expect(summary).not.toContain("Ordinary OpenCode at `~/.opencode/bin/opencode` is also refused");
  expect(summary).not.toContain("Cursor was held by the quota reserve");
  expect(summary).not.toContain("could not launch the permitted model alias");
  const home = "/codemux-strict-fixture/home";
  expect(() => buildScodeCommand(["/usr/bin/env", `${home}/.local/bin/agy`], undefined, "low", { agentId: "agy", strict: true }, "scode", { HOME: home }))
    .toThrow("env-wrapped executable");
  // An scode without read-only grants still refuses the ordinary OpenCode launch.
  expect(() => buildScodeCommand([`${home}/.opencode/bin/opencode`], undefined, "low", { agentId: "opencode", strict: true }, "scode", { HOME: home }))
    .toThrow("requires scode 0.6.7 or newer");
  for (const mode of ["run", "check", "session"] as const) {
    const state = PARITY.opencode[`${mode}.sandbox-strict`];
    expect(state.state).toBe("supported");
    if (state.state === "supported") expect(state.note).toContain("an older scode refuses the ordinary launch with exit 64");
  }
});
