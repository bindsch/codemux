/** Review 17, the provider meter: one regression test per finding.
 * In-process fake endpoints only; no harness is run. */
import { afterEach, expect, test } from "bun:test";
import { ProviderMeter } from "../src/provider-meter/proxy.js";
import { ResponseReading } from "../src/provider-meter/wire.js";

const servers: Array<ReturnType<typeof Bun.serve>> = [];
const meters: ProviderMeter[] = [];
afterEach(async () => {
  for (const made of meters.splice(0)) await made.finish(0);
  for (const server of servers.splice(0)) await server.stop(true);
});

function upstream(reply: () => Response): string {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: async (request) => { await request.text(); return reply(); } });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}
function meter(...args: ConstructorParameters<typeof ProviderMeter>): { meter: ProviderMeter; base: string } {
  const made = new ProviderMeter(...args);
  meters.push(made);
  return { meter: made, base: made.start() };
}
const chat = (base: string): Promise<Response> => fetch(`${base}/chat/completions`, { method: "POST",
  headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "asked", stream: true, messages: [{ role: "user", content: "hi" }] }) });
const events = (list: readonly unknown[]): Response => new Response(
  list.map((event) => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join(""),
  { headers: { "content-type": "text/event-stream" } });
/** 100 USD per million tokens, both ways: 1000 in and 100 out cost 0.11. */
const priced = { budget: { limitUsd: 10, price: () => ({ input: 100, output: 100 }) } };
const USAGE = { prompt_tokens: 1000, completion_tokens: 100 };

// Correctness 3.
test("a response that names two models is kept in the run's totals: the summary names no single model", async () => {
  const replies = [
    [{ model: "model-a", choices: [], usage: USAGE }, "[DONE]"],
    [{ model: "model-a", choices: [] }, { model: "model-b", choices: [], usage: USAGE }, "[DONE]"],
  ];
  let count = 0;
  const { meter: made, base } = meter(upstream(() => events(replies[count++]!)), priced);
  await (await chat(base)).text();
  await Bun.sleep(20);
  await (await chat(base)).text();
  const summary = await made.finish();
  expect(summary.records.map((record) => record.servedModel)).toEqual(["model-a", null]);
  // Before the fix the second response added nothing, and the run was reported as served by model-a alone.
  expect(summary.servedModel).toBeNull();
  expect(summary.servedModels).toEqual(["model-a", "model-b"]);
  expect(summary.servedModelConflict).toBe(true);
});

test("a model that is not a name is a conflict in the totals too, and agreeing responses still name their model", async () => {
  let bad = false;
  const reply = () => events([{ model: bad ? 7 : "model-a", choices: [], usage: USAGE }, "[DONE]"]);
  const mixed = meter(upstream(reply), priced);
  await (await chat(mixed.base)).text();
  await Bun.sleep(20);
  bad = true;
  await (await chat(mixed.base)).text();
  bad = false;
  expect(await mixed.meter.finish()).toMatchObject({ servedModel: null, servedModels: ["model-a"], servedModelConflict: true });
  const agreed = meter(upstream(reply), priced);
  await (await chat(agreed.base)).text();
  const summary = await agreed.meter.finish();
  expect(summary).toMatchObject({ servedModel: "model-a", servedModels: ["model-a"] });
  expect(summary.servedModelConflict).toBeUndefined();
});

// Edges 2.
test.each([
  ["after the counts", [{ model: "m", choices: [], usage: USAGE }, { choices: [], usage: { cost: 5 } }, "[DONE]"]],
  ["before the counts", [{ model: "m", choices: [], usage: { cost: 5 } }, { choices: [], usage: USAGE }, "[DONE]"]],
  ["with the counts, then counts alone", [{ model: "m", choices: [], usage: { ...USAGE, cost: 5 } }, { choices: [], usage: USAGE }, "[DONE]"]],
] as const)("a charge reported in its own usage event (%s) is the response's cost, not a token estimate", async (_name, list) => {
  const { meter: made, base } = meter(upstream(() => events(list)), { budget: { ...priced.budget, limitUsd: 1 } });
  await (await chat(base)).text();
  const summary = await made.finish();
  // The token estimate is 0.11, under the 1 USD limit; the reported charge of 5 is over it.
  expect(summary.records[0]).toMatchObject({ costUsd: 5, usage: { input: 1000, output: 100, reportedCostUsd: 5 } });
  expect(summary).toMatchObject({ spentUsd: 5, stop: "budget-limit" });
});

test("a charge that is not an amount leaves the usage unknown, and a charge alone is no usage", () => {
  const malformed = new ResponseReading();
  malformed.observe({ usage: USAGE });
  malformed.observe({ usage: { cost: "5" } });
  expect(malformed.usage).toBeNull();
  const alone = new ResponseReading();
  alone.observe({ usage: { cost: 5 } });
  expect(alone.usage).toBeNull();
  const none = new ResponseReading();
  none.observe({ usage: USAGE });
  expect(none.usage).toMatchObject({ input: 1000, output: 100, reportedCostUsd: null });
});
