/** The endpoint of a harness's own configuration (src/own-route.ts), for
 * Aider, Goose and OpenHands: the default-route meter in front of it, the
 * spend limit it keeps, and the one host --sandbox-provider-net allows.
 * The helper that asks litellm is replaced (tests/own-route-litellm.test.ts
 * covers it); no harness and no model is started. */
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { createAiderRunFiles } from "../src/aider-run-files.js";
import { setLitellmResolverForTests, type LitellmQuery } from "../src/own-route-litellm.js";
import { OPENAI_ENDPOINT, ownRoute, ownRouteDelivery, plainEndpoint } from "../src/own-route.js";
import { openRunMeter, type RunMeter } from "../src/provider-meter/launch.js";
import { defaultMeterUrl, METER_BUDGET_AGENTS, OWN_CONFIG_ROUTE_AGENTS } from "../src/provider-meter/route.js";
import { providerNetTargets } from "../src/provider-net.js";
import type { AgentId, RunRequest } from "../src/types.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-own-route-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const open: RunMeter[] = [];
let asked: LitellmQuery[] = [];
/** The stand-in for the helper: every model goes to the endpoint its `api_base` names, else to ENDPOINTS. */
const ENDPOINTS: Record<string, string> = { openai: OPENAI_ENDPOINT, anthropic: "https://api.anthropic.com", gemini: "https://generativelanguage.googleapis.com/v1beta",
  bedrock: "https://bedrock-runtime.us-west-2.amazonaws.com" };
beforeEach(() => {
  asked = [];
  setLitellmResolverForTests((query) => {
    asked.push(query);
    const models = query.models ?? (query.aider?.model === undefined ? [] : [{ model: query.aider.model, api_base: query.environment.OPENAI_API_BASE ?? null }]);
    return { entries: models.map(({ model, api_base }) => {
      const provider = model.split("/")[0]!;
      const upstream = api_base ?? ENDPOINTS[provider];
      if (provider === "embedder") return { model, provider, upstream: "https://embed.test", path: "/embed" };
      const path = provider === "anthropic" ? "/v1/messages" : provider === "gemini" ? `/models/${model.split("/")[1]}:generateContent` : "/chat/completions";
      return upstream === undefined ? { model, provider, error: "litellm builds no request for it from a key alone" } : { model, provider, upstream, path };
    }) };
  });
});
afterEach(async () => { for (const meter of open.splice(0)) await meter.close(); setLitellmResolverForTests(null); });
let count = 0;
const home = (files: Record<string, string> = {}): string => {
  const dir = join(root, `home-${count++}`);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
};
const SECRET = "synthetic-key-that-must-not-appear";
const LOCAL = "http://127.0.0.1:1/cmx-0123/v1";
const request = (agent: AgentId, extra: Partial<RunRequest> = {}): RunRequest => ({ agent, prompt: "hi", ...extra });
const goose = (settings: string) => ({ HOME: home({ ".config/goose/config.yaml": settings }), PATH: "" });
const openhands = (agent: Record<string, unknown>) =>
  ({ HOME: home({ ".openhands/agent_settings.json": JSON.stringify(agent) }), PATH: "" });
const llm = (fields: Record<string, unknown>) => ({ llm: { api_key: SECRET, ...fields } });
const aiderEnv = (extra: Record<string, string> = {}) => ({ HOME: home(), PATH: "", OPENAI_API_KEY: SECRET, ...extra });
const unknown = (agent: AgentId, extra: Partial<RunRequest>, environment: NodeJS.ProcessEnv): string => {
  const route = ownRoute(agent, request(agent, extra), environment);
  return route !== null && "unknown" in route ? route.unknown : "";
};

test("the harnesses with an own-configuration route keep a meter budget", () => {
  expect([...OWN_CONFIG_ROUTE_AGENTS].sort()).toEqual(["aider", "droid", "gemini", "goose", "openhands", "qwen"]);
  for (const agent of OWN_CONFIG_ROUTE_AGENTS) expect(METER_BUDGET_AGENTS.has(agent)).toBe(true);
  for (const agent of ["cline", "droid", "kimi", "qwen", "gemini", "copilot"] as const) expect(ownRoute(agent, request(agent), { HOME: home() })).toBeNull();
});

test("an endpoint is a plain http(s) URL without credentials or a query", () => {
  expect(plainEndpoint("https://example.test/v1/")).toBe("https://example.test/v1");
  for (const bad of ["ftp://example.test", "https://user:pw@example.test/v1", "https://example.test/v1?key=1", " https://example.test", "", 7]) {
    expect(plainEndpoint(bad)).toBeNull();
  }
});

test("aider: Aider's own interpreter is asked, with the environment Aider would get", () => {
  const environment = aiderEnv({ OPENAI_API_BASE: "https://gateway.test/v1", UNRELATED_SECRET: "x", ANTHROPIC_API_KEY: "a" });
  expect(ownRoute("aider", request("aider", { model: "openai/m", passthroughEnv: ["OPENAI_API_BASE"], cwd: "/work" }), environment)).toEqual({ upstream: "https://gateway.test/v1" });
  const query = asked[0]!;
  expect(query.script).toBe("aider");
  expect(query.cwd).toBe("/work");
  expect(query.aider).toMatchObject({ model: "openai/m", isolated: false });
  expect(query.aider!.settings_file).toEndWith("resources/aider-model-settings.yml");
  // The sanitized environment: Aider's own keys and what the run passes, nothing else.
  expect(query.environment.OPENAI_API_BASE).toBe("https://gateway.test/v1");
  expect(query.environment.ANTHROPIC_API_KEY).toBe("a");
  expect(query.environment.UNRELATED_SECRET).toBeUndefined();
  // A base the run does not pass never reaches Aider, so it is not the endpoint.
  expect(ownRoute("aider", request("aider", { model: "openai/m" }), environment)).toEqual({ upstream: OPENAI_ENDPOINT });
});

test("aider: every provider litellm resolves has a route; a hermetic run is asked without the operator's home", () => {
  expect(ownRoute("aider", request("aider", { model: "anthropic/claude-sonnet-4-5" }), aiderEnv())).toEqual({ upstream: "https://api.anthropic.com" });
  expect(ownRoute("aider", request("aider", { model: "gemini/gemini-2.5-pro" }), aiderEnv())).toEqual({ upstream: "https://generativelanguage.googleapis.com/v1beta" });
  expect(ownRoute("aider", request("aider", { model: "openai/m", hermetic: true }), aiderEnv())).toEqual({ upstream: OPENAI_ENDPOINT });
  const hermetic = asked.at(-1)!;
  expect(hermetic.aider!.isolated).toBe(true);
  expect(hermetic.environment.HOME).toBe("/nonexistent-codemux-home");
  // Without a model Aider chooses one from the keys it finds; with no key there is no model and no route.
  expect(ownRoute("aider", request("aider"), aiderEnv())).toBeNull();
  expect(asked.at(-1)!.aider!.model).toBeUndefined();
});

test("aider: the meter's URL reaches Aider as api_base in the run's model settings", () => {
  const source = join(home(), ".aider");
  const both = createAiderRunFiles(source, "p", "openai/m", 512, false, LOCAL);
  const alone = createAiderRunFiles(source, "p", undefined, undefined, false, LOCAL);
  const neither = createAiderRunFiles(source, "p");
  try {
    expect(JSON.parse(readFileSync(both.modelSettingsPath!, "utf8"))).toEqual([{ name: "aider/extra_params", extra_params: { max_tokens: 512, api_base: LOCAL } }]);
    expect(JSON.parse(readFileSync(alone.modelSettingsPath!, "utf8"))).toEqual([{ name: "aider/extra_params", extra_params: { api_base: LOCAL } }]);
    expect(neither.modelSettingsPath).toBeUndefined();
  } finally { both.finalize(); alone.finalize(); neither.finalize(); }
  expect(ownRouteDelivery("aider", LOCAL, [])).toEqual({ env: {}, omit: [] });
});

test("goose: the openai provider of config.yaml names the endpoint", () => {
  expect(ownRoute("goose", request("goose"), goose("GOOSE_PROVIDER: openai\n"))).toEqual({ upstream: OPENAI_ENDPOINT });
  expect(ownRoute("goose", request("goose"), goose("GOOSE_PROVIDER: openai\nOPENAI_HOST: http://127.0.0.1:8001\n"))).toEqual({ upstream: "http://127.0.0.1:8001/v1" });
  expect(ownRoute("goose", request("goose"), goose("GOOSE_PROVIDER: openai\nOPENAI_HOST: https://gw.test\nOPENAI_BASE_PATH: api/v4/chat/completions\n")))
    .toEqual({ upstream: "https://gw.test/api/v4" });
  expect(ownRouteDelivery("goose", LOCAL, [], goose("GOOSE_PROVIDER: openai\n"))).toEqual({
    env: { OPENAI_HOST: "http://127.0.0.1:1", OPENAI_BASE_PATH: "cmx-0123/v1/chat/completions" }, omit: [] });
});

// Goose 1.50.1: the host setting of each built-in provider, its default, and the variable that carries the meter.
const GOOSE_PROVIDERS: Array<[string, string, string, string, string]> = [
  ["anthropic", "ANTHROPIC_HOST", "https://api.anthropic.com", "https://proxy.test/anthropic", "https://proxy.test/anthropic"],
  ["google", "GOOGLE_HOST", "https://generativelanguage.googleapis.com", "https://gw.test/google/", "https://gw.test/google"],
  ["openrouter", "OPENROUTER_HOST", "https://openrouter.ai", "http://127.0.0.1:9000", "http://127.0.0.1:9000"],
  ["xai", "XAI_HOST", "https://api.x.ai/v1", "https://gw.test/xai/v1", "https://gw.test/xai/v1"],
  ["ollama", "OLLAMA_HOST", "http://localhost:11434", "127.0.0.1", "http://127.0.0.1:11434"],
  ["ollama", "OLLAMA_HOST", "http://localhost:11434", "gpu-host:8080", "http://gpu-host:8080"],
  ["ollama", "OLLAMA_HOST", "http://localhost:11434", "https://ollama.test/base", "https://ollama.test/base"],
];
for (const [provider, variable, fallback, configured, expected] of GOOSE_PROVIDERS) {
  test(`goose: the ${provider} provider goes to ${variable} (${configured}), and the meter is delivered in it`, () => {
    expect(ownRoute("goose", request("goose"), goose(`GOOSE_PROVIDER: ${provider}\n`))).toEqual({ upstream: fallback });
    const stored = goose(`GOOSE_PROVIDER: ${provider}\n${variable}: ${JSON.stringify(configured)}\n`);
    expect(ownRoute("goose", request("goose"), stored)).toEqual({ upstream: expected });
    expect(ownRouteDelivery("goose", LOCAL, [], stored)).toEqual({ env: { [variable]: LOCAL }, omit: [] });
    expect(unknown("goose", {}, goose(`GOOSE_PROVIDER: ${provider}\n${variable}: "https://gw.test/v1?key=1"\n`))).toBe(`Goose's config.yaml sets a ${variable} that is not a plain URL`);
    expect(ownRoute("goose", request("goose", { passthroughEnv: [variable] }), { ...stored, [variable]: "https://other.test" })).toEqual({ upstream: "https://other.test" });
  });
}

test("goose: no route for another provider, an unsplittable path, a passed provider variable, or no configuration", () => {
  // A provider Goose defines in JSON has a route (tests/own-route-goose.test.ts); one with another sign-in has none.
  expect(ownRoute("goose", request("goose"), goose("GOOSE_PROVIDER: custom_deepseek\n"))).toEqual({ upstream: "https://api.deepseek.com/v1" });
  expect(unknown("goose", {}, goose("GOOSE_PROVIDER: aws_bedrock\n"))).toMatch(/selects the provider "aws_bedrock", which is neither one of Goose's openai, anthropic, google, openrouter, xai, ollama providers nor a provider defined in JSON/);
  expect(unknown("goose", {}, goose("GOOSE_PROVIDER: anthropic\nGOOSE_LEAD_PROVIDER: openai\n"))).toMatch(/GOOSE_LEAD_PROVIDER to a second provider/);
  expect(ownRoute("goose", request("goose"), goose("GOOSE_PROVIDER: anthropic\nGOOSE_PLANNER_PROVIDER: anthropic\n"))).toEqual({ upstream: "https://api.anthropic.com" });
  expect(unknown("goose", {}, goose("GOOSE_PROVIDER: openai\nOPENAI_BASE_PATH: v1/responses\n"))).toMatch(/does not end in chat\/completions/);
  // OPENAI_BASE_URL outranks the file's OPENAI_HOST; without a path it gets /v1, with one it is used as it is.
  expect(ownRoute("goose", request("goose"), goose("GOOSE_PROVIDER: openai\nOPENAI_BASE_URL: https://gw.test/v1\nOPENAI_HOST: https://ignored.test\n"))).toEqual({ upstream: "https://gw.test/v1" });
  expect(ownRoute("goose", request("goose"), goose("GOOSE_PROVIDER: openai\nOPENAI_BASE_URL: https://gw.test\n"))).toEqual({ upstream: "https://gw.test/v1" });
  expect(ownRoute("goose", request("goose"), goose("GOOSE_PROVIDER: openai\nOPENAI_BASE_URL: https://gw.test/openai\n"))).toEqual({ upstream: "https://gw.test/openai" });
  expect(unknown("goose", {}, goose("GOOSE_PROVIDER: openai\nOPENAI_BASE_URL: 'https://gw.test/v1?api-version=1'\n"))).toMatch(/OPENAI_BASE_URL that is not a plain URL/);
  expect(unknown("goose", {}, goose("GOOSE_PROVIDER: openai\nOPENAI_HOST: 'https://gw.test?x=1'\n"))).toMatch(/not a plain URL/);
  // A setting the run passes in the environment outranks the file, as in Goose.
  expect(ownRoute("goose", request("goose", { passthroughEnv: ["OPENAI_HOST"] }), { ...goose("GOOSE_PROVIDER: openai\nOPENAI_BASE_URL: https://file.test/v1\n"), OPENAI_HOST: "https://other.test" })).toEqual({ upstream: "https://other.test/v1" });
  expect(ownRoute("goose", request("goose", { passthroughEnv: ["GOOSE_PROVIDER"] }), { ...goose("GOOSE_PROVIDER: openai\n"), GOOSE_PROVIDER: "anthropic" })).toEqual({ upstream: "https://api.anthropic.com" });
  expect(ownRoute("goose", request("goose"), { ...goose("GOOSE_PROVIDER: openai\n"), OPENAI_HOST: "https://not-passed.test" })).toEqual({ upstream: OPENAI_ENDPOINT });
  expect(unknown("goose", {}, goose(": : not yaml : ["))).toMatch(/cannot be read/);
  expect(ownRoute("goose", request("goose"), goose("GOOSE_TELEMETRY_ENABLED: true\n"))).toBeNull();
  expect(ownRoute("goose", request("goose"), { HOME: home(), PATH: "" })).toBeNull();
  // A hermetic run carries the same provider (tests/own-route-goose.test.ts), so it has the same route.
  expect(ownRoute("goose", request("goose", { hermetic: true }), goose("GOOSE_PROVIDER: openai\n"))).toEqual({ upstream: OPENAI_ENDPOINT });
});

test("openhands: the stored model and base URL of the agent and of its condenser are asked of litellm", () => {
  const stored = openhands({ ...llm({ model: "openai/some-model", base_url: "http://127.0.0.1:8001/v1" }),
    condenser: { llm: { model: "openai/small", base_url: "http://127.0.0.1:8001/v1", api_key: SECRET } } });
  expect(ownRoute("openhands", request("openhands"), stored)).toEqual({ upstream: "http://127.0.0.1:8001/v1" });
  expect(asked[0]!.script).toBe("openhands");
  expect(asked[0]!.models).toEqual([{ model: "openai/some-model", api_base: "http://127.0.0.1:8001/v1" }, { model: "openai/small", api_base: "http://127.0.0.1:8001/v1" }]);
  expect(JSON.stringify(asked[0]!.models)).not.toContain(SECRET);
  // Any provider litellm resolves, with or without a stored base URL.
  expect(ownRoute("openhands", request("openhands"), openhands(llm({ model: "anthropic/claude-sonnet-4-5" })))).toEqual({ upstream: "https://api.anthropic.com" });
  expect(ownRoute("openhands", request("openhands"), openhands(llm({ model: "gemini/gemini-2.5-pro", base_url: "" })))).toEqual({ upstream: "https://generativelanguage.googleapis.com/v1beta" });
});

test("openhands: with --model the environment replaces the stored model and base URL of both LLMs", () => {
  const stored = openhands({ ...llm({ model: "openai/some-model", base_url: "http://127.0.0.1:8001/v1" }), condenser: { llm: { model: "anthropic/small" } } });
  expect(ownRoute("openhands", request("openhands", { model: "openai/gpt" }), { ...stored, LLM_BASE_URL: "https://env.test/v1" })).toEqual({ upstream: "https://env.test/v1" });
  expect(asked.at(-1)!.models).toEqual([{ model: "openai/gpt", api_base: "https://env.test/v1" }, { model: "openai/gpt", api_base: "https://env.test/v1" }]);
  // Without --model the flag is not passed and the environment is not read.
  expect(ownRoute("openhands", request("openhands"), { ...stored, LLM_BASE_URL: "https://env.test/v1" })).toEqual({ upstream: "http://codemux-routed.invalid", routes: [
    { upstream: "http://127.0.0.1:8001/v1", path: "/chat/completions", model: null }, { upstream: "https://api.anthropic.com", path: "/v1/messages", model: null }] });
  // Both endpoints are the hosts --sandbox-provider-net allows.
  const adapter = getAdapter("openhands", { ...stored });
  expect(adapter.ownEndpoint(request("openhands"))).toEqual(["http://127.0.0.1:8001/v1", "https://api.anthropic.com"]);
  expect(providerNetTargets("openhands", adapter.ownEndpoint(request("openhands")) ?? undefined)).toMatchObject([{ host: "127.0.0.1", port: 8001 }, { host: "api.anthropic.com", port: 443 }]);
  // No stored settings: a run that names a model is configured from the environment alone.
  expect(ownRoute("openhands", request("openhands", { model: "openai/gpt" }), { HOME: home(), PATH: "", LLM_BASE_URL: "https://env.test/v1" })).toEqual({ upstream: "https://env.test/v1" });
});

test("openhands: the delivery replaces the base URL alone", () => {
  // Without a model the flag is new to the run: the ambient key and model it would start reading are removed.
  expect(ownRouteDelivery("openhands", LOCAL, [])).toEqual({ env: { LLM_BASE_URL: LOCAL }, omit: ["LLM_API_KEY", "LLM_MODEL"] });
  expect(ownRouteDelivery("openhands", LOCAL, ["LLM_MODEL"])).toEqual({ env: { LLM_BASE_URL: LOCAL }, omit: [] });
});

test("openhands: no route for unreadable settings, no settings, or a hermetic run", () => {
  expect(unknown("openhands", {}, { HOME: home({ ".openhands/agent_settings.json": "{" }), PATH: "" })).toMatch(/cannot be read/);
  expect(ownRoute("openhands", request("openhands"), { HOME: home(), PATH: "" })).toBeNull();
  // A hermetic run carries the stored llm block alone (tests/own-route-goose.test.ts): the agent's endpoint, no condenser.
  expect(ownRoute("openhands", request("openhands", { hermetic: true }), openhands({ ...llm({ model: "openai/m" }), condenser: { llm: { model: "anthropic/c" } } }))).toEqual({ upstream: OPENAI_ENDPOINT });
  const dir = home({ "agent_settings.json": JSON.stringify(llm({ model: "openai/m", base_url: "https://relocated.test/v1" })) });
  // A moved persistence directory counts when the run passes it to OpenHands (tests/review26-own-route.test.ts).
  expect(ownRoute("openhands", request("openhands", { passthroughEnv: ["OPENHANDS_PERSISTENCE_DIR"] }), { HOME: home(), OPENHANDS_PERSISTENCE_DIR: dir })).toEqual({ upstream: "https://relocated.test/v1" });
  expect(ownRoute("openhands", request("openhands"), { HOME: home(), OPENHANDS_PERSISTENCE_DIR: dir })).toBeNull();
});

const KNOWN: Array<[AgentId, () => NodeJS.ProcessEnv, Partial<RunRequest>, string]> = [
  ["aider", () => aiderEnv({ OPENAI_API_BASE: "https://gateway.test/v1" }), { model: "openai/some-model", passthroughEnv: ["OPENAI_API_BASE"] }, "gateway.test"],
  ["aider", () => aiderEnv(), { model: "anthropic/claude-sonnet-4-5" }, "api.anthropic.com"],
  ["goose", () => goose("GOOSE_PROVIDER: openai\nOPENAI_HOST: https://gw.test\n"), {}, "gw.test"],
  ["goose", () => goose("GOOSE_PROVIDER: anthropic\n"), {}, "api.anthropic.com"],
  ["goose", () => goose("GOOSE_PROVIDER: google\n"), {}, "generativelanguage.googleapis.com"],
  ["openhands", () => openhands(llm({ model: "openai/m", base_url: "https://oh.test/v1" })), {}, "oh.test"],
  ["openhands", () => openhands(llm({ model: "gemini/gemini-2.5-pro" })), {}, "generativelanguage.googleapis.com"],
];

for (const [agent, environment, extra, host] of KNOWN) {
  test(`${agent} on ${host}: --max-budget-usd is accepted, and the meter's URL reaches the harness`, async () => {
    const env = environment();
    const adapter = getAdapter(agent, env);
    const run = request(agent, { ...extra, maxBudgetUsd: 1 });
    const meter = openRunMeter(adapter, run, { networkRestricted: false, printOnly: false });
    expect(meter).not.toBeNull();
    open.push(meter!);
    expect(() => adapter.validateRunRequest({ ...run, sandboxed: true, autonomy: "read-only" })).not.toThrow(/spend limit|max-budget-usd/);
    const local = defaultMeterUrl(env, agent)!;
    expect(local).toStartWith("http://127.0.0.1:");
    expect(adapter.ownRouteLocal()).toBe(local);
    const child = adapter.buildExecutionEnv({}, run.passthroughEnv);
    if (agent === "goose") expect(host === "gw.test" ? child.OPENAI_HOST : host === "api.anthropic.com" ? child.ANTHROPIC_HOST : child.GOOGLE_HOST).toBe(host === "gw.test" ? new URL(local).origin : local);
    if (agent === "openhands") expect(child.LLM_BASE_URL).toBe(local);
    expect(JSON.stringify(adapter.ownRouteEnv())).not.toContain(SECRET);
    await meter!.close();
    expect(adapter.ownRouteEnv()).toEqual({});
    expect(adapter.buildExecutionEnv({}, run.passthroughEnv).LLM_BASE_URL).toBeUndefined();
  });

  test(`${agent} on ${host}: without a limit the meter still opens for the served model, where the harness names none`, () => {
    const adapter = getAdapter(agent, environment());
    const meter = openRunMeter(adapter, request(agent, extra), { networkRestricted: false, printOnly: false });
    if (meter !== null) open.push(meter);
    expect(meter !== null).toBe(agent !== "goose");
  });

  test(`${agent} on ${host}: --sandbox-provider-net takes its one host from the own endpoint`, () => {
    const adapter = getAdapter(agent, environment());
    const endpoint = adapter.ownEndpoint(request(agent, extra));
    expect(providerNetTargets(agent, endpoint ?? undefined)).toEqual([{ host, port: 443 }]);
    expect(() => providerNetTargets(agent, undefined)).toThrow(/needs a provider override/);
  });
}

const UNKNOWN: Array<[AgentId, () => NodeJS.ProcessEnv, Partial<RunRequest>, RegExp]> = [
  ["aider", () => aiderEnv(), { model: "bedrock/anthropic.claude" }, /this run has none: the model bedrock\/anthropic.claude is served by bedrock, which signs each request/],
  ["aider", () => aiderEnv(), { model: "vertex_ai/gemini" }, /this run has none: for the model vertex_ai\/gemini, litellm builds no request/],
  ["goose", () => goose("GOOSE_PROVIDER: aws_bedrock\n"), {}, /this run has none: Goose's config.yaml selects the provider "aws_bedrock"/],
  ["aider", () => aiderEnv(), { model: "embedder/e" }, /this run has none: the model embedder\/e is served by embedder, whose requests \(\/embed\) are in a format the meter does not read/],
  ["openhands", () => openhands(llm({ model: "bedrock/anthropic.claude" })), {}, /this run has none: the model bedrock\/anthropic.claude is served by bedrock/],
];

for (const [agent, environment, extra, refusal] of UNKNOWN) {
  test(`${agent} with ${extra.model ?? "its stored provider"}: --max-budget-usd is refused with the cause, and no meter opens`, () => {
    const adapter = getAdapter(agent, environment());
    const run = request(agent, { ...extra, maxBudgetUsd: 1 });
    expect(openRunMeter(adapter, run, { networkRestricted: false, printOnly: false })).toBeNull();
    expect(() => adapter.validateRunRequest({ ...run, sandboxed: true, autonomy: "read-only" })).toThrow(refusal);
    expect(adapter.ownEndpoint(run)).toBeNull();
  });
}

test("a harness with no configuration at all keeps the plain refusal", () => {
  const adapter = getAdapter("goose", { HOME: home(), PATH: "" }).forMeteredCommand();
  expect(() => adapter.validateRunRequest({ ...request("goose", { maxBudgetUsd: 1 }), sandboxed: true, autonomy: "read-only" }))
    .toThrow("goose has no spend limit flag; --max-budget-usd is unsupported");
});
