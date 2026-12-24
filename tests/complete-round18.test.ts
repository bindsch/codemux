/** Review round 18: a tool input given at its block start, and a reported
 * charge without token counts. */
import { afterEach, describe, expect, test } from "bun:test";
import { AnthropicStreamTranslator, fromAnthropicAnswer } from "../src/complete/anthropic-response.js";
import { forwardCompletion } from "../src/complete/forward.js";
import { ResponseAccounting } from "../src/complete/response-accounting.js";
import { ANTHROPIC_ANSWER, ANTHROPIC_STREAM, OPENAI_ANSWER, governorFor, json, ledgerScratch, sse, upstreamFor } from "./helpers/complete-fakes.js";

type Json = Record<string, unknown>;
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
const openrouter = () => upstreamFor({ baseUrl: "http://127.0.0.1:1/v1" } as Parameters<typeof upstreamFor>[0], "openai", "openrouter");

/** The `function.arguments` a client assembles for tool call 0. */
function streamedArguments(input: Json, fragments: string[]): string {
  const translator = new AnthropicStreamTranslator(1, false);
  const events: Json[] = [
    ANTHROPIC_STREAM[0]!,
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "read_mail", input } },
    ...fragments.map((partial_json) => ({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json } })),
    { type: "content_block_stop", index: 0 },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } },
    { type: "message_stop" },
  ];
  let text = "";
  for (const event of events) {
    for (const chunk of translator.translate(event)) {
      const delta = (chunk["choices"] as Json[])[0]?.["delta"] as Json | undefined;
      for (const call of (delta?.["tool_calls"] ?? []) as Json[]) {
        expect(call["index"]).toBe(0);
        text += String((call["function"] as Json)["arguments"] ?? "");
      }
    }
  }
  return text;
}

function wholeArguments(input: Json): string {
  const answer = { ...ANTHROPIC_ANSWER, content: [{ type: "tool_use", id: "toolu_1", name: "read_mail", input }] };
  const message = ((fromAnthropicAnswer(answer, 1).body["choices"] as Json[])[0]!)["message"] as Json;
  return String(((message["tool_calls"] as Json[])[0]!["function"] as Json)["arguments"]);
}

describe("a tool input supplied at content_block_start", () => {
  test("is kept when no argument fragment follows, as in the whole answer", () => {
    const input = { key: "example", nested: { n: [1, 2] } };
    expect(streamedArguments(input, [])).toBe(JSON.stringify(input));
    expect(streamedArguments(input, [])).toBe(wholeArguments(input));
  });
  test("is kept when only empty fragments follow", () => {
    expect(streamedArguments({ key: "example" }, ["", ""])).toBe("{\"key\":\"example\"}");
  });
  test("is replaced by non-empty fragments, never joined with them", () => {
    expect(streamedArguments({ key: "example" }, ["{\"folder\":", "\"inbox\"}"])).toBe("{\"folder\":\"inbox\"}");
  });
  test("an empty input without fragments is still {}", () => {
    expect(streamedArguments({}, [])).toBe("{}");
    expect(wholeArguments({})).toBe("{}");
  });
});

async function forward(response: Response, stream: boolean) {
  const scratch = ledgerScratch();
  cleanups.push(scratch.cleanup);
  const governor = governorFor(scratch.environment);
  let body = "";
  await forwardCompletion({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }], stream }, {
    upstream: openrouter(), governor, timeoutMs: 5000, shutdown: new AbortController().signal,
    fetchImpl: (async () => response) as unknown as typeof fetch,
  }, {
    closed: new AbortController().signal, send(_code, _type, text) { body = text; },
    begin() {}, write(text) { body += text; }, end() {},
  });
  return { body, governor, records: scratch.records() };
}

describe("a reported charge without token counts", () => {
  const chunk = { choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: "stop" }] };

  for (const stream of [false, true]) {
    test(`makes the cost of a ${stream ? "stream" : "whole answer"} known`, async () => {
      const usage = { cost: 0.01 };
      const run = await forward(stream ? sse([chunk, { choices: [], usage }], { done: true }) : json({ ...OPENAI_ANSWER, usage }), stream);
      expect(run.governor.stopReason).toBeNull();
      expect(run.governor.capReached()).toBeNull();
      expect(run.governor.spentUsd).toBe(0.01);
      expect(run.records).toHaveLength(1);
      expect(run.records[0]).toMatchObject({
        cost_source: "billed", usage: { input_tokens: null, output_tokens: null, total_tokens: null, cost_usd: 0.01 },
      });
    });
  }
  test("also with partial counts beside it, but not on an incomplete response", () => {
    const accounting = new ResponseAccounting(openrouter());
    accounting.observe({ usage: { prompt_tokens: 10, cost: 0.01 } });
    expect(accounting.settlement("stop").costKnown).toBe(true);
    expect(accounting.settlement("stop", false).costKnown).toBe(false);
  });
  test("a stream cut before [DONE] still stops at unknown cost and counts the charge", async () => {
    const run = await forward(sse([chunk, { choices: [], usage: { cost: 0.01 } }]), true);
    expect(run.governor.stopReason).toBe("cost_unknown");
    expect(run.governor.spentUsd).toBe(0.01);
  });
  test("a later usage event without the charge, or malformed evidence, leaves the cost unknown", async () => {
    for (const events of [
      [{ choices: [], usage: { cost: 0.01 } }, { choices: [], usage: {} }],
      [{ choices: [], usage: { cost: 0.01 } }, { choices: [], usage: OPENAI_ANSWER.usage }],
      [{ choices: [], usage: { cost: 0.01, prompt_tokens: -1 } }],
      [{ choices: [], usage: { cost: -0.01 } }],
      [{ choices: [], usage: [] }, { choices: [], usage: { cost: 0.01 } }],
    ]) {
      const run = await forward(sse([chunk, ...events], { done: true }), true);
      expect(run.governor.stopReason).toBe("cost_unknown");
    }
  });
});
