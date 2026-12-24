/** Review 27, the meter, redaction, Goose route and completion usage
 * findings: one regression test per finding. In-process fake endpoints
 * and made-up keys only; no harness and no model is started. */
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromAnthropicAnswer } from "../src/complete/anthropic-response.js";
import { openAIUsage, usageFromAnthropic } from "../src/complete/usage.js";
import { gooseRoute } from "../src/own-route-goose.js";
import { ProviderMeter } from "../src/provider-meter/proxy.js";
import { ResponseReading } from "../src/provider-meter/wire.js";
import { providerNetTargets } from "../src/provider-net.js";
import { queryCredentials, REDACTED_SECRET, secretRedactor } from "../src/secret-redaction.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-review27-b-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const meters: ProviderMeter[] = [];
afterEach(async () => {
  for (const made of meters.splice(0)) await made.finish(0);
  for (const server of servers.splice(0)) await server.stop(true);
});

// Correctness 2.
test("a query credential with a plus sign is masked as sent, as a form decoder reads it, and in every escape of both", () => {
  const found = queryCredentials("?api-key=AbCd+EfGh&api-version=2024-10-21");
  expect(found.sort()).toEqual(["AbCd EfGh", "AbCd+EfGh"]);
  const redact = secretRedactor(found);
  for (const echo of ["AbCd+EfGh", "AbCd%2BEfGh", "AbCd%2bEfGh", "AbCd\\u002bEfGh", "AbCd EfGh", "AbCd%20EfGh", "AbCd\\u0020EfGh"]) {
    expect([echo, redact.text(`{"error":"bad request to https://gw.test/v1?api-key=${echo}&api-version=2024-10-21"}`)])
      .toEqual([echo, `{"error":"bad request to https://gw.test/v1?api-key=${REDACTED_SECRET}&api-version=2024-10-21"}`]);
  }
  // A long value under another name gets both readings too, and a value without a plus sign is listed once.
  expect(queryCredentials("?x=0123456789+abcdef").sort()).toEqual(["0123456789 abcdef", "0123456789+abcdef"]);
  expect(queryCredentials("?sig=abc%2Fd")).toEqual(["abc/d"]);
  // A secret with a space is masked in the form-encoded spelling of that space.
  expect(secretRedactor(["two words"]).text("q=two+words")).toBe(`q=${REDACTED_SECRET}`);
});

// Edges 1.
test("an Anthropic response with a server-tool content block has no table price", () => {
  const usage = { input_tokens: 10, output_tokens: 5 };
  for (const type of ["server_tool_use", "web_search_tool_result", "code_execution_tool_result", "container_upload"]) {
    const whole = new ResponseReading();
    whole.observe({ type: "message", model: "served", content: [{ type: "text", text: "a" }, { type }], usage });
    expect([type, whole.usage]).toEqual([type, { input: 10, cacheRead: 0, cacheWrite: 0, output: 5, reportedCostUsd: null, priceKnown: false }]);
    const streamed = new ResponseReading();
    streamed.observe({ type: "message_start", message: { model: "served", content: [], usage: { input_tokens: 10, output_tokens: 1 } } });
    streamed.observe({ type: "content_block_start", index: 0, content_block: { type } });
    streamed.observe({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } });
    streamed.observe({ type: "message_stop" });
    expect([type, streamed.usage?.priceKnown, streamed.terminated]).toEqual([type, false, true]);
  }
  const plain = new ResponseReading();
  plain.observe({ type: "message", model: "served", content: [{ type: "text", text: "a" }, { type: "tool_use", id: "t", name: "n", input: {} }], usage });
  expect(plain.usage?.priceKnown).toBe(true);
});

// Edges 2.
test("a successful response that reports only its charge is charged that amount, as an error response is", async () => {
  const reading = new ResponseReading();
  reading.observe({ model: "served", choices: [], usage: { cost: 0.01 } });
  expect(reading.usage).toBeNull();
  expect(reading.billable).toEqual({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reportedCostUsd: 0.01, priceKnown: false, chargeOnly: true });
  const malformed = new ResponseReading();
  malformed.observe({ usage: { cost: "0.01" } });
  expect(malformed.billable).toBeNull();

  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0,
    fetch: async (request) => { await request.text(); return Response.json({ model: "served", choices: [], usage: { cost: 0.01 } }); } });
  servers.push(server);
  const meter = new ProviderMeter(`http://127.0.0.1:${server.port}`, { budget: { limitUsd: 10, price: () => ({ input: 100, output: 100 }) } });
  meters.push(meter);
  const answer = await fetch(`${meter.start()}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "asked", messages: [{ role: "user", content: "hi" }] }) });
  await answer.text();
  const summary = await meter.finish();
  // Before the fix: stop "budget-unpriced", spentUsd 0, costUsd null.
  expect(summary).toMatchObject({ stop: null, spentUsd: 0.01 });
  expect(summary.records[0]).toMatchObject({ costUsd: 0.01, usage: null, complete: true });
});

// Edges 3.
test("goose: a lead or planner provider passed in the environment is read like one in config.yaml", () => {
  const home = join(root, "goose-home");
  mkdirSync(join(home, ".config", "goose"), { recursive: true });
  writeFileSync(join(home, ".config", "goose", "config.yaml"), "GOOSE_PROVIDER: anthropic\n");
  const route = (name: string, value: string, passed: boolean) =>
    gooseRoute({ agent: "goose", prompt: "hi", passthroughEnv: passed ? [name] : [] }, { HOME: home, PATH: "", [name]: value });
  for (const name of ["GOOSE_LEAD_PROVIDER", "GOOSE_PLANNER_PROVIDER"]) {
    expect([name, route(name, "openai", true)]).toEqual([name, { unknown: `Goose's configuration sets ${name} to a second provider, and one meter stands in front of one endpoint` }]);
    // The same provider is one endpoint; a variable the child does not get moves nothing.
    expect([name, route(name, "anthropic", true)]).toEqual([name, { upstream: "https://api.anthropic.com" }]);
    expect([name, route(name, "openai", false)]).toEqual([name, { upstream: "https://api.anthropic.com" }]);
  }
});

// Edges 7.
test("a translated Anthropic answer states a count the endpoint did not report as null, not zero", () => {
  expect(openAIUsage(usageFromAnthropic(undefined))).toEqual({ prompt_tokens: null, completion_tokens: null, total_tokens: null, prompt_tokens_details: { cached_tokens: null } });
  expect(openAIUsage(usageFromAnthropic({ input_tokens: 4 }))).toEqual({ prompt_tokens: 4, completion_tokens: null, total_tokens: null, prompt_tokens_details: { cached_tokens: 0 } });
  expect(openAIUsage(usageFromAnthropic({ input_tokens: 4, cache_read_input_tokens: 2, output_tokens: 0 })))
    .toEqual({ prompt_tokens: 6, completion_tokens: 0, total_tokens: 6, prompt_tokens_details: { cached_tokens: 2 } });
  const answer = { type: "message", role: "assistant", id: "msg_1", model: "served", content: [{ type: "text", text: "hi" }], stop_reason: "end_turn" };
  expect((fromAnthropicAnswer(answer, 0).body as { usage: unknown }).usage)
    .toEqual({ prompt_tokens: null, completion_tokens: null, total_tokens: null, prompt_tokens_details: { cached_tokens: null } });
});

// Edges 8.
test("provider-net targets keep an http and an https endpoint on one host and port apart", () => {
  expect(providerNetTargets("goose", ["http://gw.test:8443/v1", "https://gw.test:8443/v1", "https://gw.test:8443/other", "http://gw.test:8443/"]))
    .toEqual([{ host: "gw.test", port: 8443, plain: true }, { host: "gw.test", port: 8443 }]);
});
