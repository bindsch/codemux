/**
 * The complete answer of an agy run (feature `run.answer-complete`).
 *
 * agy 1.5.25 puts the agent's text on the stream: a `step_update` frame of
 * step type `agent_response` carries a `text_delta` string, one increment
 * per frame (recorded live on Linux on 2026-12-07 with agy 1.5.25, print
 * mode with `--output-format=stream-json`: an ACTIVE frame with
 * `"text_delta":"OK"` and then the DONE frame with `"text_delta":"\n"`).
 * The result frame's `response` is built from the last response-bearing
 * step alone, so text the agent wrote before a later tool call is only in
 * these frames.
 *
 * Older versions (1.5.3 was read on 2026-11-10) carry no text on a step
 * frame. Their stream yields no transcript here, and the caller keeps the
 * result's response as the answer.
 */

import { AnswerCollector, completeAnswer, type AnswerTranscript } from "./answer-complete.js";

function frameEvent(line: string): Record<string, unknown> | null {
  let frame: unknown;
  try { frame = JSON.parse(line); } catch { return null; }
  return frame !== null && typeof frame === "object" && !Array.isArray(frame) ? frame as Record<string, unknown> : null;
}

/**
 * The run's terminal envelope as JSON text: the FIRST result frame's
 * `result`, with the complete answer. `{}` when the stream has no result
 * frame (the envelope reader fails that). The result frame ends a run, and
 * the recorded streams print nothing after it (tests/fixtures/live/
 * agy-session.ndjson). A later result or step frame would be output the
 * result does not cover, so the envelope is then an error one and the run
 * fails; its counts stay.
 */
export function agyTerminalEnvelope(stdout: string, transcript: AnswerTranscript | null): string {
  let result: unknown;
  for (const line of stdout.split("\n")) {
    const frame = frameEvent(line);
    if (frame === null) continue;
    if (result === undefined) {
      if (frame.event === "result") result = frame.result ?? {};
      continue;
    }
    if (frame.event !== "result" && frame.event !== "step_update") continue;
    const base = result !== null && typeof result === "object" && !Array.isArray(result) ? result as Record<string, unknown> : {};
    return JSON.stringify({ ...base, status: "ERROR",
      error: `the stream carries a ${frame.event} frame after its result frame, which must be the last one` });
  }
  return result === undefined ? "{}" : JSON.stringify(agyCompleteEnvelope(result, transcript));
}

/** Every agent text after the last user input and before the result
 * frame, one message per `agent_response` step. Null when no step frame
 * carried text. */
export function agyAnswerTranscript(stdout: string): AnswerTranscript | null {
  const collector = new AnswerCollector();
  let sawText = false;
  for (const line of stdout.split("\n")) {
    // The result frame ends the run: no step after it joins the answer.
    if (line.includes('"result"') && frameEvent(line)?.event === "result") break;
    if (!line.includes("step_update")) continue;
    let frame: unknown;
    try { frame = JSON.parse(line); } catch { continue; }
    const step = (frame as { event?: unknown; step_update?: Record<string, unknown> | null } | null);
    if (step === null || typeof step !== "object" || step.event !== "step_update") continue;
    const update = step.step_update;
    if (update === null || typeof update !== "object") continue;
    if (update.step_type === "user_input") {
      collector.userTurn();
    } else if (update.step_type === "agent_response") {
      if (typeof update.text_delta !== "string") continue;
      sawText = true;
      collector.text(update.text_delta, `${String(update.conversation_id ?? "")}:${String(update.step_index ?? "")}`);
    } else {
      // A tool step between two responses ends the open message.
      collector.close();
    }
  }
  return sawText ? collector.transcript() : null;
}

/** The result object with its `response` replaced by the complete answer.
 * A failing result, or one without a response string, is returned as is. */
export function agyCompleteEnvelope(result: unknown, transcript: AnswerTranscript | null): unknown {
  if (transcript === null || result === null || typeof result !== "object" || Array.isArray(result)) return result;
  const envelope = result as Record<string, unknown>;
  if (typeof envelope.response !== "string" || envelope.status !== "SUCCESS" || envelope.error != null) return result;
  return { ...envelope, response: completeAnswer(transcript, envelope.response) };
}
