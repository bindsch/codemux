/** Review 25: a Claude run on 2.1.337 ended with "a result frame follows
 * the result frame" although the harness exited 0. Claude Code 2.1.337
 * holds a turn's result back while a background task runs and writes
 * every held result, then the last turn's, in a row at the end (read in
 * the 2.1.337 bundle: the print loop's result router). The last result
 * is the run's, as it is Claude Code's own. An assistant message after a
 * result joins the answer (review a34; it failed the run before).
 *
 * tests/fixtures/claude-2.1.337-held-results.ndjson has the frame fields
 * of that bundle's result schema (`result_index`, `origin`,
 * `terminal_reason`); its values are synthetic, and it was not recorded
 * from a run. Pure parsing; no harness is started. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeFamilyRunResult } from "../src/claude-family-run.js";
import { ClaudeStreamFold, claudeStreamAnswer } from "../src/claude-stream-answer.js";
import { emptyUsage } from "../src/result-envelope.js";
import { ClaudeStreamParser } from "../src/session/claude-session.js";
import { ClaudeSessionDriver } from "../src/session/driver.js";
import type { SessionOutputQueue } from "../src/session/completion.js";
import type { SessionFsm } from "../src/session/fsm.js";
import type { RunResult } from "../src/types.js";

const HELD = readFileSync(join(import.meta.dir, "fixtures", "claude-2.1.337-held-results.ndjson"), "utf8");
const LAST = "The suite passed. Verdict: one major finding.";
const lines = (...frames: unknown[]): string => frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n";
const ran = (stdout: string, exitCode = 0): RunResult => ({ stdout, stderr: "", exitCode, success: exitCode === 0 });
const assistant = (text: string) => ({ type: "assistant", message: { id: `m-${text}`, content: [{ type: "text", text }], stop_reason: "end_turn" }, parent_tool_use_id: null });
const result = (text: string, extra: Record<string, unknown> = {}) =>
  ({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: text, usage: { input_tokens: 1, output_tokens: 1 }, ...extra });

describe.each(["claude", "zai"] as const)("review 25: held results written in a row, %s", (agent) => {
  test("the 2.1.337 shape is a successful run whose result is the last one", () => {
    const stream = claudeStreamAnswer(HELD);
    expect(stream.unclosedMessage).toBe(false);
    expect(stream.malformedLine).toBeNull();
    expect(stream.resultFrame?.result_index).toBe(1);
    expect(stream.resultFrame?.result).toBe(LAST);
    for (const resultJson of [true, false]) {
      const run = claudeFamilyRunResult(ran(HELD), { agent, prompt: "x", resultJson }, agent, undefined, undefined);
      expect(run.success).toBe(true);
      expect(run.stderr).not.toContain("follows the result frame");
      // Every turn's text is in the answer: the first turn's finding is not lost.
      expect(run.stdout).toContain("Finding 1: the parser drops the tail.");
      expect(run.stdout).toContain(LAST);
    }
  });

  test("the folded stream reads the same", () => {
    const fold = new ClaudeStreamFold();
    // Chunks that cut frames, as a pipe delivers them.
    for (let at = 0; at < HELD.length; at += 97) fold.push(HELD.slice(at, at + 97));
    const stream = claudeStreamAnswer(fold.finish());
    expect([stream.unclosedMessage, stream.resultFrame?.result]).toEqual([false, LAST]);
  });

  test("an error in the last result fails the run; an error in a held one before a good last result does not", () => {
    const failedLast = lines(assistant("one"), assistant("two"), result("one"), result("limit reached", { is_error: true }));
    expect(claudeFamilyRunResult(ran(failedLast), { agent, prompt: "x", resultJson: true }, agent, undefined, undefined).success).toBe(false);
    const failedHeld = lines(assistant("one"), assistant("two"), result("one", { subtype: "error_during_execution", is_error: true }), result("two"));
    const run = claudeFamilyRunResult(ran(failedHeld), { agent, prompt: "x", resultJson: true }, agent, undefined, undefined);
    expect(run.success).toBe(true);
    expect(JSON.parse(run.stdout).subtype).toBe("success");
  });

  test("a harness that timed out after an error result gets that one diagnostic", () => {
    const stdout = lines(assistant("partial"), result("partial"), result("API Error: Request rejected (429)", { is_error: true }));
    const run = claudeFamilyRunResult(ran(stdout, 124), { agent, prompt: "x", resultJson: false }, agent, undefined, undefined);
    expect(run.success).toBe(false);
    expect(run.stderr).not.toContain("follows the result frame");
  });
});

test("review 25: a report that ran no model turn does not replace the result before it", () => {
  const report = result("", { num_turns: 0 });
  const stream = claudeStreamAnswer(lines(assistant("answer"), result("answer"), report));
  expect([stream.unclosedMessage, stream.resultFrame?.result]).toEqual([false, "answer"]);
  // A zero-turn failure does replace it: the run ended on an error.
  const crashed = claudeStreamAnswer(lines(assistant("answer"), result("answer"), { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, errors: ["crash"] }));
  expect(crashed.resultFrame?.subtype).toBe("error_during_execution");
  // A stream of one empty zero-turn result still has that result.
  expect(claudeStreamAnswer(lines(report)).resultFrame).not.toBeNull();
});

test("review 25: what is still malformed fails by name", () => {
  // An own message after the results is no longer malformed (review a34,
  // tests/review-a34-claude-late-message.test.ts): it joins the answer.
  const late = lines(assistant("one"), result("one"), result("two"), assistant("late"));
  expect(claudeStreamAnswer(late).unclosedMessage).toBe(true);
  expect(claudeFamilyRunResult(ran(late), { agent: "claude", prompt: "x", resultJson: true }, "claude", undefined, undefined).success).toBe(true);
  // A harness that exited non-zero after it still fails.
  expect(claudeFamilyRunResult(ran(late, 1), { agent: "claude", prompt: "x", resultJson: true }, "claude", undefined, undefined).success).toBe(false);
  // A line that is not a frame.
  expect(claudeStreamAnswer(`${lines(assistant("one"))}{"type":"assistant","mess\n${lines(result("one"))}`).malformedLine).toBe(2);
  // A stream that ends in a turn with no result.
  expect(claudeFamilyRunResult(ran(lines(assistant("one"))), { agent: "claude", prompt: "x", resultJson: true }, "claude", undefined, undefined).success).toBe(false);
});

describe("review 25: the session reader and a turn the harness ran on its own", () => {
  const ID = "11111111-2222-4333-8444-555555555555";
  const USAGE = { ...emptyUsage(), output_tokens: 17 };
  const feed = (event: unknown) => new ClaudeStreamParser().feed(JSON.stringify(event), { expectedSessionId: ID })[0] as { kind: string; ownTurn?: boolean };

  test("the parser reads the origin of a result's turn", () => {
    const base = { type: "result", session_id: ID, subtype: "success", is_error: false, result: "OK", usage: { input_tokens: 1, output_tokens: 1 } };
    expect(feed({ ...base, origin: { kind: "task-notification" } })).toMatchObject({ kind: "turn_completed", ownTurn: true });
    for (const origin of [undefined, null, "task-notification", { kind: "human" }, ["task-notification"]]) {
      expect(feed({ ...base, origin })).toMatchObject({ kind: "turn_completed", ownTurn: false });
    }
  });

  function session(agent: "claude" | "zai") {
    const events: Record<string, unknown>[] = [];
    const driver = new ClaudeSessionDriver({
      agent, sessionId: ID, resume: false, resumeThreadId: ID, resumeConversationId: ID, resumeSessionId: ID,
      autonomy: "high" as const, cwd: process.cwd(), hermetic: false, sandboxed: false, sandboxTrust: "standard" as const, sandboxNoNet: false,
      sandboxScrubEnv: false, passEnv: [], playwrightMcp: false, authorPrefix: false, permissionTimeoutMs: 300_000, turnTimeoutMs: null,
      sessionTimeoutMs: null, registryPath: null, harnessHome: process.cwd(), historyPath: "unused-history", providerBaseUrl: null,
      spawnTurn: async (): Promise<never> => { throw new Error("this fixture never spawns"); },
      sink: (line: string) => { events.push(JSON.parse(line)); },
    } as unknown as ConstructorParameters<typeof ClaudeSessionDriver>[0]);
    const rig = driver as unknown as { fsm: SessionFsm; out: SessionOutputQueue; finished: boolean; completeTurn(parse: unknown, raw: string): void };
    expect(rig.fsm.transition({ kind: "session_started" })).toBeNull();
    return { driver, events, rig };
  }
  const completed = (ownTurn: boolean) => ({ kind: "turn_completed", isError: false, reason: "success", usage: USAGE, models: [], ownTurn });

  test.each(["claude", "zai"] as const)("%s: a task notification's result with no open turn is mirrored and the session goes on", async (agent) => {
    const h = session(agent);
    try {
      h.rig.completeTurn(completed(true), '{"type":"result","origin":{"kind":"task-notification"}}');
      await h.rig.out.flush();
      expect(h.rig.fsm.state).toBe("idle");
      expect(h.events.some((event) => event.type === "error")).toBe(false);
      expect(h.events.some((event) => JSON.stringify(event).includes("task-notification"))).toBe(true);
      // The caller's next turn opens and completes as before.
      expect(h.rig.fsm.transition({ kind: "turn_started", turnId: "t1" })).toBeNull();
      h.rig.out.enqueue(JSON.stringify({ type: "assistant_message", turn_id: "t1", text: "answer" }));
      h.rig.completeTurn(completed(false), "native result");
      await h.rig.out.flush();
      expect(h.events.filter((event) => event.type === "turn_completed").at(-1)?.finish).toBe("end");
    } finally { h.driver.dispose(); }
  });

  test("a result with no open turn and no such origin is still a grammar violation", async () => {
    const h = session("claude");
    try {
      h.rig.completeTurn(completed(false), '{"type":"result"}');
      await h.rig.out.flush();
      expect(h.events.some((event) => event.type === "error" && String(event.message).includes("no open turn"))).toBe(true);
    } finally { h.driver.dispose(); }
  });

  test("with a caller's turn open, the result completes that turn whatever its origin", async () => {
    const h = session("claude");
    try {
      expect(h.rig.fsm.transition({ kind: "turn_started", turnId: "t1" })).toBeNull();
      h.rig.out.enqueue(JSON.stringify({ type: "turn_started", turn_id: "t1" }));
      h.rig.out.enqueue(JSON.stringify({ type: "assistant_message", turn_id: "t1", text: "answer" }));
      h.rig.completeTurn(completed(true), "native result");
      await h.rig.out.flush();
      expect(h.rig.fsm.state).toBe("idle");
      expect(h.events.filter((event) => event.type === "turn_completed")).toHaveLength(1);
    } finally { h.driver.dispose(); }
  });
});
