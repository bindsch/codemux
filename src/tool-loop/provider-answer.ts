/**
 * Reads what a provider sent with HTTP 2xx and says whether it is a
 * completion. Some endpoints and gateways report a failure inside a 2xx
 * body (`{"error": {"message": "upstream failed"}}`), and some answer a
 * request that asked for no stream with an event stream. Neither is an
 * answer of the model, so the tool loop must not hand one to the harness
 * as an empty assistant message.
 */

type Json = Record<string, any>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The text of a provider's `error` member: its message, else the member itself. */
function errorText(error: unknown): string {
  if (typeof error === "string" && error !== "") return error;
  if (isRecord(error) && typeof error.message === "string" && error.message !== "") return error.message;
  return JSON.stringify(error).slice(0, 500);
}

/** Why a parsed 2xx JSON body is not a completion; null when it is one. */
export function completionFailure(body: unknown): string | null {
  if (!isRecord(body)) return "the endpoint's answer is not a completion object";
  if (body.error !== undefined && body.error !== null) return `the endpoint answered with an error: ${errorText(body.error)}`;
  if (!Array.isArray(body.choices) || !isRecord(body.choices[0]) || !isRecord(body.choices[0].message)) {
    return "the endpoint's answer carries no completion message";
  }
  // A message says something in one of three ways: text, a refusal, or
  // tool calls. One with none of them is not an answer, and neither is a
  // choice that does not say why it ended: the loop would have to invent
  // the missing part (an empty text, the reason "stop").
  const choice: Json = body.choices[0];
  const message: Json = choice.message;
  const calls = message.tool_calls;
  if (calls !== undefined && calls !== null && !Array.isArray(calls)) return "the endpoint's completion message carries tool calls that are not a list";
  if (typeof message.content !== "string" && typeof message.refusal !== "string" && !(Array.isArray(calls) && calls.length > 0)) {
    return "the endpoint's completion message carries no content, no refusal and no tool calls";
  }
  if (typeof choice.finish_reason !== "string" || choice.finish_reason === "") return "the endpoint's completion carries no finish reason";
  return null;
}

/** Whether a 2xx body is an event stream, by its media type or its first field. */
export function isEventStream(contentType: string | null, text: string): boolean {
  return (contentType ?? "").toLowerCase().includes("text/event-stream") || /^\s*(?:data|event|id|retry)?:/.test(text);
}

/**
 * Why an event-stream body failed. The loop asks for no stream, so every
 * such body is a failure; the text names the most specific cause: an
 * error event, a stream that ended without any choice, or a stream as such.
 */
export function eventStreamFailure(text: string): string {
  let event = "";
  let choices = 0;
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line === "") { event = ""; continue; }
    if (line.startsWith("event:")) { event = line.slice(6).trim(); continue; }
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "[DONE]") continue;
    let chunk: unknown;
    try { chunk = JSON.parse(data); } catch { chunk = undefined; }
    if (isRecord(chunk) && chunk.error !== undefined && chunk.error !== null) return `the endpoint's stream carried an error: ${errorText(chunk.error)}`;
    if (event === "error") return `the endpoint's stream carried an error: ${isRecord(chunk) ? errorText(chunk) : data.slice(0, 500)}`;
    if (isRecord(chunk) && Array.isArray(chunk.choices) && chunk.choices.length > 0) choices++;
  }
  if (choices === 0) return "the endpoint's stream ended without any choice";
  return "the endpoint answered with a stream to a request that asked for none";
}
