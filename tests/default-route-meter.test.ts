/** The default-route meter: the harness's own login endpoint behind
 * codemux's provider meter, for codex and opencode. Fixtures only: no
 * harness and no model is started. */
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { CODEX_API_ENDPOINT, CODEX_CHATGPT_ENDPOINT, CODEX_METER_PROVIDER_ID, codexDefaultRouteFlags, codexDefaultRouteUpstream } from "../src/codex-default-route.js";
import { opencodeDefaultRouteConfig, opencodeDefaultRouteUpstream, opencodeModelProvider, opencodeRouteProvider } from "../src/opencode-default-route.js";
import { openRunMeter, type RunMeter } from "../src/provider-meter/launch.js";
import { DEFAULT_ROUTE_AGENTS, defaultMeterUrl } from "../src/provider-meter/route.js";
import { isTerminalEvent, readResponse } from "../src/provider-meter/wire.js";
import type { RunRequest } from "../src/types.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-default-route-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const open: RunMeter[] = [];
afterEach(async () => { for (const meter of open.splice(0)) await meter.close(); });
const file = (path: string, value: unknown) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value)); };
const home = (name: string) => { const dir = join(root, name); mkdirSync(dir, { recursive: true }); return dir; };
const stream = (text: string) => new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(text)); } });

test("codex and opencode are the harnesses with a default-route meter", () => {
  expect([...DEFAULT_ROUTE_AGENTS].sort()).toEqual(["codex", "opencode"]);
  for (const agent of ["claude", "agy", "kimi", "cursor"] as const) expect(getAdapter(agent, { PATH: "" }).defaultRouteUpstream()).toBeNull();
});

test("codex: the upstream follows the login's shape, and no value of it is used", () => {
  const chatgpt = home("codex-chatgpt"), key = home("codex-key"), none = home("codex-none"), broken = home("codex-broken");
  file(join(chatgpt, "auth.json"), { auth_mode: "chatgpt", tokens: { access_token: "a", refresh_token: "r" } });
  file(join(key, "auth.json"), { OPENAI_API_KEY: "synthetic" });
  file(join(broken, "auth.json"), "not json");
  expect(codexDefaultRouteUpstream(chatgpt, {})).toBe(CODEX_CHATGPT_ENDPOINT);
  expect(codexDefaultRouteUpstream(key, {})).toBe(CODEX_API_ENDPOINT);
  expect(codexDefaultRouteUpstream(none, { OPENAI_API_KEY: "synthetic" })).toBe(CODEX_API_ENDPOINT);
  // A ChatGPT login wins over an environment key, as in Codex; no login at all is the ChatGPT route.
  expect(codexDefaultRouteUpstream(chatgpt, { OPENAI_API_KEY: "synthetic" })).toBe(CODEX_CHATGPT_ENDPOINT);
  expect(codexDefaultRouteUpstream(none, {})).toBe(CODEX_CHATGPT_ENDPOINT);
  expect(codexDefaultRouteUpstream(broken, {})).toBe(CODEX_CHATGPT_ENDPOINT);
});

test("codex: CODEX_API_KEY selects the API endpoint ahead of a stored ChatGPT login, as codex exec does", () => {
  const chatgpt = home("codex-chatgpt-envkey");
  file(join(chatgpt, "auth.json"), { auth_mode: "chatgpt", tokens: { access_token: "a", refresh_token: "r" } });
  expect(codexDefaultRouteUpstream(chatgpt, { CODEX_API_KEY: "synthetic" })).toBe(CODEX_API_ENDPOINT);
  expect(codexDefaultRouteUpstream(chatgpt, { CODEX_API_KEY: "synthetic", OPENAI_API_KEY: "other" })).toBe(CODEX_API_ENDPOINT);
  // A blank value is no key (the adapter's apiKeyAuth trims it too).
  expect(codexDefaultRouteUpstream(chatgpt, { CODEX_API_KEY: "  " })).toBe(CODEX_CHATGPT_ENDPOINT);
  // The adapter's route follows: the meter forwards to the endpoint the key belongs to.
  const dir = home("codex-envkey-run");
  file(join(dir, ".codex", "auth.json"), { auth_mode: "chatgpt", tokens: { access_token: "a" } });
  const env = { PATH: "", HOME: dir, CODEX_HOME: join(dir, ".codex"), CODEX_API_KEY: "synthetic" };
  expect(getAdapter("codex", env).defaultRouteUpstream({ agent: "codex", prompt: "p", cwd: dir })).toBe(CODEX_API_ENDPOINT);
});

test("the meter's path segment is documented as visible in Codex's argv, not as a secret", () => {
  const docs = readFileSync(join(import.meta.dir, "..", "docs", "provider-overrides.md"), "utf8");
  expect(docs).toContain("Codex receives the meter URL as a `-c` argument");
  expect(docs).not.toContain("so another local process cannot spend the run's budget");
});

test("codex: a run on its own login is pointed at the meter with a provider entry that keeps the login", () => {
  const dir = home("codex-run");
  const env = { PATH: "", HOME: dir, CODEX_HOME: join(dir, ".codex") };
  const adapter = getAdapter("codex", env);
  const request: RunRequest = { agent: "codex", prompt: "p", resultJson: true };
  expect(codexDefaultRouteFlags(env)).toEqual([]);
  expect(adapter.buildRunCommand(request).join(" ")).not.toContain(CODEX_METER_PROVIDER_ID);
  const meter = openRunMeter(adapter, request, { networkRestricted: false, printOnly: true });
  expect(meter).not.toBeNull();
  open.push(meter!);
  expect(defaultMeterUrl(env, "codex")).toBe("http://127.0.0.1:0/backend-api/codex");
  // The route belongs to this run: an adapter over another environment object is not pointed at its meter.
  const other = { ...env };
  expect(defaultMeterUrl(other, "codex")).toBeUndefined();
  expect(getAdapter("codex", other).buildRunCommand(request).join(" ")).not.toContain(CODEX_METER_PROVIDER_ID);
  const argv = adapter.buildRunCommand(request);
  const entry = `model_providers.${CODEX_METER_PROVIDER_ID}`;
  for (const value of [`${entry}.base_url="http://127.0.0.1:0/backend-api/codex"`, `${entry}.requires_openai_auth=true`,
    `${entry}.supports_websockets=false`, `${entry}.wire_api="responses"`, `model_provider="${CODEX_METER_PROVIDER_ID}"`,
    "features.enable_request_compression=false"]) {
    expect(argv[argv.indexOf(value) - 1]).toBe("-c");
  }
  // An experiment run keeps its own evidence path and gets no meter.
});

test("codex: the route closes with the meter, and a second metered run over the same environment is refused", async () => {
  const env = { PATH: "", HOME: home("codex-two") };
  const adapter = () => getAdapter("codex", env);
  const first = openRunMeter(adapter(), { agent: "codex", prompt: "p" }, { networkRestricted: false, printOnly: true })!;
  for (const maxBudgetUsd of [undefined, 1]) {
    expect(() => openRunMeter(adapter(), { agent: "codex", prompt: "p", ...(maxBudgetUsd === undefined ? {} : { maxBudgetUsd }) }, { networkRestricted: false, printOnly: true }))
      .toThrow("already has a metered run");
  }
  // A run over its own environment object gets its own meter.
  const second = openRunMeter(getAdapter("codex", { ...env }), { agent: "codex", prompt: "p", maxBudgetUsd: 1 }, { networkRestricted: false, printOnly: true })!;
  expect(second).not.toBeNull();
  await second.close();
  await first.close();
  expect(defaultMeterUrl(env, "codex")).toBeUndefined();
  // Without network the served model is dropped and a budget is refused.
  expect(openRunMeter(adapter(), { agent: "codex", prompt: "p" }, { networkRestricted: true, printOnly: true })).toBeNull();
  expect(() => openRunMeter(adapter(), { agent: "codex", prompt: "p", maxBudgetUsd: 1 }, { networkRestricted: true, printOnly: true }))
    .toThrow("refuses --sandbox-no-net");
  expect(openRunMeter(adapter(), { agent: "codex", prompt: "p", experimentMcp: "spec.json" }, { networkRestricted: false, printOnly: true })).toBeNull();
});

test("the spend limit of codex and opencode exists only where a meter runs", () => {
  const request: RunRequest = { agent: "codex", prompt: "p", autonomy: "high", maxBudgetUsd: 1 };
  const codex = () => getAdapter("codex", { PATH: "", HOME: home("codex-budget") });
  // A session or TUI adapter is not metered: the flag is refused as before.
  expect(() => codex().validateRunRequest(request)).toThrow("codex has no spend limit flag; --max-budget-usd is unsupported");
  expect(() => codex().forMeteredCommand().validateRunRequest(request)).not.toThrow();
  // OpenCode without a known provider has no route, metered command or not.
  const bare = () => getAdapter("opencode", { PATH: "", HOME: home("opencode-bare") });
  expect(() => bare().forMeteredCommand().validateRunRequest({ ...request, agent: "opencode" })).toThrow("opencode has no spend limit flag");
  expect(codex().capabilities().budgetLimit).toBe(true);
  expect(bare().capabilities().budgetLimit).toBe(true);
});

test("opencode: the provider is the model's, else the only login; the endpoint is the catalog's", () => {
  const dir = home("opencode-route");
  const env = { PATH: "", HOME: dir };
  file(join(dir, ".cache/opencode/models.json"), { alpha: { api: "https://alpha.invalid/v4" }, plain: { api: "http://plain.invalid/v1" },
    creds: { api: "https://user:secret@creds.invalid/v1" }, missing: {} });
  expect(opencodeModelProvider("alpha/model-1")).toBe("alpha");
  expect(opencodeModelProvider("model-without-provider")).toBeNull();
  expect(opencodeModelProvider("../x/model")).toBeNull();
  expect(opencodeDefaultRouteUpstream("alpha/model-1", env)).toBe("https://alpha.invalid/v4");
  // Not https, credentials in the URL, no endpoint, unknown provider, no provider: no route.
  for (const model of ["plain/m", "creds/m", "missing/m", "beta/m", "bare-model"]) expect(opencodeDefaultRouteUpstream(model, env)).toBeNull();
  // Without a model: no login store, then one login, then two.
  expect(opencodeRouteProvider(undefined, env)).toBeNull();
  file(join(dir, ".local/share/opencode/auth.json"), { alpha: { type: "api", key: "synthetic" } });
  expect(opencodeRouteProvider(undefined, env)).toBe("alpha");
  expect(opencodeDefaultRouteUpstream(undefined, env)).toBe("https://alpha.invalid/v4");
  file(join(dir, ".local/share/opencode/auth.json"), { alpha: { type: "api" }, beta: { type: "api" } });
  expect(opencodeRouteProvider(undefined, env)).toBeNull();
  // XDG locations are honored.
  const moved = home("opencode-xdg");
  file(join(moved, "cache/opencode/models.json"), { alpha: { api: "https://moved.invalid/v1" } });
  expect(opencodeDefaultRouteUpstream("alpha/m", { ...env, XDG_CACHE_HOME: join(moved, "cache") })).toBe("https://moved.invalid/v1");
});

test("opencode: a run on its own login gets the provider's baseURL in a config layer", () => {
  const dir = home("opencode-run");
  file(join(dir, ".cache/opencode/models.json"), { alpha: { api: "https://alpha.invalid/v4" } });
  const env = { PATH: "", HOME: dir };
  const adapter = getAdapter("opencode", env);
  const request: RunRequest = { agent: "opencode", prompt: "p", model: "alpha/model-1", resultJson: true };
  expect(opencodeDefaultRouteConfig(request.model, env)).toBeUndefined();
  const meter = openRunMeter(adapter, request, { networkRestricted: false, printOnly: true });
  expect(meter).not.toBeNull();
  open.push(meter!);
  expect(opencodeDefaultRouteConfig(request.model, env)).toEqual({ provider: { alpha: { options: { baseURL: "http://127.0.0.1:0/v4" } } } });
  const argv = adapter.buildRunCommand(request, { printOnly: true });
  const content = argv.find((value) => value.startsWith("OPENCODE_CONFIG_CONTENT="));
  expect(JSON.parse(content!.slice("OPENCODE_CONFIG_CONTENT=".length)).provider.alpha.options.baseURL).toBe("http://127.0.0.1:0/v4");
  // A model whose provider has no catalog endpoint gets no meter.
  expect(openRunMeter(getAdapter("opencode", env), { ...request, model: "beta/m" }, { networkRestricted: false, printOnly: true })).toBeNull();
});

// Seen live on 2026-12-09 with Codex on the ChatGPT backend: the event
// stream carries no content type, and the upstream keeps the connection
// open after the last event.
test("an untyped event stream is read as one, and its last event ends the reading", async () => {
  const events = 'event: response.created\ndata: {"type":"response.created","response":{"model":"served-1"}}\n\n' +
    'event: response.completed\ndata: {"type":"response.completed","response":{"model":"served-1","usage":{"input_tokens":7,"output_tokens":2,"total_tokens":9}}}\n\n';
  // The stream is never closed: the reading must end at response.completed.
  const read = await Promise.race([readResponse(null, stream(events)), Bun.sleep(2000).then(() => null)]);
  expect(read).not.toBeNull();
  expect(read!.complete).toBe(true);
  expect(read!.reading.servedModel).toBe("served-1");
  // An untyped JSON body is still read as JSON.
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode('{"model":"served-2","choices":[]}')); controller.close(); } });
  expect((await readResponse("", body)).reading.servedModel).toBe("served-2");
  expect(isTerminalEvent({ type: "response.completed" })).toBe(true);
  expect(isTerminalEvent({ type: "message_stop" })).toBe(true);
  expect(isTerminalEvent({ type: "response.output_text.delta" })).toBe(false);
  expect(isTerminalEvent(null)).toBe(false);
});
