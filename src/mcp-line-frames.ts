/**
 * Newline-delimited JSON-RPC framing, shared by codemux's MCP stdio
 * client (tool-loop/mcp-stdio.ts) and its MCP tool filter
 * (mcp-tool-filter-main.ts). It imports nothing, so the filter starts
 * from a few small files.
 */

/** The longest message either side accepts, in bytes. */
export const MAX_MCP_LINE_BYTES = 32 * 1024 * 1024;

/** A message is longer than the limit. */
export class McpLineTooLongError extends Error {
  constructor(readonly limit: number) { super(`a message is above ${limit} bytes`); }
}

/** A message is not valid UTF-8. JSON text is UTF-8: a decoder that
 * replaced the bad bytes would hand on a message whose strings differ
 * from the ones that were sent. */
export class McpLineEncodingError extends Error {
  constructor() { super("a message that is not valid UTF-8"); }
}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Splits a byte stream into messages. The limit is on the message: its
 * newline, and a carriage return before it, are framing, so a message of
 * exactly the limit is accepted. */
export class McpLineFrames {
  private buffer: Buffer = Buffer.alloc(0);
  /** Where the search for the next newline starts: the bytes before it hold none. */
  private scanned = 0;

  constructor(private readonly limit: number = MAX_MCP_LINE_BYTES) {}

  /** Whether the bytes from `start` to `end` are a message above the limit. */
  private tooLong(start: number, end: number): boolean {
    const length = end - start;
    return length - (length > 0 && this.buffer[end - 1] === 13 ? 1 : 0) > this.limit;
  }

  /** Adds bytes and returns the messages they complete, trimmed, without
   * the empty ones. Throws McpLineTooLongError for a message above the
   * limit, whether or not its newline has arrived, and
   * McpLineEncodingError for a complete message that is not UTF-8. */
  push(chunk: Uint8Array): string[] {
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    const lines: string[] = [];
    let start = 0;
    let newline: number;
    while ((newline = this.buffer.indexOf(10, Math.max(start, this.scanned))) !== -1) {
      if (this.tooLong(start, newline)) throw new McpLineTooLongError(this.limit);
      let line: string;
      try { line = UTF8.decode(this.buffer.subarray(start, newline)).trim(); } catch { throw new McpLineEncodingError(); }
      start = newline + 1;
      this.scanned = start;
      if (line !== "") lines.push(line);
    }
    // What is left is the start of a message whose newline has not arrived.
    if (start > 0) this.buffer = Buffer.from(this.buffer.subarray(start));
    this.scanned = this.buffer.length;
    if (this.tooLong(0, this.buffer.length)) throw new McpLineTooLongError(this.limit);
    return lines;
  }

  /** At the end of the input: the last message when it came without a
   * newline, trimmed, or null when nothing is left. The reader's caller
   * handles it like any other message, so it is neither dropped nor
   * passed on unjudged (review 29). Throws McpLineEncodingError. */
  end(): string | null {
    const rest = this.buffer;
    this.buffer = Buffer.alloc(0);
    this.scanned = 0;
    let line: string;
    try { line = UTF8.decode(rest).trim(); } catch { throw new McpLineEncodingError(); }
    return line === "" ? null : line;
  }
}
