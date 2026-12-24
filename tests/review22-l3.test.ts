/** Regression tests for the round-22 findings on the Gemini session store,
 * the JSONL result parsers, the release gate's token check, and the
 * session usage fold. Each finding's test fails on the source before its
 * fix; the Cline delta test pins the field list that fix made explicit. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyResultEnvelope } from "../scripts/live-gate/probes.js";
import { markHarnessEstimate } from "../src/cost-source.js";
import { copilotStreamFailure, parseCopilotResultEnvelope } from "../src/result-envelope/copilot.js";
import { cursorResult, cursorStreamFailure, parseCursorResultEnvelope } from "../src/result-envelope/cursor.js";
import { parseDroidResultEnvelope } from "../src/result-envelope/droid.js";
import { openhandsMalformedLine, parseOpenhandsResultEnvelope } from "../src/result-envelope/openhands.js";
import { parsePiResultEnvelope, piResult } from "../src/result-envelope/pi.js";
import { clineTurnUsage } from "../src/session/cline-usage.js";
import { parseCursorSessionTurn } from "../src/session/cursor-session.js";
import { findGeminiSessionFile } from "../src/session/gemini-rebind.js";
import { geminiLoadRefusal, geminiSessionFiles } from "../src/session/gemini-store-guard.js";
import { parsePiSessionTurn } from "../src/session/pi-session.js";
import { addTurnUsage, addUsage } from "../src/session/usage.js";
import type { ResultUsageBlock, RunRequest, RunResult } from "../src/types.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review22-l3-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ID = "724123b3-6757-4db8-a65b-b2b489eab597";
const OTHER = "724123b3-0000-4000-8000-000000000000";
const META = { sessionId: ID, projectHash: "h", kind: "main" };
const CONTEXT = { id: "ctx", type: "user", content: [{ text: "<session_context>\nsetup" }] };
/** What a `session/load` of Gemini CLI 0.60.0 appends for its new recording. */
const LOAD_RECORDS = [META, { $set: { messages: [CONTEXT] } }];
const TRANSCRIPT = [...LOAD_RECORDS,
  { id: "u1", type: "user", content: [{ text: "Remember the word PELICAN." }] },
  { id: "g1", type: "gemini", content: "OK" }];
const jsonl = (records: unknown[]) => `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
const FIRST = "session-2026-12-11T13-26-724123b3.jsonl";
const LATER = "session-2026-12-11T13-29-724123b3.jsonl";

function store(files: Record<string, unknown[] | string>, settings?: unknown) {
  const dir = mkdtempSync(join(root, "s-"));
  const brand = join(dir, ".gemini"), cwd = join(dir, "work"), chats = join(brand, "tmp", "work", "chats");
  mkdirSync(chats, { recursive: true });
  mkdirSync(cwd);
  writeFileSync(join(brand, "projects.json"), JSON.stringify({ projects: { [cwd]: "work" } }));
  if (settings !== undefined) writeFileSync(join(brand, "settings.json"), JSON.stringify(settings));
  for (const [name, records] of Object.entries(files)) writeFileSync(join(chats, name), typeof records === "string" ? records : jsonl(records));
  return { brand, cwd, chats };
}

describe("the Gemini session store", () => {
  test("E6: the transcript is found beside the file a load left with the same session id", () => {
    const s = store({ [FIRST]: TRANSCRIPT, [LATER]: LOAD_RECORDS });
    expect(findGeminiSessionFile(s.brand, ID)).toBe(join(s.chats, FIRST));
    // Several such files, one per load.
    const many = store({ [FIRST]: TRANSCRIPT, [LATER]: LOAD_RECORDS, "session-2026-12-11T13-31-724123b3.jsonl": [...LOAD_RECORDS, ...LOAD_RECORDS] });
    expect(findGeminiSessionFile(many.brand, ID)).toBe(join(many.chats, FIRST));
    // Two files with messages Gemini would resume: no single transcript.
    const two = store({ [FIRST]: TRANSCRIPT, [LATER]: TRANSCRIPT });
    expect(findGeminiSessionFile(two.brand, ID)).toBeNull();
    // A session whose one file holds no resumable message is still its one file.
    const only = store({ [LATER]: LOAD_RECORDS });
    expect(findGeminiSessionFile(only.brand, ID)).toBe(join(only.chats, LATER));
    // Files with the id and no transcript among them: nothing to move.
    const none = store({ [FIRST]: LOAD_RECORDS, [LATER]: LOAD_RECORDS });
    expect(findGeminiSessionFile(none.brand, ID)).toBeNull();
  });

  test("E7: a file of another session with the same eight characters refuses the start while cleanup is on", () => {
    const broken = [{ ...META, sessionId: OTHER }, { $set: { messages: [CONTEXT] } }];
    const healthy = [{ ...META, sessionId: OTHER }, TRANSCRIPT[2]];
    for (const [name, records] of [[LATER, broken], [LATER, healthy], [LATER, "not json\n"], ["session-2026-12-11T13-29-724123b3.json", "{}"]] as const) {
      const s = store({ [FIRST]: TRANSCRIPT, [name]: records as unknown[] | string });
      expect(geminiSessionFiles(s.brand, s.cwd, ID)).toEqual({ chats: s.chats, transcripts: [FIRST], empty: [], others: [name] });
      const reason = geminiLoadRefusal(s.brand, s.cwd, ID)!;
      expect(reason).toContain(`could delete the history of session ${ID}`);
      expect(reason).toContain(name);
      expect(reason).toContain("general.sessionRetention.enabled");
      const off = store({ [FIRST]: TRANSCRIPT, [name]: records as unknown[] | string }, { general: { sessionRetention: { enabled: false } } });
      expect(geminiLoadRefusal(off.brand, off.cwd, ID)).toBeNull();
    }
    // Another prefix is no risk.
    const apart = store({ [FIRST]: TRANSCRIPT, "session-2026-12-11T13-29-1646667d.jsonl": broken });
    expect(geminiLoadRefusal(apart.brand, apart.cwd, ID)).toBeNull();
  });
});

const request = { agent: "cursor", prompt: "p", resultJson: true } as unknown as RunRequest;
const run = (stdout: string): RunResult => ({ stdout, stderr: "", exitCode: 0, success: true } as unknown as RunResult);
const lines = (...frames: (object | string)[]) => `${frames.map((frame) => typeof frame === "string" ? frame : JSON.stringify(frame)).join("\n")}\n`;
/** `frame` with its closing brace cut: a corrupted line. */
const cut = (frame: object) => JSON.stringify(frame).slice(0, -1);

describe("E13: a line that is not a frame fails the answer", () => {
  test("cursor", () => {
    const lost = { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Lost." }] } };
    const tail = [{ type: "tool_call" }, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } },
      { type: "result", subtype: "success", is_error: false, result: "Done.", session_id: "s" }];
    const parsed = parseCursorResultEnvelope(lines(cut(lost), ...tail))!;
    expect(parsed.malformedLine).toBe(1);
    expect(cursorStreamFailure(parsed)).toContain("line 1 of the structured output is not a JSON frame");
    const result = cursorResult(run(lines(cut(lost), ...tail)), request);
    expect(result.success).toBe(false);
    expect(result.exitCode).toBe(1);
    const turn = parseCursorSessionTurn(lines(cut(lost), ...tail), { sessionId: "s" });
    expect(turn.failed).toBe(true);
    expect(turn.failureReason).toContain("not a JSON frame");
    // Text before the first frame and a cut last line that opens no frame are not frames and not errors.
    const clean = parseCursorResultEnvelope(`starting\n${lines(lost, ...tail)}Goodby`)!;
    expect(clean.malformedLine).toBeNull();
    // A stream that ends inside a frame is malformed (review 24).
    expect(parseCursorResultEnvelope(`starting\n${lines(lost, ...tail)}{"type":"cut`)!.malformedLine).not.toBeNull();
    expect(cursorStreamFailure(clean)).toBeNull();
  });

  test("droid", () => {
    const lost = { type: "message", role: "assistant", id: "a", text: "Lost." };
    const tail = [{ type: "tool_call" }, { type: "message", role: "assistant", id: "b", text: "Done." },
      { type: "completion", finalText: "Done.", session_id: "s", usage: {} }];
    const parsed = parseDroidResultEnvelope(lines({ type: "system", subtype: "init" }, cut(lost), ...tail))!;
    expect(parsed.isError).toBe(true);
    expect(parsed.errorMessage).toContain("line 2 of the structured output is not a JSON frame");
    expect(parseDroidResultEnvelope(lines({ type: "system", subtype: "init" }, lost, ...tail))!.isError).toBe(false);
  });

  test("copilot", () => {
    const lost = { type: "assistant.message", data: { content: "Lost." } };
    const tail = [{ type: "assistant.message", data: { content: "Done." } }, { type: "result", sessionId: "s", exitCode: 0 }];
    const parsed = parseCopilotResultEnvelope(lines({ type: "user.message", data: { content: "p" } }, cut(lost), ...tail))!;
    expect(copilotStreamFailure(parsed)).toContain("line 2 of the structured output is not a JSON frame");
    expect(copilotStreamFailure(parseCopilotResultEnvelope(lines({ type: "user.message", data: { content: "p" } }, lost, ...tail))!)).toBeNull();
  });

  test("pi", () => {
    const message = (text: string) => ({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } });
    const stdout = lines({ type: "session", id: "s" }, cut(message("Lost.")), message("Done."));
    expect(parsePiResultEnvelope(stdout)!.malformedLine).toBe(2);
    const result = piResult(run(stdout), { ...request, agent: "pi" } as RunRequest);
    expect(result.success).toBe(false);
    expect(result.stderr).toContain("line 2 of the structured output is not a JSON frame");
    expect(parsePiSessionTurn(stdout, { knownSessionId: null }).errorText).toContain("not a JSON frame");
    expect(piResult(run(lines({ type: "session", id: "s" }, message("Lost."), message("Done."))), { ...request, agent: "pi" } as RunRequest).success).toBe(true);
  });

  test("openhands, whose stream ends in plain text", () => {
    const agent = (text: string) => ({ kind: "MessageEvent", source: "agent", llm_message: { content: [{ type: "text", text }] } });
    const exit = "Goodbye!\nConversation ID: 0123456789abcdef0123456789abcdef\nHint: run openhands --resume x to resume this conversation.\n";
    const parsed = parseOpenhandsResultEnvelope(`${lines(cut(agent("Lost.")), agent("Done."))}${exit}`)!;
    expect(parsed.errorText).toContain("line 1 of the structured output is not a JSON frame");
    // The exit text after the last event is not an error; text between two events is.
    expect(parseOpenhandsResultEnvelope(`${lines(agent("Lost."), agent("Done."))}${exit}`)!.errorText).toBeNull();
    expect(openhandsMalformedLine(`${lines(agent("a"))}noise\n${lines(agent("b"))}${exit}`)).toBe(2);
    expect(openhandsMalformedLine(`banner\n${lines(agent("a"))}${exit}`)).toBeNull();
  });
});

describe("E14: usage and model cover the same exchange as the answer", () => {
  test("cursor restarts the model_call sum at a user frame", () => {
    const turn = (text: string, input: number) => [
      { type: "user", message: { role: "user", content: [{ type: "text", text: "p" }] } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } },
      { type: "usage", subtype: "model_call", usage: { inputTokens: input, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } },
      { type: "result", subtype: "success", is_error: false, result: text, session_id: "s" }];
    const parsed = parseCursorResultEnvelope(lines(...turn("First.", 100), ...turn("Second.", 10)))!;
    expect(parsed.answer).toBe("Second.");
    expect(parsed.usage).toMatchObject({ input_tokens: 10, output_tokens: 2, total_tokens: 12 });
  });

  test("pi restarts usage and models at a user message", () => {
    const user = { type: "message_end", message: { role: "user", content: [{ type: "text", text: "p" }] } };
    const reply = (text: string, model: string, input: number) => ({ type: "message_end", message: { role: "assistant", model,
      content: [{ type: "text", text }], stopReason: "stop", usage: { input, output: 2, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } } } });
    const parsed = parsePiResultEnvelope(lines(user, reply("First.", "model-a", 100), user, reply("Second.", "model-b", 10)))!;
    expect(parsed.answer).toBe("Second.");
    expect(parsed.usage).toMatchObject({ input_tokens: 10, output_tokens: 2, total_tokens: 12, cost_usd: 0.01 });
    expect(parsed.servedModel).toBe("model-b");
    // Within one exchange every message still counts, and two models are still no single served model.
    const one = parsePiResultEnvelope(lines(user, reply("A.", "model-a", 100), reply("B.", "model-b", 10)))!;
    expect(one.usage.input_tokens).toBe(110);
    expect(one.servedModel).toBeNull();
  });
});

test("E15: the gate refuses a token count that is not a safe integer", () => {
  const usage = { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0, total_tokens: 2, cost_usd: null };
  const envelope = (block: object) => `${JSON.stringify({ result: "OK\n", codemux: { agent: "claude", model: null, served_model: null,
    labels: null, usage: block, session_id: null, recording: null, failure_code: null } })}\n`;
  expect(verifyResultEnvelope(envelope(usage), "claude")).toBeNull();
  for (const key of ["input_tokens", "output_tokens", "cached_input_tokens", "total_tokens"]) {
    expect(verifyResultEnvelope(envelope({ ...usage, [key]: 1e20 }), "claude"))
      .toContain(`codemux.usage.${key} must be a non-negative safe integer or null`);
  }
  expect(verifyResultEnvelope(envelope({ ...usage, total_tokens: Number.MAX_SAFE_INTEGER }), "claude")).toBeNull();
});

describe("K1: the session fold keeps the harness's statement about its cost", () => {
  const block = (cost: number | null, estimate = false): ResultUsageBlock => {
    const usage: ResultUsageBlock = { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0, total_tokens: 2, cost_usd: cost };
    if (estimate) markHarnessEstimate(usage);
    return usage;
  };
  const none: ResultUsageBlock = { input_tokens: null, output_tokens: null, cached_input_tokens: null, total_tokens: null, cost_usd: null };

  test("a sum with one estimated part is an estimate, and a null cost carries no statement", () => {
    const closing = addUsage(addUsage(none, block(0.02, true)), block(0.03));
    expect(closing.cost_usd).toBeCloseTo(0.05);
    expect(closing.cost_source).toBe("harness-estimate");
    expect(JSON.parse(JSON.stringify(closing)).cost_source).toBe("harness-estimate");
    expect("cost_source" in addUsage(block(0.02), block(0.03))).toBe(false);
    expect("cost_source" in addUsage(none, block(null, true))).toBe(false);
  });

  test("an adopted figure keeps the statement of the block it came from", () => {
    expect(addTurnUsage(block(0.02), block(0.05, true)).cost_source).toBe("harness-estimate");
    expect("cost_source" in addTurnUsage(block(0.02, true), block(0.05))).toBe(false);
    expect(addTurnUsage(block(0.02, true), block(null)).cost_source).toBe("harness-estimate");
  });

  test("the Cline delta reads the numeric fields only", () => {
    const delta = clineTurnUsage(block(0.02, true), { ...block(0.05, true), input_tokens: 4 });
    expect(delta).toEqual({ input_tokens: 3, output_tokens: 0, cached_input_tokens: 0, total_tokens: 0, cost_usd: expect.closeTo(0.03) });
  });
});
