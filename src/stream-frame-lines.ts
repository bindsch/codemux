/**
 * The check for a line of a structured stream that is not a frame, shared
 * by the answer readers of the JSONL wires (claude and zai, gemini, qwen,
 * goose). The answer is rebuilt from the frames, so a frame that cannot be
 * read means the answer cannot be trusted: the reader fails the answer
 * and does not skip the line.
 *
 * The rule:
 *
 * - A frame is a line that parses as a JSON object or array.
 * - Before the first frame, a line that does not open with `{` or `[` is
 *   text the harness printed before its stream (a startup banner). It is
 *   not a frame and is ignored.
 * - Every other line that is not a frame is malformed. That covers a line
 *   that opens with `{` or `[` anywhere, and any line after the first
 *   frame.
 * - The last line, when it has no newline and is not a frame, is ignored
 *   only if it does not open with `{` or `[`: that is text the harness
 *   was cut while writing. One that opens a frame is malformed (review
 *   24): the cut frame can be the error event that follows a complete
 *   answer, so a stream that ends inside a frame is not a success.
 *
 * Blank lines are ignored.
 */

/** The 1-based number of the first malformed line, or null. */
export function malformedFrameLine(stdout: string): number | null {
  const lines = stdout.split("\n");
  let sawFrame = false;
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let value: unknown;
    try { value = JSON.parse(trimmed); } catch { value = undefined; }
    if (typeof value === "object" && value !== null) { sawFrame = true; continue; }
    const opensFrame = trimmed.startsWith("{") || trimmed.startsWith("[");
    // `split` leaves the text after the last newline as the last element.
    if (index === lines.length - 1 && !opensFrame) continue;
    if (!sawFrame && !opensFrame) continue;
    return index + 1;
  }
  return null;
}

/** The text of the failure for a malformed line. */
export function malformedFrameText(line: number): string {
  return `line ${line} of the structured output is not a JSON frame, so the answer cannot be rebuilt reliably`;
}
