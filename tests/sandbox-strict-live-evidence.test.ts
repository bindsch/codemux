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
    for (const part of [passed.date, `scode ${passed.scode}`, passed.harness, "answered OK"]) expect(state.note).toContain(part);
    // The cited test proves the grants by fixture and names the harness.
    expect(state.test).toBe("tests/sandbox-strict-grants.test.ts");
    return;
  }
  expect(strictOkProbePassed(failure!)).toBe(false);
  expect(state.state).toBe("harness-limitation");
  if (state.state !== "harness-limitation") throw new Error("missing strict limitation");
  expect(failure!.stdout + failure!.stderr).toContain(state.refusal);
  expect(state.evidence).toContain(failure!.date);
  if (failure!.code === null) expect(state.reason).toContain("The remaining gap is the missing live TUI probe.");
});

test("the live OK table holds exactly the 2026-12-08 plain probes that answered", () => {
  const cells = Object.entries(STRICT_LIVE_OK).flatMap(([agent, modes]) => Object.keys(modes).map((mode) => `${agent} ${mode}`));
  expect(cells.sort()).toEqual(["cursor check", "cursor run", "opencode check", "opencode run", "opencode session"]);
  expect(agentsSupporting("tui.sandbox-strict")).toEqual([]);
  const session = PARITY.cursor["session.sandbox-strict"];
  if (session.state !== "harness-limitation") throw new Error("cursor strict session must stay a limitation");
  expect(session.reason).toContain("exits 134");
  expect(session.reason).toContain("The cause has not been found.");
});

test("a granted harness without a live probe says that the probe is the remaining gap", () => {
  for (const agent of ["gemini", "pi", "qwen", "goose", "aider", "openhands", "kimi"] as const) {
    for (const mode of STRICT_MODES) {
      const state = PARITY[agent][`${mode}.sandbox-strict`];
      if (state.state !== "harness-limitation") throw new Error(`${agent} ${mode} has no live OK probe`);
      expect(state.reason).toMatch(/strict now grants/i);
      expect(state.reason).toContain("The remaining gap is the missing live probe");
      expect(state.reason).not.toMatch(/No broad ancestor grant is added; other|not automatically granted|No additional state grant|deliberately not reopened/);
      expect(state.evidence).toContain("2026-12-08: tests/sandbox-strict-grants.test.ts");
    }
  }
});

test("OK requires the answer, not exit zero or the prompt echoed in a hook failure", () => {
  expect(strictOkProbePassed({ code: 0, stdout: "OK\n" })).toBe(true);
  expect(strictOkProbePassed({ code: 1, stdout: "OK" })).toBe(false);
  expect(strictOkProbePassed({ code: 0, stdout: "" })).toBe(false);
  expect(strictOkProbePassed({ code: 0, stdout: "UserPromptSubmit operation blocked by hook. Original prompt: Reply with the single word OK." })).toBe(false);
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
  expect(summary).toContain("Before scode 0.6.7");
  expect(summary).toContain("exact-file `--allow-ro` grants");
  expect(summary).toContain("On 2026-12-08, on macOS with scode 0.7.0, plain OpenCode 1.19.5 answered OK under strict in run, check, and one session turn");
  expect(summary).toContain("Plain Cursor 2026.12.04 answered OK in run and check");
  expect(summary).toContain("strict Cursor session turn aborted (exit 134");
  expect(summary).toContain("No TUI was run live for any harness");
  expect(summary).toContain("Copilot was refused because of ancestor executable configuration");
  expect(summary).not.toContain("Ordinary OpenCode at `~/.opencode/bin/opencode` is also refused");
  expect(summary).not.toContain("Cursor was held by the quota reserve");
  expect(summary).not.toContain("could not launch the permitted model alias");
  const home = "/codemux-strict-fixture/home";
  expect(() => buildScodeCommand(["/usr/bin/env", `${home}/.local/bin/agy`], undefined, "low", { agentId: "agy", strict: true }, "scode", { HOME: home }))
    .toThrow("env-wrapped executable");
  // An scode without read-only grants still refuses the ordinary OpenCode launch.
  expect(() => buildScodeCommand([`${home}/.opencode/bin/opencode`], undefined, "low", { agentId: "opencode", strict: true }, "scode", { HOME: home }))
    .toThrow("writable executable grant");
  for (const mode of ["run", "check", "session"] as const) {
    const state = PARITY.opencode[`${mode}.sandbox-strict`];
    expect(state.state).toBe("supported");
    if (state.state === "supported") expect(state.note).toContain("an older scode refuses the ordinary launch with exit 64");
  }
});
