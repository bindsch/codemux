/** The claude-family run result, shared by the claude and zai adapters
 * (the same binary): the launch flags that ask for the stream, the stdout
 * fold, and processRunResult. The answer rule is lane AN1's
 * (src/answer-complete.ts); the stream reader is src/claude-stream-answer.ts. */
import type { RunContext } from "./adapters/base.js";
import { answerBlockFields, completeAnswer, withTruncationNotice } from "./answer-complete.js";
import { claudeStreamAnswer, ClaudeStreamFold } from "./claude-stream-answer.js";
import { claudeFamilyPlainResult } from "./plain-unwrap.js";
import { appendDiagnostic, claudeFamilyResult } from "./result-envelope.js";
import { malformedFrameText } from "./stream-frame-lines.js";
import { withStreamScanSurface } from "./stream-marker-scan.js";
import type { AgentId, RunRequest, RunResult } from "./types.js";
import { claudeErrorText, claudeLoginAdvice } from "./claude-login-advice.js";

/** The stderr note of a stream that ends with an assistant message after
 * its last result frame. */
export const UNCLOSED_MESSAGE_NOTE = "an assistant message follows the last result frame and no result closes it; " +
  "the message is in the answer and the run's result is the one before it";

/** The stdout fold of an ordinary (non-experiment) run: every run reads
 * the stream-json wire, because the `json` format's `result` is the final
 * message alone. */
export function claudeFamilyStdoutSink(): ClaudeStreamFold {
  return new ClaudeStreamFold();
}

/**
 * Finishes a claude-family run. The result object's `result` (the final
 * message) is replaced by the complete answer — every assistant message
 * after the prompt, a blank line between two — before the existing plain
 * unwrap or `--result-json` envelope runs, so their failure rules apply to
 * the answer unchanged. An error result keeps its own text. The envelope's
 * codemux block carries the final message alone and the length flag; a
 * length-stopped run prints one stderr line. A stream with a line that is
 * not a frame fails the run: the answer may lack a message. An assistant
 * message after a result does not fail it (src/claude-stream-answer.ts).
 */
export function claudeFamilyRunResult(
  result: RunResult,
  request: RunRequest,
  agent: AgentId,
  context: RunContext | undefined,
  model: string | undefined
): RunResult {
  const { finished, malformedLine: defect } = finishClaudeFamilyRun(result, request, agent, context, model);
  // No result frame: the stdout is not a stream, and the unwrap has ruled on it.
  if (defect === null) return finished;
  return { ...finished, success: false, exitCode: finished.exitCode === 0 ? 1 : finished.exitCode,
    stderr: appendDiagnostic(finished.stderr, `codemux: ${agent}: ${defect}, ` +
      `so this run fails even though the harness exited ${result.exitCode}`) };
}

function finishClaudeFamilyRun(
  result: RunResult,
  request: RunRequest,
  agent: AgentId,
  context: RunContext | undefined,
  model: string | undefined
): { finished: RunResult; malformedLine: string | null } {
  const bridge = context?.experimentBridge;
  // The fold shed every user (tool result) and system frame and the tool
  // inputs of assistant frames; the hermetic check scans its marker
  // evidence beside the capture (stream-marker-scan.ts). An experiment
  // run's scanSurface is the bridge's whole trace, set below.
  const captured = result.stdout;
  if (bridge) {
    if (result.exitCode === 0 && !result.stdout) throw new Error("Claude returned no experiment result envelope");
    result = { ...result, scanSurface: bridge.scanSurface() };
  }
  // An experiment run's stdout is the bridge's result object; its trace
  // holds the stream the messages ride.
  const stream = claudeStreamAnswer(bridge ? bridge.scanSurface() : result.stdout);
  const frame = stream.resultFrame;
  // The stream's defect, as text: a line that is not a frame.
  const malformedLine = frame !== null && stream.malformedLine !== null ? malformedFrameText(stream.malformedLine) : null;
  // A message after the last result is in the answer, and the harness's
  // own verdict (that result and the exit code) stands (review a34).
  if (frame !== null && stream.unclosedMessage) {
    result = { ...result, stderr: appendDiagnostic(result.stderr, `codemux: ${agent}: ${UNCLOSED_MESSAGE_NOTE}`) };
  }
  if (agent === "claude") {
    const failed = result.exitCode !== 0 || frame?.is_error === true ||
      (typeof frame?.subtype === "string" && frame.subtype.startsWith("error"));
    const advice = claudeLoginAdvice(failed, `${result.stderr}\n${frame ? claudeErrorText(frame) : ""}`, context?.sandboxLoginStoreDenied);
    if (advice !== null) result = { ...result, stderr: appendDiagnostic(result.stderr, advice) };
  }
  let fields = null;
  if (frame !== null) {
    const harnessAnswer = typeof frame.result === "string" ? frame.result : null;
    fields = answerBlockFields(stream.transcript, harnessAnswer);
    const failed = frame.is_error === true ||
      (typeof frame.subtype === "string" && frame.subtype.startsWith("error"));
    const answer = failed ? harnessAnswer : completeAnswer(stream.transcript, harnessAnswer);
    result = { ...result, stdout: JSON.stringify(answer === harnessAnswer ? frame : { ...frame, result: answer }) };
  }
  const notice = fields?.truncated === true ? stream.transcript : null;
  if (request.resultJson) {
    return { malformedLine, finished: withStreamScanSurface(withTruncationNotice(
      claudeFamilyResult(result, { ...request, model }, agent, context?.experimentRecording ?? null, fields),
      agent, notice), captured, context?.stdoutSink) };
  }
  const plain = withStreamScanSurface(
    withTruncationNotice(claudeFamilyPlainResult(result, agent), agent, notice), captured, context?.stdoutSink);
  // A plain run has no codemux block to carry the recording path, so the
  // run's stderr summary names it instead.
  return { malformedLine, finished: bridge
    ? { ...plain, stderr: appendDiagnostic(plain.stderr, `codemux: experiment MCP recording: ${bridge.recordingPath}`) }
    : plain };
}
