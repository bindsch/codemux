/** OpenHands 1.16.0 prints `Agent is working` and `Agent finished` around
 * the conversation of every headless run, the first of them after the
 * user's MessageEvent. The stream reader took that line for a malformed
 * frame and failed every `--result-json` run ("line 6 of the structured
 * output is not a JSON frame", seen live on 2026-12-23 on the override
 * route and on the harness's own settings). The fixture is the stream of
 * one such run, with the home path replaced. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openhandsMalformedLine, parseOpenhandsResultEnvelope } from "../src/result-envelope/openhands.js";

const stream = readFileSync(join(import.meta.dir, "fixtures/openhands-1.16.0-headless-stream.txt"), "utf8");

test("the recorded headless stream holds the two status lines between its frames", () => {
  const lines = stream.split("\n");
  expect(lines[5]).toBe("Agent is working");
  expect(lines[7]).toBe("Agent finished");
  expect(JSON.parse(lines[4]!).source).toBe("user");
  expect(JSON.parse(lines[6]!).source).toBe("agent");
});

test("the recorded headless stream is read without an error, and its answer is the agent's message", () => {
  expect(openhandsMalformedLine(stream)).toBeNull();
  const parsed = parseOpenhandsResultEnvelope(stream)!;
  expect(parsed.errorText).toBeNull();
  expect(parsed.answer).toEndWith("OK");
});

test("any other text between two frames still fails the answer", () => {
  const frame = (source: string) => JSON.stringify({ kind: "MessageEvent", source, llm_message: { content: [{ type: "text", text: "x" }] } });
  expect(openhandsMalformedLine(`${frame("user")}\nAgent is working\n${frame("agent")}\nAgent finished\nGoodbye!\n`)).toBeNull();
  expect(openhandsMalformedLine(`${frame("user")}\nAgent is working hard\n${frame("agent")}\n`)).toBe(2);
  expect(openhandsMalformedLine(`${frame("user")}\nTraceback (most recent call last):\n${frame("agent")}\n`)).toBe(2);
  expect(openhandsMalformedLine(`${frame("user")}\n{"kind": "MessageEv\n${frame("agent")}\n`)).toBe(2);
});
