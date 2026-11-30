import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { appendCallRecord, CALL_LOG_ENV } from "../src/call-log.js";
import {
  estimateCallCost,
  settleUnmeasuredUsage,
  recordCostEstimate,
  settledLedgerUsage,
  type EstimableCall,
} from "../src/cost-estimate.js";
import { parseClaudeResultEnvelope } from "../src/result-envelope/claude.js";
import type { ResultUsageBlock } from "../src/types.js";
import { BASE_RECORD, tempEnv } from "./helpers/call-log.js";
import { callsWith, iso, MINUTE, storedRecord } from "./helpers/calls-records.js";

const usage = (input: number | null, cached: number | null, output: number | null, cost: number | null = null): ResultUsageBlock => ({
  input_tokens: input,
  cached_input_tokens: cached,
  output_tokens: output,
  total_tokens: input === null || output === null ? null : input + (cached ?? 0) + output,
  cost_usd: cost,
});

const call = (over: Partial<EstimableCall>): EstimableCall => ({
  ts: "2026-11-29T00:00:00.000Z",
  agent: "codex",
  model: "gpt-6-astra",
  model_effective: null,
  provider: "default",
  usage: usage(1_000_000, 1_000_000, 1_000_000),
  ...over,
});

describe("estimateCallCost", () => {
  test("prices uncached input, cached input and output at the model's list price", () => {
    // gpt-6-astra: $10 input, $1 cached input, $50 output per million.
    expect(estimateCallCost(call({}))).toBeCloseTo(61, 10);
  });

  test("the served model prices the call when the harness named one", () => {
    // gpt-6-luna: $0.10 + $0.01 + $0.50.
    expect(estimateCallCost(call({ model_effective: "gpt-6-luna" }))).toBeCloseTo(0.61, 10);
  });

  test("a dated price changes on its day", () => {
    const argon = { agent: "agy" as const, model: "gemini-4-argon" };
    // $2 + $0.10 + $10 through November 30, 2026; doubled from December 1.
    expect(estimateCallCost(call({ ...argon, ts: "2026-11-30T23:59:59.999Z" }))).toBeCloseTo(12.1, 10);
    expect(estimateCallCost(call({ ...argon, ts: "2026-12-01T00:00:00.000Z" }))).toBeCloseTo(24.2, 10);
  });

  test("a model from the complete table is priced at its short-context price", () => {
    // claude-haiku-5-5 has a long-context tier above 100,000 prompt tokens;
    // a record sums many requests, so the tier is never applied.
    const cost = estimateCallCost(call({ model: "anthropic/claude-haiku-5-5", usage: usage(1_000_000, 0, 0) }));
    expect(cost).toBeCloseTo(0.1, 10);
  });

  test.each([
    ["a reported cost, even zero", call({ usage: usage(10, 0, 10, 0) })],
    ["claude, which reports its own figure", call({ agent: "claude", model: "claude-opus-5-5" })],
    ["zai, which reports its own figure", call({ agent: "zai", model: "claude-opus-5-5" })],
    ["a complete record", call({ agent: null })],
    ["a provider override", call({ provider: "127.0.0.1:8011" })],
    ["no model named", call({ model: null })],
    ["a model with no table entry", call({ model: "gpt-oss-120b" })],
    ["an inherited property name as the model", call({ model: "__proto__" })],
    ["an unreported input count", call({ usage: usage(null, 0, 10) })],
    ["an unreported output count", call({ usage: usage(10, 0, null) })],
    ["an unreported cached count, which is not zero cached tokens", call({ usage: usage(1_000_000, null, 0) })],
    ["a null total, which marks a sum with a part missing", call({ usage: { ...usage(1_000_000, 0, 0), total_tokens: null } })],
    ["gemini, whose output count leaves out billed thinking tokens", call({ agent: "gemini", model: "gemini-3.8-flash" })],
    ["copilot, which sums the tokens of every model a run used", call({ agent: "copilot" })],
    ["qwen, whose wire never yields a cached or total count", call({ agent: "qwen", model: "gpt-5.2" })],
    ["pi, where a null cost can mean several models", call({ agent: "pi" })],
    ["opencode, which reports a cost when it has one", call({ agent: "opencode" })],
    ["a session's closing record", call({ kind: "session" })],
  ])("no estimate for %s", (_name, value) => {
    expect(estimateCallCost(value)).toBeNull();
  });
});

describe("recordCostEstimate", () => {
  test("shows the stored estimate", () => {
    expect(recordCostEstimate(call({ usage: { ...usage(1_000_000, 0, 0), cost_estimate_usd: 3 } }))).toBe(3);
  });

  test("a line without the field, or with a stored null, shows none: nothing is recalculated on read", () => {
    expect(recordCostEstimate(call({ usage: usage(1_000_000, 0, 0) }))).toBeNull();
    expect(recordCostEstimate(call({ usage: { ...usage(1_000_000, 0, 0), cost_estimate_usd: null } }))).toBeNull();
  });

  test("an agent that is no longer estimated shows no stored estimate", () => {
    expect(recordCostEstimate(call({ agent: "droid", usage: { ...usage(1_000_000, 0, 0), cost_estimate_usd: 3 } }))).toBeNull();
  });

  test("a reported cost has no estimate, whatever is stored", () => {
    expect(recordCostEstimate(call({ usage: { ...usage(10, 0, 10, 0.5), cost_estimate_usd: 3 } }))).toBeNull();
  });
});

describe("a failed call's zero usage", () => {
  const unknown = { input_tokens: null, output_tokens: null, cached_input_tokens: null, total_tokens: null, cost_usd: null };

  test("all zeros on a failed call is unknown usage", () => {
    expect(settleUnmeasuredUsage(true, usage(0, 0, 0, 0))).toEqual(unknown);
  });

  test("zero tokens beside a positive cost: the tokens are unknown, the cost is kept", () => {
    // The zai-session-a.ndjson shape: an error result of zero counters
    // that still carries the session's cumulative cost.
    expect(settleUnmeasuredUsage(true, usage(0, 0, 0, 0.01))).toEqual({ ...unknown, cost_usd: 0.01 });
  });

  test("a partly reported set of zeros is unknown too", () => {
    expect(settleUnmeasuredUsage(true, { ...usage(0, null, 0), total_tokens: null })).toEqual(unknown);
  });

  test.each([
    ["a successful call", false, usage(0, 0, 0, 0)],
    ["a failed call that reported tokens", true, usage(5, 0, 0, 0)],
    ["a failed call that reported nothing", true, usage(null, null, null)],
  ])("%s keeps its usage", (_name, failed, value) => {
    expect(settleUnmeasuredUsage(failed, value)).toBe(value);
  });

  test("a session's closing record of zero tokens is unknown whatever its exit code", () => {
    // An agy session whose only turn failed closes cleanly with the
    // failed turn's zeros summed into its total.
    const closing = { ...call({ agent: "agy", model: "gemini-4-argon", usage: usage(0, 0, 0) }), kind: "session", exit_code: 0, finish: "stdin-close" };
    const settled = settledLedgerUsage(closing);
    expect(settled.total_tokens).toBeNull();
    expect("cost_estimate_usd" in settled).toBe(false);
  });

  test("a failed call's zeros are never priced as a $0 call", () => {
    const failed = { ...call({ agent: "agy", model: "gemini-4-argon", usage: usage(0, 0, 0) }), kind: "run", exit_code: 1, finish: null };
    expect(estimateCallCost(failed)).toBeNull();
    expect(estimateCallCost({ ...failed, exit_code: 0 })).toBe(0);
  });

  test("the ledger stores unknown usage for a nonzero exit with zero placeholders", () => {
    const settled = settledLedgerUsage({ ...call({ agent: "zai", usage: usage(0, 0, 0, 0) }), exit_code: 1, finish: null });
    expect(settled.input_tokens).toBeNull();
    expect(settled.total_tokens).toBeNull();
    expect(settled.cost_usd).toBeNull();
  });

  test("a failed session turn (no exit code, finish failed) is settled the same way", () => {
    const settled = settledLedgerUsage({ ...call({ usage: usage(0, 0, 0, 0) }), exit_code: null, finish: "failed" });
    expect(settled.cost_usd).toBeNull();
  });

  test("a successful zero stays zero", () => {
    const settled = settledLedgerUsage({ ...call({ agent: "opencode", usage: usage(0, 0, 0, 0) }), exit_code: 0, finish: null });
    expect(settled.cost_usd).toBe(0);
    expect("cost_estimate_usd" in settled).toBe(false);
  });

  test("the claude-family envelope reports unknown usage for an error result of zeros", () => {
    const zeros = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const failed = parseClaudeResultEnvelope(JSON.stringify({ type: "result", is_error: true, usage: zeros, total_cost_usd: 0 }));
    expect(failed?.usage).toEqual({ input_tokens: null, output_tokens: null, cached_input_tokens: null, total_tokens: null, cost_usd: null });
    const succeeded = parseClaudeResultEnvelope(JSON.stringify({ type: "result", result: "OK", usage: zeros, total_cost_usd: 0 }));
    expect(succeeded?.usage.cost_usd).toBe(0);
    expect(succeeded?.usage.total_tokens).toBe(0);
  });
});

describe("the ledger writer", () => {
  const written = (over: Parameters<typeof appendCallRecord>[0]): Record<string, any> => {
    const { env, dir, cleanup } = tempEnv();
    try {
      const path = join(dir, "calls.jsonl");
      appendCallRecord(over, { ...env, [CALL_LOG_ENV]: path });
      return JSON.parse(readFileSync(path, "utf8").trim());
    } finally {
      cleanup();
    }
  };

  test("stores the estimate beside a null cost and claims no cost source", () => {
    const line = written({ ...BASE_RECORD, agent: "codex", model: "gpt-6-astra", provider: "default", exit_code: 0, usage: usage(1_000_000, 0, 0) });
    expect(line.usage.cost_usd).toBeNull();
    expect(line.usage.cost_estimate_usd).toBeCloseTo(10, 10);
    expect(line.cost_source).toBeNull();
  });

  test("stores no estimate field when the call cannot be priced", () => {
    const line = written({ ...BASE_RECORD, agent: "cursor", model: null, provider: "default", exit_code: 0, usage: usage(10, 0, 10) });
    expect("cost_estimate_usd" in line.usage).toBe(false);
  });

  test("an estimate the caller passed in is never kept", () => {
    const passed = { ...usage(10, 0, 10), cost_estimate_usd: 7 };
    const unpriced = written({ ...BASE_RECORD, agent: "cursor", model: null, provider: "default", exit_code: 0, usage: passed });
    expect("cost_estimate_usd" in unpriced.usage).toBe(false);
    const override = written({ ...BASE_RECORD, agent: "codex", model: "gpt-6-astra", provider: "127.0.0.1:8011", exit_code: 0, usage: passed });
    expect("cost_estimate_usd" in override.usage).toBe(false);
  });

  test("the model is priced as stored: terminal controls are stripped before the estimate", () => {
    const line = written({ ...BASE_RECORD, agent: "codex", model: "\u001b[31mgpt-6-astra\u001b[0m", provider: "default", exit_code: 0, usage: usage(1_000_000, 0, 0) });
    expect(line.model).toBe("gpt-6-astra");
    expect(line.usage.cost_estimate_usd).toBeCloseTo(10, 10);
  });

  test("a reported cost carries no estimate field", () => {
    const line = written({ ...BASE_RECORD, agent: "opencode", model: "gpt-6-astra", provider: "default", exit_code: 0, usage: usage(10, 0, 10, 0.25) });
    expect(line.usage.cost_usd).toBe(0.25);
    expect("cost_estimate_usd" in line.usage).toBe(false);
    expect(line.cost_source).toBe("billed");
  });

  test("a failed zai call with zero placeholders is stored as unknown, with no cost source", () => {
    const line = written({ ...BASE_RECORD, agent: "zai", model: "glm-5.3", provider: "default", exit_code: 1, usage: usage(0, 0, 0, 0) });
    expect(line.usage.total_tokens).toBeNull();
    expect(line.usage.cost_usd).toBeNull();
    expect(line.cost_source).toBeNull();
  });
});

describe("codemux calls with estimates", () => {
  const lines = [
    storedRecord({ ts: iso(4 * MINUTE), agent: "codex", model: "gpt-6-astra", input: 1_000_000, cached: 0, output: 0, total: 1_000_000 }),
    storedRecord({ ts: iso(3 * MINUTE), agent: "claude", input: 5, output: 1, total: 6, cost: 1.5, costSource: "harness-estimate" }),
    storedRecord({ ts: iso(2 * MINUTE), agent: "cursor", input: 10, cached: 0, output: 10, total: 20 }),
    storedRecord({ ts: iso(MINUTE), agent: "opencode", input: 10, output: 2, total: 12, cost: 0.02, costSource: "billed" }),
  ];

  test("the table marks an estimate with ~ and leaves an unpriced call blank", async () => {
    const { stdout } = await callsWith(lines, []);
    const row = (agent: string) => stdout.split("\n").find((line) => line.includes(` ${agent} `)) ?? "";
    expect(row("codex")).toContain("~$10.0000");
    expect(row("cursor")).not.toContain("$");
    expect(row("opencode")).toContain("$0.0200");
    expect(row("opencode")).not.toContain("~");
  });

  test("--sum prints the estimate on its own line and one figure for all of them", async () => {
    const { stdout } = await callsWith(lines, ["--sum"]);
    const totals = stdout.split("\n").filter((line) => line.startsWith("Totals"));
    expect(totals[0]).toContain("cost=$0.0200");
    expect(totals.find((line) => line.includes("harness estimate"))).toContain("$1.5000");
    const estimate = totals.find((line) => line.includes("list-price estimate")) ?? "";
    expect(estimate).toContain("$10.0000 over 1 record(s)");
    expect(estimate).toContain("1 more reported tokens but carry no estimate");
    expect(totals.find((line) => line.includes("all cost figures"))).toContain("$11.5200");
  });

  test("--sum prints no estimate lines when every record reported a cost", async () => {
    const { stdout } = await callsWith([lines[1]!, lines[3]!], ["--sum"]);
    expect(stdout).not.toContain("list-price estimate");
    expect(stdout).not.toContain("all cost figures");
  });

  test("a session's tokens are estimated once: from its turns, not again from its closing record", async () => {
    const session = { agent: "codex", model: "gpt-6-astra", sessionId: "s1", cached: 0, output: 0 };
    const { stdout } = await callsWith(
      [
        storedRecord({ ...session, ts: iso(3 * MINUTE), kind: "session_turn", input: 1_000_000, total: 1_000_000 }),
        storedRecord({ ...session, ts: iso(2 * MINUTE), kind: "session_turn", input: 1_000_000, total: 1_000_000 }),
        storedRecord({ ...session, ts: iso(MINUTE), kind: "session", input: 2_000_000, total: 2_000_000 }),
      ],
      ["--sum"]
    );
    expect(stdout).toContain("list-price estimate $20.0000 over 2 record(s)");
  });

  test("a closing record is never estimated, with or without shown turns", async () => {
    const { stdout } = await callsWith(
      [storedRecord({ ts: iso(MINUTE), kind: "session", agent: "codex", model: "gpt-6-astra", sessionId: "s2", input: 1_000_000, cached: 0, output: 0, total: 1_000_000 })],
      ["--kind", "session", "--sum"]
    );
    expect(stdout).not.toContain("list-price estimate");
    expect(stdout).not.toContain("~$");
  });
});
