import { expect, test } from "bun:test";
import { getAdapter } from "../src/adapters/index.js";
import { enforceNonEmptyResult } from "../src/result-empty.js";
import { AIDER_ANSWER_FIELD, aiderResult } from "../src/result-envelope/aider.js";
import { RESULT_ANSWER_FIELD } from "../src/result-envelope/index.js";
import type { RunRequest, RunResult } from "../src/types.js";

// No harness is started. Live on 2026-12-10 (Aider 0.86.2, Linux, provider
// override): `run --result-json` exited 0 with reply OK and the meter's
// served model. The transcript below is that run's stdout shape.
const TRANSCRIPT = "Aider v0.86.2\nModel: openai/glm-5.3 with whole edit format\nGit repo: none\nRepo-map: disabled\n\nOK\n\nTokens: 586 sent, 2 received.\n";
const request: RunRequest = { agent: "aider", prompt: "Reply with the single word OK.", resultJson: true, model: "glm-5.3", labels: { lane: "test" } };
const usage = { input_tokens: null, output_tokens: 2, cached_input_tokens: null, total_tokens: null, cost_usd: null };
const ran = (fields: Partial<RunResult> = {}): RunResult => ({ stdout: TRANSCRIPT, stderr: "", exitCode: 0, success: true, usage, ...fields });
const parse = (result: RunResult) => JSON.parse(result.stdout) as { reply: string; usage: unknown; codemux: Record<string, unknown> };

test("aider declares a result envelope and its answer field", () => {
  expect(getAdapter("aider", { PATH: "" }).capabilities().supportsResultJson).toBe(true);
  expect(RESULT_ANSWER_FIELD.aider).toBe(AIDER_ANSWER_FIELD);
  expect(AIDER_ANSWER_FIELD).toBe("reply");
});

test("the envelope carries the history's reply, not the transcript, with the analytics usage", () => {
  const result = aiderResult(ran({ servedModel: "glm-5.3" }), request, "OK", false);
  expect(result.exitCode).toBe(0);
  expect(result.success).toBe(true);
  expect(result.stdout.endsWith("\n")).toBe(true);
  const envelope = parse(result);
  expect(envelope.reply).toBe("OK");
  expect(envelope.usage).toEqual(usage);
  expect(envelope.codemux).toMatchObject({ agent: "aider", model: "glm-5.3", served_model: "glm-5.3", labels: { lane: "test" },
    session_id: null, recording: null, failure_code: null, final_message: "OK", truncated: false, usage });
  expect(result.stdout).not.toContain("Tokens: 586 sent");
  // The empty-answer check reads the envelope's own answer field.
  expect(enforceNonEmptyResult(result, request, 0).exitCode).toBe(0);
});

test("a run without a reply in its history fails, whatever the transcript shows", () => {
  const result = aiderResult(ran(), request, "", false);
  expect(result.success).toBe(false);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("aider wrote no reply to its chat history");
  const envelope = parse(result);
  expect(envelope.reply).toBe("");
  expect(envelope.codemux).toMatchObject({ failure_code: "harness-error", final_message: null });
});

test("a failed harness keeps its exit code and marks the block; a length stop is reported", () => {
  const failed = aiderResult(ran({ exitCode: 3, success: false, stderr: "Error: aider reported a LiteLLM provider failure\n" }), request, "", false);
  expect(failed.exitCode).toBe(3);
  expect(failed.stderr).not.toContain("wrote no reply");
  expect(parse(failed).codemux.failure_code).toBe("harness-error");
  expect(parse(aiderResult(ran(), request, "partial", true)).codemux).toMatchObject({ truncated: true, final_message: "partial" });
});

test("usage that Aider did not report stays null in the envelope", () => {
  const envelope = parse(aiderResult(ran({ usage: undefined }), request, "OK", false));
  expect(envelope.usage).toEqual({ input_tokens: null, output_tokens: null, cached_input_tokens: null, total_tokens: null, cost_usd: null });
  expect(envelope.codemux.served_model).toBeNull();
});
