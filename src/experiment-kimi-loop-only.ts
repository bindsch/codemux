import { isDeepStrictEqual } from "node:util";
import { kimiObject, kimiOutputParts, kimiProjectedResult } from "./experiment-kimi-content.js";
import { ExperimentFailure, ExperimentFailureCode as Code, type ExperimentRecord } from "./experiment-records.js";
import type { JsonObject } from "./experiment-server.js";
import type { KimiNativeCall } from "./experiment-kimi-parser.js";

/**
 * The evidence of one native call in a wire log that holds no
 * `agent.message.appended` record.
 *
 * Through Kimi 2.5.2 the wire log repeated every assistant and tool message
 * as an `agent.message.appended` record after the loop events, and the
 * parser compared the two. Kimi 2.6.0 stopped writing those records (wire
 * logs of one machine: present through 2026-11-12 under 2.5.2, absent from
 * 2026-11-14 under 2.6.0; absent in 2.10.0 and 2.11.0, live 2026-12-24). The
 * loop events are then the only native record, and each call is read from
 * them:
 *
 *  - The tool message content is the loop result's `output`. The message
 *    record held the same parts (the evidence check required them equal), so
 *    nothing the model-bound projection needs is lost: it is rebuilt from the
 *    output and the result's `isError`, `durationMs` and `note`, as before.
 *  - The assistant message's raw `arguments` string is the call's `argsRaw`
 *    (Kimi 2.10.0 and newer). It must parse to the recorded `args`, except
 *    for a call Kimi itself rejected for arguments it could not parse. A log
 *    without `argsRaw` (2.6.0 through 2.9.1) has no raw string: a call Kimi
 *    ran is still held to the stdout declaration, and a call Kimi rejected
 *    fails there for lack of it.
 *
 * What is no longer checked, because the log no longer says it twice: the
 * assistant message's content, usage and message id against the step's own
 * parts and `step.end`. The stdout comparison of assistant text and calls
 * against the same steps is unchanged.
 */
export function loopOnlyCall(call: KimiNativeCall, record: ExperimentRecord): void {
  const raw = (call.item as JsonObject).argsRaw as string | undefined;
  if (raw !== undefined) {
    let input: unknown, parseError: string | null = null;
    try { input = JSON.parse(raw); } catch (error) { parseError = error instanceof Error ? error.message : String(error); }
    const rejectedMalformed = parseError !== null && call.harnessRejectedArgs === true;
    if (!rejectedMalformed && !isDeepStrictEqual(input, call.input)) {
      throw new ExperimentFailure(Code.Protocol, "Kimi tool.call argsRaw does not match its recorded args");
    }
    if (call.harnessRejectedArgs) call.nativeArguments = raw;
    if (rejectedMalformed) {
      record("native_arguments_malformed", { call_id: call.callId, name: call.qualified,
        bytes: Buffer.byteLength(raw), parse_error: parseError });
    }
  }
  if (!call.result) return;
  const content = kimiOutputParts(call.result.output);
  if (!Array.isArray(content) || content.some((part: unknown) => !kimiObject(part) ||
      (kimiObject(part)?.type === "text" && typeof kimiObject(part)?.text !== "string"))) {
    throw new ExperimentFailure(Code.Protocol, "Malformed Kimi tool.result output");
  }
  call.wireContent = content;
  const projected = kimiProjectedResult(content, call.result);
  call.content = projected.content;
  call.header = projected.header;
  record("model_tool_result", { call_id: call.callId, content: call.content, output: call.content,
    wire_content: content, source: "loop_tool_result", item: call.result });
}
