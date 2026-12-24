/**
 * Review 26, the edge findings: streams the meter must not price from
 * partial counts, the flush outcome of a tool server's input, tools/call
 * results without content, frames that are not UTF-8, and token counts
 * that are not whole numbers.
 */
import { describe, expect, test } from "bun:test";
import { toolResultText } from "../src/aider-playwright.js";
import { McpLineEncodingError, McpLineFrames } from "../src/mcp-line-frames.js";
import { readResponse } from "../src/provider-meter/wire.js";
import { readOtherWire } from "../src/provider-meter/wire-other.js";
import { malformedToolResult, writeLine } from "../src/tool-loop/mcp-stdio.js";

const stream = (text: string): ReadableStream<Uint8Array> => new Response(text).body!;
const sse = (events: unknown[]): string => events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");

describe("edges 1: a stream is complete only with its final usage", () => {
  const usageMetadata = { promptTokenCount: 3, candidatesTokenCount: 1 };
  const part = { modelVersion: "g", usageMetadata, candidates: [{ index: 0, content: {} }] };
  const rows: Array<[string, unknown[], boolean]> = [
    ["gemini: a finish without usage, then the cut", [part, { modelVersion: "g", candidates: [{ index: 0, finishReason: "STOP" }] }], false],
    ["gemini: one of two candidates still open", [
      { modelVersion: "g", usageMetadata, candidates: [{ index: 0, content: {} }, { index: 1, content: {} }] },
      { modelVersion: "g", usageMetadata, candidates: [{ index: 0, finishReason: "STOP" }] }], false],
    ["gemini: the usage follows the finish", [part, { modelVersion: "g", candidates: [{ index: 0, finishReason: "STOP" }] },
      { modelVersion: "g", usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 9 } }], true],
    ["gemini: the finish states the usage", [part, { modelVersion: "g", usageMetadata, candidates: [{ index: 0, finishReason: "STOP" }] }], true],
    ["anthropic: message_stop without a message_delta usage", [
      { type: "message_start", message: { model: "m", usage: { input_tokens: 9, output_tokens: 1 } } }, { type: "message_stop" }], false],
    ["anthropic: message_delta states the usage", [
      { type: "message_start", message: { model: "m", usage: { input_tokens: 9, output_tokens: 1 } } },
      { type: "message_delta", usage: { output_tokens: 7 } }, { type: "message_stop" }], true],
  ];
  for (const [name, events, complete] of rows) {
    test(name, async () => {
      const read = await readResponse("text/event-stream", stream(sse(events)));
      expect(read.complete).toBe(complete);
      // What is not complete is reported as cut, so the meter does not price it.
      if (!complete) expect(read.cut).toBe(true);
    });
  }
});

describe("edges 2: the flush of a line to the tool server", () => {
  const errors = (flush: () => unknown): string[] => {
    const seen: string[] = [];
    writeLine({ write: () => 5, flush } as never, "line\n", (error) => seen.push(error.message));
    return seen;
  };

  test("a byte count is success, and the value of a closed sink is a failure", async () => {
    expect(errors(() => 0)).toEqual([]);
    expect(errors(() => 5)).toEqual([]);
    expect(errors(() => -1)).toEqual(["the flush returned -1"]);
    expect(errors(() => undefined)).toEqual(["the flush returned undefined"]);
    const later: string[] = [];
    writeLine({ write: () => 5, flush: () => Promise.resolve(-1) } as never, "line\n", (error) => later.push(error.message));
    await Promise.resolve();
    expect(later).toEqual(["the flush returned -1"]);
  });
});

describe("edges 3: a tools/call result without content", () => {
  test("is malformed, and never the text of an empty success", () => {
    expect(malformedToolResult({})).toBe("it holds no `content` list");
    expect(malformedToolResult({ content: "done" })).toBe("it holds no `content` list");
    expect(malformedToolResult({ content: [null] })).toBe("a content block is not an object");
    expect(malformedToolResult({ content: [{ text: "x" }] })).toBe("a content block has no type");
    expect(malformedToolResult({ content: [], isError: "no" })).toBe("its `isError` is not a boolean");
    expect(malformedToolResult({ content: [] })).toBeNull();
    expect(() => toolResultText({})).toThrow("malformed tools/call result: it holds no `content` list");
    expect(toolResultText({ content: [{ type: "text", text: "ok" }, { type: "image", data: "" }] })).toBe("ok\n[image content omitted]");
    expect(toolResultText({ content: [{ type: "text", text: "no" }], isError: true })).toBe("Error: no");
  });
});

describe("edges 4: a frame that is not UTF-8", () => {
  test("is refused, not decoded with replacement characters", () => {
    const frames = new McpLineFrames();
    const bad = Buffer.concat([Buffer.from('{"a":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}\n')]);
    expect(() => frames.push(bad)).toThrow(McpLineEncodingError);
    expect(() => new McpLineFrames().push(bad)).toThrow("a message that is not valid UTF-8");
    // A character split across two chunks is whole once its newline arrives.
    const split = new McpLineFrames();
    const whole = Buffer.from('{"a":"é"}\n');
    expect(split.push(whole.subarray(0, 7))).toEqual([]);
    expect(split.push(whole.subarray(7))).toEqual(['{"a":"é"}']);
  });
});

describe("edges 5: token counts of the Ollama and Cohere wires", () => {
  test("a fraction or a value past 2^53 is invalid usage, as on the other wires", () => {
    expect(readOtherWire({ done: true, prompt_eval_count: 3, eval_count: 4 })?.usage).toEqual({ input: 3, output: 4 });
    expect(readOtherWire({ done: true, prompt_eval_count: 0.5, eval_count: 4 })?.usage).toBe("invalid");
    expect(readOtherWire({ done: true, prompt_eval_count: 3, eval_count: 2 ** 53 })?.usage).toBe("invalid");
    expect(readOtherWire({ type: "message-end", delta: { usage: { billed_units: { input_tokens: 1.5, output_tokens: 2 } } } })?.usage).toBe("invalid");
    expect(readOtherWire({ type: "message-end", delta: { usage: { billed_units: { input_tokens: 1, output_tokens: 2 } } } })?.usage).toEqual({ input: 1, output: 2 });
  });
});
