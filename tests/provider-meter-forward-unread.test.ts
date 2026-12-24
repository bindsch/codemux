/** The meter of an own-configuration route without a spend limit only
 * observes (MeterPolicy.forwardUnread): a request it does not read is
 * forwarded, not refused. Seen live on 2026-12-23: OpenHands 1.16.0 on a
 * `gemini/` model lists and creates context caches
 * (`GET` and `POST /v1beta/cachedContents`) before its first model
 * request, and the meter's refusal of them failed a run that works
 * without the meter. Under a limit the refusal stays for every such
 * request but the cache calls (tests/provider-meter-own-route-wires.test.ts):
 * it cannot be priced. */
import { afterEach, expect, test } from "bun:test";
import { getAdapter } from "../src/adapters/index.js";
import { setLitellmResolverForTests } from "../src/own-route-litellm.js";
import { openRunMeter, type RunMeter } from "../src/provider-meter/launch.js";
import { ProviderMeter } from "../src/provider-meter/proxy.js";
import { defaultMeterUrl } from "../src/provider-meter/route.js";

const servers: Array<ReturnType<typeof Bun.serve>> = [];
const meters: ProviderMeter[] = [];
const open: RunMeter[] = [];
afterEach(async () => {
  for (const meter of open.splice(0)) await meter.close();
  for (const meter of meters.splice(0)) await meter.finish();
  for (const server of servers.splice(0)) await server.stop(true);
  setLitellmResolverForTests(null);
});

function gemini(): { url: string; seen: string[] } {
  const seen: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
    const url = new URL(request.url);
    const body = await request.text();
    seen.push(`${request.method} ${url.pathname}${body === "" ? "" : ` ${body}`}`);
    if (url.pathname.endsWith(":generateContent")) {
      return Response.json({ candidates: [{ content: { parts: [{ text: "OK" }], role: "model" }, finishReason: "STOP", index: 0 }],
        usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 2, totalTokenCount: 1202 }, modelVersion: "gemini-2.5-pro" });
    }
    return Response.json({ name: "cachedContents/x", model: "models/gemini-2.5-pro" });
  } });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}/v1beta`, seen };
}
// The body litellm 1.113.0 sends: shaped like a generation request, on the cache path.
const CACHE = JSON.stringify({ model: "models/gemini-2.5-pro", contents: [{ role: "user", parts: [{ text: "hi" }] }] });
const calls = async (base: string): Promise<number[]> => {
  const statuses: number[] = [];
  statuses.push((await fetch(`${base}/cachedContents`)).status);
  statuses.push((await fetch(`${base}/cachedContents`, { method: "POST", headers: { "content-type": "application/json" }, body: CACHE })).status);
  statuses.push((await fetch(`${base}/cachedContents/abc`, { method: "DELETE" })).status);
  statuses.push((await fetch(`${base}/models/gemini-2.5-pro:generateContent`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }) })).status);
  return statuses;
};

test("an observing meter forwards the requests it does not read and still reads the model request", async () => {
  const fake = gemini();
  const meter = new ProviderMeter(fake.url, { forwardUnread: true, note: () => {} });
  meters.push(meter);
  expect(await calls(meter.start())).toEqual([200, 200, 200, 200]);
  expect(fake.seen).toEqual(["GET /v1beta/cachedContents", `POST /v1beta/cachedContents ${CACHE}`,
    "DELETE /v1beta/cachedContents/abc", expect.stringMatching(/^POST \/v1beta\/models\/gemini-2.5-pro:generateContent /)]);
  const summary = await meter.finish();
  expect(summary.servedModel).toBe("gemini-2.5-pro");
  expect(summary.records.filter((record) => record.wire !== null)).toHaveLength(1);
});

test("an observing meter still refuses a path outside the endpoint", async () => {
  const fake = gemini();
  const meter = new ProviderMeter(fake.url, { forwardUnread: true, note: () => {} });
  meters.push(meter);
  expect((await fetch(`${meter.start().replace(/\/v1beta$/, "")}/admin/keys`)).status).toBe(403);
  expect(fake.seen).toEqual([]);
});

test("without the mode, and so under every limit and cap, the same requests are refused", async () => {
  const fake = gemini();
  const notes: string[] = [];
  const meter = new ProviderMeter(fake.url, { note: (line) => notes.push(line) });
  meters.push(meter);
  expect(await calls(meter.start())).toEqual([403, 400, 405, 200]);
  expect(fake.seen).toHaveLength(1);
  expect(notes.join("")).toContain("codemux_unrecognized_request");
});

test("the own-configuration meter observes without a limit and refuses under one", async () => {
  const fake = gemini();
  setLitellmResolverForTests((query) => ({ entries: (query.models ?? [{ model: query.aider!.model! }]).map(({ model }) => ({ model, provider: "gemini", upstream: fake.url })) }));
  const status = async (maxBudgetUsd?: number): Promise<number> => {
    const environment = { PATH: "", HOME: "/nonexistent-home", GEMINI_API_KEY: "synthetic" };
    const adapter = getAdapter("aider", environment);
    const meter = openRunMeter(adapter, { agent: "aider", prompt: "p", model: "gemini/gemini-2.5-pro", ...(maxBudgetUsd === undefined ? {} : { maxBudgetUsd }) },
      { networkRestricted: false, printOnly: false })!;
    open.push(meter);
    const answer = (await fetch(`${defaultMeterUrl(environment, "aider")!}/files`)).status;
    await meter.close();
    return answer;
  };
  expect(await status()).toBe(200);
  const stderr = process.stderr.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try { expect(await status(5)).toBe(403); } finally { process.stderr.write = stderr; }
});
