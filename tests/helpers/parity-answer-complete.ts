import { expect } from "bun:test";
import { PARITY } from "../../src/parity/index.js";
import { agyResult } from "../../src/result-envelope.js";
import type { AgentId } from "../../src/types.js";
import { AGY_SUCCESS_ENVELOPE } from "./result-envelope.js";

/** The parity-refusals check of run.answer-complete. Every agent proves
 * the rule in its cited test. An agy stream without step text (before
 * 1.5.25) still yields the result's response as the answer and the final
 * message at once, which this pins. */
export function answerCompleteOutcome(agent: AgentId): { message: null; code: null; omittedMetric?: true } {
  expect(PARITY[agent]["run.answer-complete"].state).toBe("supported");
  if (agent === "agy") {
    const envelope = JSON.parse(agyResult({ stdout: AGY_SUCCESS_ENVELOPE, stderr: "", exitCode: 0, success: true },
      { agent, prompt: "parity", resultJson: true }).stdout);
    expect(envelope.codemux.final_message).toBe(envelope.response);
  }
  return { message: null, code: null };
}
