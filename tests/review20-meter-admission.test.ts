/** Review 20: the provider meter forwarded any method and any path on the
 * endpoint's host, and put the operator's key into each of them when it
 * held the key. It now forwards only what src/provider-meter/admission.ts
 * names: paths under the base path, model POSTs it reads (Codex's
 * compaction call among them), token counts, and the GET of the model
 * listing or of one model. Each refusal is noted once on stderr. An
 * in-process fake endpoint; no harness. */
import { afterEach, expect, test } from "bun:test";
import { meterBasePath, methodRefusal, pathRefusal, postRefusal } from "../src/provider-meter/admission.js";
import { requestWire, type MeterPolicy } from "../src/provider-meter/policy.js";
import { ProviderMeter } from "../src/provider-meter/proxy.js";

const KEY = "operator-key-0123456789";
const STAND_IN = "codemux-held-key-00000000000000000000000000000000";
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const meters: ProviderMeter[] = [];
afterEach(async () => {
  for (const made of meters.splice(0)) await made.finish(50);
  for (const server of servers.splice(0)) await server.stop(true);
});

interface Seen { method: string; path: string; authorization: string | null }

function endpoint(respond?: (path: string) => Response | null): { origin: string; seen: Seen[]; bodies: string[] } {
  const seen: Seen[] = [];
  const bodies: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
    const path = new URL(request.url).pathname;
    seen.push({ method: request.method, path, authorization: request.headers.get("authorization") });
    bodies.push(await request.text());
    return respond?.(path) ?? Response.json({ id: "x", object: "chat.completion", model: "served-model", choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 } });
  } });
  servers.push(server);
  return { origin: `http://127.0.0.1:${server.port}`, seen, bodies };
}

/** A meter that holds the key, in front of `<origin>/openai/v1`. `gate` is the meter URL without the base path. */
function heldMeter(origin: string, policy: MeterPolicy = {}): { made: ProviderMeter; base: string; gate: string } {
  const made = new ProviderMeter(`${origin}/openai/v1`, policy, undefined, undefined, { standIn: STAND_IN, key: KEY });
  meters.push(made);
  const base = made.start();
  return { made, base, gate: base.slice(0, -"/openai/v1".length) };
}

const headers = { "content-type": "application/json", authorization: `Bearer ${STAND_IN}` };
const chat = JSON.stringify({ model: "asked", messages: [{ role: "user", content: "hi" }] });

test("a path outside the endpoint's base path is refused and never reaches the endpoint", async () => {
  const fake = endpoint();
  const { made, base, gate } = heldMeter(fake.origin);
  // The trigger of the finding: <meter>/admin/keys with a base of <host>/openai/v1.
  for (const url of [`${gate}/admin/keys`, `${gate}/openai/v2/models`, `${gate}/openai/v1x/models`, `${gate}//other.example/openai/v1/models`,
    `${base}/..%2f..%2fadmin/keys`, `${base}/%2e%2e%2fadmin`, `${base}/models%5c..%5cadmin`, `${base}/%zz/models`]) {
    const refused = await fetch(url, { headers });
    expect([url, refused.status]).toEqual([url, 403]);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("codemux_path_outside_endpoint");
  }
  // Dot segments are resolved by the URL parser before the check: the result is outside the base path, or outside the meter.
  expect((await fetch(`${base}/../admin/keys`, { headers })).status).toBe(403);
  expect((await fetch(`${base}/../../../admin/keys`, { headers })).status).toBe(404);
  expect(fake.seen).toEqual([]);
  expect(made.summary().records.every((record) => record.refused === "not-forwarded" && record.status === 403)).toBe(true);
  expect(pathRefusal("/openai/v1/chat/completions", "/openai/v1")).toBeNull();
  expect(pathRefusal("/openai/v1", "/openai/v1")).toBeNull();
  expect(pathRefusal("/chat/completions", "")).toBeNull();
  expect(pathRefusal("//other.example/x", "")).not.toBeNull();
  expect(meterBasePath(new URL("https://gw.example/openai/v1/?api-version=1"))).toBe("/openai/v1");
});

test("only model requests, token counts and the model listing are forwarded; the held key goes to nothing else", async () => {
  const fake = endpoint();
  const { made, base } = heldMeter(fake.origin);
  // The trigger of the finding: a project command deletes or reads the operator's files with the stand-in key.
  const refusedRequests: Array<[string, string, string | undefined, number]> = [
    ["DELETE", "/files/file-abc", undefined, 405], ["GET", "/files/file-abc/content", undefined, 403], ["GET", "/organization/api_keys", undefined, 403],
    ["DELETE", "/models/ft-model", undefined, 405],
    ["HEAD", "/models", undefined, 405], ["PUT", "/chat/completions", chat, 405], ["PATCH", "/chat/completions", chat, 405],
    ["POST", "/embeddings", JSON.stringify({ model: "e", input: "hi" }), 400], ["POST", "/files", "not json", 400],
    // A chat-shaped body on a path that is not a model endpoint.
    ["POST", "/fine_tuning/jobs", chat, 400], ["POST", "/vendor/generate", chat, 400],
  ];
  for (const [method, path, body, status] of refusedRequests) {
    const refused = await fetch(`${base}${path}`, { method, headers, body });
    expect([method, path, refused.status]).toEqual([method, path, status]);
    await refused.text();
  }
  expect(fake.seen).toEqual([]);
  const refusals = made.summary().records.map((record) => record.refused);
  expect(refusals.filter((refused) => refused === "not-forwarded")).toHaveLength(7);
  expect(refusals.filter((refused) => refused === "unrecognized")).toHaveLength(4);
  expect(made.summary().modelRequests).toBe(0);
  // What a model client needs is forwarded, with the operator's key in place of the stand-in.
  expect((await fetch(`${base}/models`, { headers })).status).toBe(200);
  expect((await fetch(`${base}/models/gpt-4o`, { headers })).status).toBe(200);
  expect((await fetch(`${base}/chat/completions`, { method: "POST", headers, body: chat })).status).toBe(200);
  expect((await fetch(`${base}/messages/count_tokens`, { method: "POST", headers, body: chat })).status).toBe(200);
  expect(fake.seen).toEqual([
    { method: "GET", path: "/openai/v1/models", authorization: `Bearer ${KEY}` },
    { method: "GET", path: "/openai/v1/models/gpt-4o", authorization: `Bearer ${KEY}` },
    { method: "POST", path: "/openai/v1/chat/completions", authorization: `Bearer ${KEY}` },
    { method: "POST", path: "/openai/v1/messages/count_tokens", authorization: `Bearer ${KEY}` },
  ]);
});

test("each wire's model request is forwarded only on that wire's path", () => {
  expect(postRefusal("/v1/chat/completions", "openai-chat")).toBeNull();
  expect(postRefusal("/v1/completions", "openai-chat")).toBeNull();
  expect(postRefusal("/v1/responses", "openai-responses")).toBeNull();
  expect(postRefusal("/v1/messages", "anthropic")).toBeNull();
  expect(postRefusal("/v1beta/models/g:generateContent", "gemini")).toBeNull();
  expect(postRefusal("/v1beta/models/g:streamGenerateContent", "gemini")).toBeNull();
  expect(postRefusal("/v1beta/models/g:countTokens", null)).toBeNull();
  expect(postRefusal("/v1/messages/count_tokens", null)).toBeNull();
  expect(postRefusal("/v1beta/models/g:embedContent", null)?.status).toBe(400);
  expect(postRefusal("/v1beta/cachedContents", "gemini")?.status).toBe(400);
  expect(postRefusal("/v1/responses/compact", "openai-responses")).toBeNull();
  // A compaction call whose body is not a JSON object has no wire and is refused.
  expect(postRefusal("/v1/responses/compact", null)?.status).toBe(400);
  expect(requestWire("/backend-api/codex/responses/compact", { model: "m", instructions: "x" })).toBe("openai-responses");
  expect(methodRefusal("GET", "/v1beta/models")).toBeNull();
  expect(methodRefusal("GET", "/v1/models/")).toBeNull();
  expect(methodRefusal("GET", "/v1/models/gpt-4o")).toBeNull();
  expect(methodRefusal("GET", "/v1beta/models/gemini-2.5-pro")).toBeNull();
  expect(methodRefusal("GET", "/v1/models/org/name")).toBeNull();
  expect(methodRefusal("GET", "/v1/models/a/b/c")?.status).toBe(403);
  expect(methodRefusal("GET", "/v1/files/file-abc")?.status).toBe(403);
  expect(methodRefusal("OPTIONS", "/v1/models")?.status).toBe(405);
});

test("after a spend-limit stop nothing is forwarded, whatever the method", async () => {
  const fake = endpoint();
  const { made, base } = heldMeter(fake.origin, { budget: { limitUsd: 0.01, price: () => ({ input: 100, output: 100 }) } });
  const first = await fetch(`${base}/chat/completions`, { method: "POST", headers, body: chat });
  await first.text();
  for (let waited = 0; made.summary().stop === null && waited < 200; waited += 1) await Bun.sleep(10);
  expect(made.summary().stop).toBe("budget-limit");
  const sent = fake.seen.length;
  for (const [method, path, body] of [["GET", "/models", undefined], ["POST", "/messages/count_tokens", chat], ["POST", "/chat/completions", chat],
    ["PUT", "/chat/completions", chat], ["DELETE", "/files/file-abc", undefined]] as const) {
    const refused = await fetch(`${base}${path}`, { method, headers, body });
    expect([method, path, refused.status >= 400 && refused.status < 500]).toEqual([method, path, true]);
    await refused.text();
  }
  expect(fake.seen).toHaveLength(sent);
  // The listing and the token count are refused with the stop itself.
  expect(made.summary().records.filter((record) => record.refused === "budget-limit")).toHaveLength(3);
});

test("a meter that holds no key keeps the same list: a PUT with a model payload passes no cap unread", async () => {
  const fake = endpoint();
  const made = new ProviderMeter(`${fake.origin}/v1`, { maxOutputTokens: 5 });
  meters.push(made);
  const base = made.start();
  expect((await fetch(`${base}/chat/completions`, { method: "PUT", headers: { "content-type": "application/json" }, body: chat })).status).toBe(405);
  expect((await fetch(`${base}/batches`, { headers: { authorization: "Bearer own-key" } })).status).toBe(403);
  expect(fake.seen).toEqual([]);
});

test("Codex's compaction call is forwarded unchanged; without readable usage it is uncounted and the limit stands", async () => {
  const responses = (usage: unknown) => Response.json({ id: "r", object: "response", status: "completed", model: "served-model", output: [], usage });
  const fake = endpoint((path) => path.endsWith("/compact") ? responses(undefined) : path.endsWith("/responses") ? responses({ input_tokens: 1000, output_tokens: 100, total_tokens: 1100 }) : null);
  const made = new ProviderMeter(`${fake.origin}/backend-api/codex`, { budget: { limitUsd: 0.2, price: () => ({ input: 100, output: 100 }) }, maxOutputTokens: 5 });
  meters.push(made);
  const base = made.start();
  const compact = JSON.stringify({ model: "asked", input: [{ role: "user", content: "long history" }] });
  expect((await fetch(`${base}/responses/compact`, { method: "POST", headers, body: compact })).status).toBe(200);
  // The body went on as sent: the output cap is not written into a compaction call.
  expect(fake.bodies).toEqual([compact]);
  for (let waited = 0; made.summary().records[0]!.uncounted !== true && waited < 200; waited += 1) await Bun.sleep(10);
  expect(made.summary().records[0]).toMatchObject({ path: "/backend-api/codex/responses/compact", wire: "openai-responses", status: 200, uncounted: true, costUsd: null, refused: null });
  // Unreadable usage on a compaction call does not stop the run as unpriced.
  expect(made.summary().stop).toBeNull();
  // A Responses request is charged, and reaches the limit on the second one.
  for (const _ of [1, 2]) await (await fetch(`${base}/responses`, { method: "POST", headers, body: compact })).text();
  for (let waited = 0; made.summary().stop === null && waited < 200; waited += 1) await Bun.sleep(10);
  expect(made.summary().stop).toBe("budget-limit");
  // After the stop the compaction call is refused like every other request.
  const sent = fake.seen.length;
  expect((await fetch(`${base}/responses/compact`, { method: "POST", headers, body: compact })).status).toBe(400);
  expect(fake.seen).toHaveLength(sent);
});

test("each refused method and path is noted once on stderr", async () => {
  const fake = endpoint();
  const notes: string[] = [];
  const made = new ProviderMeter(`${fake.origin}/v1`, { note: (line) => { notes.push(line); } });
  meters.push(made);
  const base = made.start();
  for (const _ of [1, 2, 3]) await (await fetch(`${base}/embeddings`, { method: "POST", headers, body: JSON.stringify({ model: "e", input: "hi" }) })).text();
  await (await fetch(`${base}/files/file-abc`, { method: "DELETE", headers })).text();
  await (await fetch(`${base}/files/file-abc`, { headers })).text();
  await (await fetch(`${base}/chat/completions`, { method: "POST", headers, body: chat })).text();
  expect(notes).toEqual([
    "codemux: provider meter refused POST /v1/embeddings with HTTP 400 (codemux_unrecognized_request); it was not sent to the endpoint\n",
    "codemux: provider meter refused DELETE /v1/files/file-abc with HTTP 405 (codemux_request_not_forwarded); it was not sent to the endpoint\n",
    "codemux: provider meter refused GET /v1/files/file-abc with HTTP 403 (codemux_request_not_forwarded); it was not sent to the endpoint\n",
  ]);
  expect(notes.join("")).not.toContain(STAND_IN);
});
