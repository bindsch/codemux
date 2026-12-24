/** Review a34: the correctness reviewer (a Claude run on Claude Code
 * 2.1.337, hermetic, read-only, with background subagents) exited 1 with
 * "an assistant message follows the result frame with no turn opened for
 * it" although Claude Code exited 0 and the answer was complete.
 *
 * Claude Code 2.1.337 holds a result back only while a task still runs.
 * A notification that is already queued when the last task ends runs one
 * more turn after the results are written. An ordinary run does not pass
 * `--replay-user-messages`, so no user frame marks that turn: the stream
 * shows a `system` frame of subtype `task_notification`, then the turn's
 * assistant message and its result. The message now joins the answer and
 * the last result is the run's.
 *
 * tests/fixtures/claude-2.1.337-late-turn.ndjson has the frame fields of
 * that bundle (`task_notification`, `result_index`, `origin`); its values
 * are synthetic, and it was not recorded from a run: the failed run's
 * stream was not kept. Pure parsing; no harness is started. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeFamilyRunResult, UNCLOSED_MESSAGE_NOTE } from "../src/claude-family-run.js";
import { ClaudeStreamFold, claudeStreamAnswer } from "../src/claude-stream-answer.js";
import { ClaudeSessionDriver } from "../src/session/driver.js";
import type { SessionOutputQueue } from "../src/session/completion.js";
import type { SessionFsm } from "../src/session/fsm.js";
import type { RunResult } from "../src/types.js";

const LATE_TURN = readFileSync(join(import.meta.dir, "fixtures", "claude-2.1.337-late-turn.ndjson"), "utf8");
const VERDICT = "Finding 1: the parser drops the tail. Verdict: FAIL, major.";
const LAST = "The driver report adds nothing. The verdict stands.";
const ran = (stdout: string, exitCode = 0): RunResult => ({ stdout, stderr: "", exitCode, success: exitCode === 0 });
/** The fixture without its last result: the stream ends inside the late turn. */
const UNCLOSED = LATE_TURN.trimEnd().split("\n").slice(0, -1).join("\n") + "\n";

describe.each(["claude", "zai"] as const)("review a34: a turn after the results, %s", (agent) => {
  test("the run succeeds, the late message is in the answer, and the last result is the run's", () => {
    const stream = claudeStreamAnswer(LATE_TURN);
    expect(stream.unclosedMessage).toBe(false);
    expect(stream.malformedLine).toBeNull();
    expect(stream.resultFrame?.result_index).toBe(2);
    expect(stream.transcript.messages.at(-1)).toBe(LAST);
    for (const resultJson of [true, false]) {
      const run = claudeFamilyRunResult(ran(LATE_TURN), { agent, prompt: "x", resultJson }, agent, undefined, undefined);
      expect(run.success).toBe(true);
      expect(run.exitCode).toBe(0);
      expect(run.stderr).toBe("");
      expect(run.stdout).toContain(VERDICT);
      expect(run.stdout).toContain(LAST);
      expect(run.stdout).not.toContain("A subagent's own message");
    }
    const envelope = JSON.parse(claudeFamilyRunResult(ran(LATE_TURN), { agent, prompt: "x", resultJson: true }, agent, undefined, undefined).stdout);
    // The last result's own figures, not a held one's.
    expect(envelope.total_cost_usd).toBe(0.0251);
  });

  test("the folded stream reads the same", () => {
    const fold = new ClaudeStreamFold();
    for (let at = 0; at < LATE_TURN.length; at += 89) fold.push(LATE_TURN.slice(at, at + 89));
    const folded = fold.finish();
    expect(folded).not.toContain("task_notification");
    const stream = claudeStreamAnswer(folded);
    expect([stream.unclosedMessage, stream.resultFrame?.result, stream.transcript.messages.at(-1)]).toEqual([false, LAST, LAST]);
    expect(claudeFamilyRunResult(ran(folded), { agent, prompt: "x", resultJson: true }, agent, undefined, undefined).success).toBe(true);
  });

  test("a stream that ends in the late turn keeps the result before it and says so", () => {
    const stream = claudeStreamAnswer(UNCLOSED);
    expect([stream.unclosedMessage, stream.resultFrame?.result_index]).toEqual([true, 1]);
    const run = claudeFamilyRunResult(ran(UNCLOSED), { agent, prompt: "x", resultJson: true }, agent, undefined, undefined);
    expect(run.success).toBe(true);
    expect(run.stderr).toContain(`codemux: ${agent}: ${UNCLOSED_MESSAGE_NOTE}`);
    expect(JSON.parse(run.stdout).result).toContain(LAST);
    // The harness's own verdict still decides: a non-zero exit fails the run.
    expect(claudeFamilyRunResult(ran(UNCLOSED, 1), { agent, prompt: "x", resultJson: true }, agent, undefined, undefined).success).toBe(false);
  });

  test("an error result after the late message fails the run; an error result before a good last one does not", () => {
    const failing = UNCLOSED + JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 1, errors: ["limit reached"] }) + "\n";
    expect(claudeFamilyRunResult(ran(failing), { agent, prompt: "x", resultJson: true }, agent, undefined, undefined).success).toBe(false);
    const recovered = LATE_TURN.replace('"result_index":1', '"is_error":true,"result_index":1');
    expect(recovered).not.toBe(LATE_TURN);
    expect(claudeFamilyRunResult(ran(recovered), { agent, prompt: "x", resultJson: true }, agent, undefined, undefined).success).toBe(true);
  });

  test("a session passes a message with no open turn through and goes on", async () => {
    const events: Record<string, unknown>[] = [];
    const id = "11111111-2222-4333-8444-555555555555";
    const driver = new ClaudeSessionDriver({
      agent, sessionId: id, resume: false, resumeThreadId: id, resumeConversationId: id, resumeSessionId: id,
      autonomy: "high" as const, cwd: process.cwd(), hermetic: false, sandboxed: false, sandboxTrust: "standard" as const, sandboxNoNet: false,
      sandboxScrubEnv: false, passEnv: [], playwrightMcp: false, authorPrefix: false, permissionTimeoutMs: 300_000, turnTimeoutMs: null,
      sessionTimeoutMs: null, registryPath: null, harnessHome: process.cwd(), historyPath: "unused-history", providerBaseUrl: null,
      spawnTurn: async (): Promise<never> => { throw new Error("this fixture never spawns"); },
      sink: (line: string) => { events.push(JSON.parse(line)); },
    } as unknown as ConstructorParameters<typeof ClaudeSessionDriver>[0]);
    const rig = driver as unknown as { fsm: SessionFsm; out: SessionOutputQueue; applyParse(parse: unknown, raw: string): void };
    try {
      expect(rig.fsm.transition({ kind: "session_started" })).toBeNull();
      rig.applyParse({ kind: "assistant_text", text: LAST }, "native assistant frame");
      await rig.out.flush();
      expect(rig.fsm.state).toBe("idle");
      expect(events.some((event) => event.type === "error")).toBe(false);
      expect(events.find((event) => event.type === "assistant_message")).toMatchObject({ text: LAST, turn_id: null });
    } finally { driver.dispose(); }
  });
});
