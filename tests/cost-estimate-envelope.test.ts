import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CALL_LOG_ENV } from "../src/call-log.js";
import { createFakeBinaryEnv, runCli } from "./helpers/cli.js";
import { CODEX_EVENTS, codexVersionPreamble } from "./helpers/cli-result-envelopes.js";
import { withEnvelopeCostEstimate } from "../src/cost-estimate.js";
import { MAX_CAPTURE_BYTES } from "../src/process-runner.js";
import type { ResultUsageBlock, RunRequest, RunResult } from "../src/types.js";

const STARTED = Date.parse("2026-11-29T00:00:00.000Z");

const usage = (cost: number | null = null, tokens = 1_000_000): ResultUsageBlock => ({
  input_tokens: tokens,
  cached_input_tokens: 0,
  output_tokens: 0,
  total_tokens: tokens,
  cost_usd: cost,
});

const request = (over: Partial<RunRequest> = {}): RunRequest =>
  ({ agent: "codex", prompt: "p", model: "gpt-6-astra", resultJson: true, ...over }) as RunRequest;

const result = (block: ResultUsageBlock, over: Partial<RunResult> = {}, extra: Record<string, unknown> = {}): RunResult =>
  ({
    success: true,
    exitCode: 0,
    stdout: `${JSON.stringify({ answer: "OK", ...extra, codemux: { agent: "codex", usage: block } })}\n`,
    stderr: "",
    usage: block,
    servedModel: null,
    ...over,
  }) as RunResult;

const estimateIn = (value: RunResult): unknown => JSON.parse(value.stdout).codemux.usage.cost_estimate_usd;

describe("withEnvelopeCostEstimate", () => {
  test("adds the estimate to codemux.usage and changes nothing else", () => {
    const before = result(usage(), {}, { harness: { nested: [1, 2.5, "x"] } });
    const after = withEnvelopeCostEstimate(before, "default", request(), STARTED);
    expect(estimateIn(after)).toBeCloseTo(10, 10);
    const stripped = JSON.parse(after.stdout);
    delete stripped.codemux.usage.cost_estimate_usd;
    expect(`${JSON.stringify(stripped)}\n`).toBe(before.stdout);
    expect(after.usage).toBe(before.usage);
    expect(after.exitCode).toBe(0);
  });

  test("the served model prices the envelope when the harness named one", () => {
    const after = withEnvelopeCostEstimate(result(usage(), { servedModel: "gpt-6-luna" }), "default", request(), STARTED);
    expect(estimateIn(after)).toBeCloseTo(0.1, 10);
  });

  test("a served model with terminal controls is priced as the ledger stores it", () => {
    const after = withEnvelopeCostEstimate(result(usage(), { servedModel: "\u001b[31mgpt-6-luna\u001b[0m" }), "default", request(), STARTED);
    expect(estimateIn(after)).toBeCloseTo(0.1, 10);
  });

  test.each([
    ["a plain run", result(usage()), "default", request({ resultJson: false })],
    ["a provider override", result(usage()), "127.0.0.1:8011", request()],
    ["a reported cost", result(usage(0.5)), "default", request()],
    ["no model named", result(usage()), "default", request({ model: undefined })],
    ["claude, which reports its own figure", result(usage()), "default", request({ agent: "claude", model: "claude-opus-5-5" })],
    ["a result without usage", result(usage(), { usage: undefined }), "default", request()],
    ["stdout that is not JSON", result(usage(), { stdout: "not json\n" }), "default", request()],
    ["an envelope without a codemux block", result(usage(), { stdout: `${JSON.stringify({ answer: "OK" })}\n` }), "default", request()],
  ])("%s passes through unchanged", (_name, value, provider, req) => {
    expect(withEnvelopeCostEstimate(value, provider, req, STARTED)).toBe(value);
  });

  test("an envelope whose bytes do not survive a parse and serialize passes through", () => {
    // Spacing the serializer would not reproduce: rewriting it could alter
    // a harness field, so the envelope stays as the adapter built it.
    const spaced = result(usage());
    const value = { ...spaced, stdout: spaced.stdout.replace('{"answer"', '{ "answer"') };
    expect(withEnvelopeCostEstimate(value, "default", request(), STARTED)).toBe(value);
  });

  test("an envelope the field would carry past the capture bound passes through", () => {
    const base = result(usage());
    const room = MAX_CAPTURE_BYTES - Buffer.byteLength(base.stdout);
    const full = result(usage(), {}, { pad: "x".repeat(room - 9) });
    expect(Buffer.byteLength(full.stdout)).toBe(MAX_CAPTURE_BYTES);
    expect(withEnvelopeCostEstimate(full, "default", request(), STARTED)).toBe(full);
  });
});

describe("CLI - a codex --result-json run with a priced model", () => {
  test("the envelope and the ledger line carry the same estimate", async () => {
    const fake = createFakeBinaryEnv({
      codex: `${codexVersionPreamble}cat >/dev/null; printf '%s\\n' '${CODEX_EVENTS}'`,
    });
    const dir = mkdtempSync(join(tmpdir(), "codemux-estimate-ledger-"));
    try {
      const ledger = join(dir, "calls.jsonl");
      const { stdout, exitCode } = await runCli(
        ["run", "-a", "codex", "-m", "gpt-6-astra", "--no-sandbox", "--auto", "high", "--result-json", "-p", "test"],
        { ...fake.env, [CALL_LOG_ENV]: ledger }
      );
      expect(exitCode).toBe(0);
      const block = JSON.parse(stdout).codemux;
      // 200 uncached input at $10, 800 cached at $1, 50 output at $50 per million.
      expect(block.usage.cost_usd).toBeNull();
      expect(block.usage.cost_estimate_usd).toBeCloseTo(0.0053, 10);
      const line = JSON.parse(readFileSync(ledger, "utf8").trim().split("\n").at(-1)!);
      expect(line.usage.cost_estimate_usd).toBe(block.usage.cost_estimate_usd);
      expect(line.cost_source).toBeNull();
    } finally {
      fake.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
