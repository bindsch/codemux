/** One regression test per finding of the first review of the estimated
 * cost change (2026-11-29): dated and promotional prices, snapshot
 * aliases, the failed-call rule on the envelope and in a session's
 * running total, and the `calls --sum` estimate line. */

import { describe, expect, test } from "bun:test";
import { providerHost } from "../src/call-log.js";
import { estimateCallCost, settleUnmeasuredUsage, withEnvelopeCostEstimate, type EstimableCall } from "../src/cost-estimate.js";
import { markOverflowed, overflowedFields } from "../src/usage-overflow.js";
import { AGY_SUCCESS_ENVELOPE } from "./helpers/result-envelope.js";
import { parseClaudeResultEnvelope } from "../src/result-envelope/claude.js";
import { ClaudeStreamParser } from "../src/session/claude-session.js";
import type { ResultUsageBlock, RunRequest, RunResult } from "../src/types.js";
import { callsWith, iso, MINUTE, record, storedRecord } from "./helpers/calls-records.js";
import { FLOOR_ID } from "./helpers/session-claude.js";

const UNKNOWN = { input_tokens: null, output_tokens: null, cached_input_tokens: null, total_tokens: null, cost_usd: null };
const ZEROS: ResultUsageBlock = { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, total_tokens: 0, cost_usd: 0 };
const MILLION_IN: ResultUsageBlock = { input_tokens: 1_000_000, output_tokens: 0, cached_input_tokens: 0, total_tokens: 1_000_000, cost_usd: null };

const call = (over: Partial<EstimableCall>): EstimableCall => ({
  ts: "2026-11-29T00:00:00.000Z",
  agent: "codex",
  model: "gpt-6-astra",
  model_effective: null,
  provider: "default",
  usage: MILLION_IN,
  ...over,
});

describe("round five", () => {
  test("an overflowed count is not a zero placeholder: the marked block passes through", () => {
    const overflowed = markOverflowed(
      { input_tokens: 0, output_tokens: 0, cached_input_tokens: null, total_tokens: null, cost_usd: 0 },
      ["cached_input_tokens"]
    );
    const settled = settleUnmeasuredUsage(true, overflowed);
    expect(settled).toBe(overflowed);
    expect(overflowedFields(settled)).toEqual(["cached_input_tokens"]);
  });

  test("an overflowed cost does not stop the rule: the token zeros are unknown and the cost keeps its mark", () => {
    const marked = markOverflowed(
      { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, total_tokens: 0, cost_usd: null },
      ["cost_usd"]
    );
    const settled = settleUnmeasuredUsage(true, marked);
    expect(settled).toEqual(UNKNOWN);
    expect(overflowedFields(settled)).toEqual(["cost_usd"]);
  });

  test("droid is not estimated: no sample shows its output count includes thinking tokens", () => {
    expect(estimateCallCost(call({ agent: "droid", model: "gpt-5.5" }))).toBeNull();
  });

  test("an override host named default is never the no-override provider", () => {
    expect(providerHost(null)).toBe("default");
    expect(providerHost("https://default/v1")).toBe("default.");
    expect(estimateCallCost(call({ provider: providerHost("https://default/v1") }))).toBeNull();
  });

  test("agy is estimated on its output count, which already includes thinking tokens", () => {
    // The documented sample: 657 output tokens, 616 of them thinking.
    const sample = JSON.parse(AGY_SUCCESS_ENVELOPE).usage;
    expect(sample.total_tokens).toBe(sample.input_tokens + sample.output_tokens);
    expect(sample.thinking_tokens).toBeLessThan(sample.output_tokens);
    const cost = estimateCallCost(call({ agent: "agy", model: "gemini-4-hydrogen", usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 1_000_000, total_tokens: 1_000_000, cost_usd: null } }));
    expect(cost).toBeCloseTo(7.5, 10);
  });
});

describe("dated prices", () => {
  test("a promotional price with no stated successor ends: later calls have no estimate", () => {
    // gpt-5.6-sol: $4 input "until November 30, 2026"; the page gives no regular price.
    expect(estimateCallCost(call({ model: "gpt-5.6-sol", ts: "2026-11-30T23:59:59.000Z" }))).toBeCloseTo(4, 10);
    expect(estimateCallCost(call({ model: "gpt-5.6-sol", ts: "2026-12-01T00:00:00.000Z" }))).toBeNull();
  });

  test("a timestamp with a UTC offset is compared as an instant, not as text", () => {
    const argon = { agent: "agy" as const, model: "gemini-4-argon" };
    // 02:00 at +05:00 on December 1 is 21:00 UTC on November 30: the old price ($2).
    expect(estimateCallCost(call({ ...argon, ts: "2026-12-01T02:00:00+05:00" }))).toBeCloseTo(2, 10);
    // 22:00 at -05:00 on November 30 is 03:00 UTC on December 1: the new price ($4).
    expect(estimateCallCost(call({ ...argon, ts: "2026-11-30T22:00:00-05:00" }))).toBeCloseTo(4, 10);
  });

  test("a timestamp that is no date has no estimate under a dated price", () => {
    expect(estimateCallCost(call({ agent: "agy", model: "gemini-4-argon", ts: "not a date" }))).toBeNull();
  });
});

describe("the served model and the requested alias", () => {
  test("a dated snapshot of the requested alias is priced as the alias", () => {
    // gpt-4o: $2.50 input per million; the snapshot id has no table entry.
    const cost = estimateCallCost(call({ model: "gpt-4o", model_effective: "gpt-4o-2024-08-06" }));
    expect(cost).toBeCloseTo(2.5, 10);
  });

  test("an unpriced served model that is not a snapshot of the request has no estimate", () => {
    expect(estimateCallCost(call({ model: "gpt-6-astra", model_effective: "some-other-model" }))).toBeNull();
  });

  test("an empty served model falls back to the requested one", () => {
    expect(estimateCallCost(call({ model_effective: "" }))).toBeCloseTo(10, 10);
  });
});

describe("a failed run's zero placeholders on the result and the envelope", () => {
  const request = (over: Partial<RunRequest> = {}): RunRequest =>
    ({ agent: "zai", prompt: "p", model: "glm-5.3", resultJson: true, ...over }) as RunRequest;
  const failed = (over: Partial<RunResult> = {}): RunResult =>
    ({
      success: false,
      exitCode: 1,
      stdout: `${JSON.stringify({ type: "result", result: "", usage: { input_tokens: 0 }, total_cost_usd: 0, codemux: { agent: "zai", usage: ZEROS } })}\n`,
      stderr: "",
      usage: ZEROS,
      servedModel: null,
      ...over,
    }) as RunResult;

  test("a nonzero exit with a non-error envelope reports unknown usage in codemux.usage and on the result", () => {
    const after = withEnvelopeCostEstimate(failed(), "default", request(), 0);
    const envelope = JSON.parse(after.stdout);
    expect(envelope.codemux.usage).toEqual(UNKNOWN);
    expect(after.usage).toEqual(UNKNOWN);
    // The harness's own fields are re-emitted as received.
    expect(envelope.usage).toEqual({ input_tokens: 0 });
    expect(envelope.total_cost_usd).toBe(0);
  });

  test("a top-level usage that copies the block is settled with it; a harness's own usage is not", () => {
    // The Cursor and Qwen shape: the normalized block at both places.
    const twin = failed({ stdout: `${JSON.stringify({ result: "", usage: ZEROS, codemux: { agent: "cursor", usage: ZEROS } })}\n` });
    const envelope = JSON.parse(withEnvelopeCostEstimate(twin, "default", request({ agent: "cursor" }), 0).stdout);
    expect(envelope.codemux.usage).toEqual(UNKNOWN);
    expect(envelope.usage).toEqual(UNKNOWN);
  });

  test("a plain failed run keeps its stdout and reports unknown usage", () => {
    const before = failed({ stdout: "boom\n" });
    const after = withEnvelopeCostEstimate(before, "default", request({ resultJson: false }), 0);
    expect(after.stdout).toBe("boom\n");
    expect(after.usage).toEqual(UNKNOWN);
  });

  test("a successful run's zeros stay zeros", () => {
    const before = failed({ success: true, exitCode: 0 });
    expect(withEnvelopeCostEstimate(before, "default", request(), 0)).toBe(before);
  });
});

describe("a failed session turn's zero placeholders", () => {
  test("the claude-family envelope keeps a positive cost beside zero token placeholders", () => {
    const zeros = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const parsed = parseClaudeResultEnvelope(JSON.stringify({ type: "result", is_error: true, usage: zeros, total_cost_usd: 0.12 }));
    expect(parsed?.usage).toEqual({ ...UNKNOWN, cost_usd: 0.12 });
  });

  test("the claude-family parser reports unknown usage, so the session total never adopts the zeros", () => {
    const zeros = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const feed = (event: unknown) =>
      new ClaudeStreamParser().feed(JSON.stringify(event), { expectedSessionId: FLOOR_ID })[0] as { kind: string; usage: ResultUsageBlock };
    const failedTurn = feed({ type: "result", session_id: FLOOR_ID, subtype: "error_during_execution", is_error: true, usage: zeros, total_cost_usd: 0 });
    expect(failedTurn.kind).toBe("turn_completed");
    expect(failedTurn.usage).toEqual(UNKNOWN);
    // total_cost_usd covers the whole session: a later turn that fails with
    // zero tokens still reports the 0.12 an earlier turn cost.
    const laterFailure = feed({ type: "result", session_id: FLOOR_ID, subtype: "error_during_execution", is_error: true, usage: zeros, total_cost_usd: 0.12 });
    expect(laterFailure.usage).toEqual({ ...UNKNOWN, cost_usd: 0.12 });
    const cleanTurn = feed({ type: "result", session_id: FLOOR_ID, subtype: "success", result: "OK", usage: zeros, total_cost_usd: 0 });
    expect(cleanTurn.usage.total_tokens).toBe(0);
    expect(cleanTurn.usage.cost_usd).toBe(0);
  });
});

describe("codemux calls --sum, the list-price estimate line", () => {
  const astra = { agent: "codex", model: "gpt-6-astra" };

  test("a session is estimated turn by turn: an unpriceable turn counts once as not priced, and the closing record adds nothing", async () => {
    const session = { ...astra, sessionId: "s1" };
    const { stdout } = await callsWith(
      [
        storedRecord({ ...session, ts: iso(3 * MINUTE), kind: "session_turn", input: 1_000_000, cached: 0, output: 0, total: 1_000_000 }),
        // An input-only turn cannot be priced.
        storedRecord({ ...session, ts: iso(2 * MINUTE), kind: "session_turn", input: 1_000_000 }),
        storedRecord({ ...session, ts: iso(MINUTE), kind: "session", input: 2_000_000, cached: 0, output: 0, total: 2_000_000 }),
      ],
      ["--sum"]
    );
    expect(stdout).toContain("list-price estimate $10.0000 over 1 record(s)");
    expect(stdout).toContain("; 1 more reported tokens but carry no estimate");
  });

  test("a session whose turns carry no usage has no estimate: its closing record is never priced", async () => {
    const session = { ...astra, sessionId: "s2" };
    const { stdout } = await callsWith(
      [
        storedRecord({ ...session, ts: iso(2 * MINUTE), kind: "session_turn" }),
        storedRecord({ ...session, ts: iso(MINUTE), kind: "session", input: 1_000_000, cached: 0, output: 0, total: 1_000_000 }),
      ],
      ["--sum"]
    );
    expect(stdout).not.toContain("list-price estimate");
    expect(stdout).not.toContain("carry no estimate");
  });

  test("a call with known input and output but no total counts as not priced", async () => {
    const { stdout } = await callsWith(
      [
        storedRecord({ ...astra, ts: iso(2 * MINUTE), input: 1_000_000, cached: 0, output: 0, total: 1_000_000 }),
        // Cursor's shape: counts known, total null; no model named.
        storedRecord({ ts: iso(MINUTE), agent: "cursor", input: 10, output: 10 }),
      ],
      ["--sum"]
    );
    expect(stdout).toContain("1 more reported tokens but carry no estimate");
    expect(stdout).toContain("(docs/results-and-usage.md, Estimated cost, lists the reasons)");
  });

  test("a failed call's stored zeros show no estimate and are not counted as estimated", async () => {
    const lines = [
      storedRecord({ agent: "agy", model: "gemini-4-argon", ts: iso(2 * MINUTE), exitCode: 1, input: 0, cached: 0, output: 0, total: 0 }),
      storedRecord({ ...astra, ts: iso(MINUTE), input: 1_000_000, cached: 0, output: 0, total: 1_000_000 }),
    ];
    const table = await callsWith(lines, []);
    expect(table.stdout).not.toContain("~$0.0000");
    const sum = await callsWith(lines, ["--sum"]);
    expect(sum.stdout).toContain("list-price estimate $10.0000 over 1 record(s)");
    expect(sum.stdout).not.toContain("carry no estimate");
  });

  test("a successful call that measured zero tokens and has no price counts as carrying no estimate", async () => {
    const zero = { ts: iso(MINUTE), agent: "codex", input: 0, cached: 0, output: 0, total: 0 };
    const unpriced = await callsWith([storedRecord({ ...zero, model: "no-such-model" })], ["--sum"]);
    expect(unpriced.stdout).toContain("Totals list-price estimate: none; 1 more reported tokens but carry no estimate");
    // The same usage with a price is an estimate of $0.0000 over one record.
    const priced = await callsWith([storedRecord({ ...zero, model: "gpt-6-astra" })], ["--sum"]);
    expect(priced.stdout).toContain("list-price estimate $0.0000 over 1 record(s)");
  });

  test("records that could not be priced and none that could: no figure, never $0.0000", async () => {
    const { stdout } = await callsWith([storedRecord({ ts: iso(MINUTE), agent: "cursor", input: 10, cached: 0, output: 10, total: 20 })], ["--sum"]);
    expect(stdout).toContain("Totals list-price estimate: none; 1 more reported tokens but carry no estimate");
    expect(stdout).not.toContain("$0.0000 over 0 record(s)");
    expect(stdout).not.toContain("all cost figures");
  });

  test("a droid estimate stored by 2.0.8 is neither shown nor summed", async () => {
    const line = JSON.parse(record({ ts: iso(MINUTE), agent: "droid", model: "gpt-5.5", input: 1_000_000, cached: 0, output: 0, total: 1_000_000 }));
    line.usage.cost_estimate_usd = 5;
    const table = await callsWith([JSON.stringify(line)], []);
    expect(table.stdout).not.toContain("~$");
    const sum = await callsWith([JSON.stringify(line)], ["--sum"]);
    expect(sum.stdout).not.toContain("list-price estimate");
    expect(sum.stdout).not.toContain("5.0000");
  });

  test("a line written before the field existed shows no estimate", async () => {
    const { stdout } = await callsWith([record({ ...astra, ts: iso(MINUTE), input: 1_000_000, cached: 0, output: 0, total: 1_000_000 })], []);
    expect(stdout).not.toContain("~$");
  });

  test("a total that leaves the finite range prints unknown, never Infinity, and no combined figure", async () => {
    const huge = (ts: string) => {
      const line = JSON.parse(record({ ...astra, ts, input: 1, cached: 0, output: 1, total: 2 }));
      line.usage.cost_estimate_usd = 1.7e308;
      return JSON.stringify(line);
    };
    const { stdout } = await callsWith([huge(iso(2 * MINUTE)), huge(iso(MINUTE))], ["--sum"]);
    expect(stdout).toContain("list-price estimate unknown over 2 record(s)");
    expect(stdout).not.toContain("Infinity");
    expect(stdout).not.toContain("all cost figures");
  });
});
