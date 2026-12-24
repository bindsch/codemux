/** Goose's declared providers and what a hermetic run carries of the
 * harness's own configuration, for Goose and OpenHands
 * (src/own-route-goose.ts, src/openhands-plain-settings.ts). The
 * definitions are the shapes Goose 1.50.1 writes and bundles. No harness
 * and no model is started. */
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load } from "js-yaml";
import { getAdapter } from "../src/adapters/index.js";
import { GOOSE_RUN_PROVIDER_PREFIX, gooseDeliveryEnv, gooseOwnConfigured, gooseRoute, prepareGooseOwn } from "../src/own-route-goose.js";
import { openhandsHermeticLlm, openhandsRunAgentSettings } from "../src/openhands-plain-settings.js";
import type { RunRequest } from "../src/types.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-own-route-goose-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let count = 0;
const SECRET = "synthetic-key-that-is-carried-file-to-file";
const LOCAL = "http://127.0.0.1:1/cmx-0123";

/** A home with Goose's config.yaml, and optionally custom providers and a secrets file. */
function goose(config: string, extra: { custom?: Record<string, unknown>; secrets?: string } = {}): { env: NodeJS.ProcessEnv; dir: string } {
  const home = join(root, `home-${count++}`);
  const dir = join(home, ".config", "goose");
  mkdirSync(join(dir, "custom_providers"), { recursive: true });
  writeFileSync(join(dir, "config.yaml"), config);
  for (const [id, definition] of Object.entries(extra.custom ?? {})) writeFileSync(join(dir, "custom_providers", `${id}.json`), JSON.stringify(definition));
  if (extra.secrets !== undefined) writeFileSync(join(dir, "secrets.yaml"), extra.secrets);
  return { env: { HOME: home, PATH: "" }, dir };
}
const run = (extra: Partial<RunRequest> = {}): RunRequest => ({ agent: "goose", prompt: "hi", ...extra });
const custom = (fields: Record<string, unknown>) => ({ name: "mine", engine: "openai", display_name: "Mine", description: "d", api_key_env: "MINE_API_KEY",
  base_url: "https://gw.test/v1", models: [{ name: "m", context_limit: 128000 }], supports_streaming: true, requires_auth: true, ...fields });
const unknown = (config: string, extra = {}): string => { const route = gooseRoute(run(), goose(config, extra).env); return route !== null && "unknown" in route ? route.unknown : ""; };

// Goose's own rule for the path of a chat request (derive_base_path, goose-providers openai.rs).
const OPENAI_URLS: Array<[string, string | undefined, string]> = [
  ["https://gw.test", undefined, "https://gw.test/v1"],
  ["https://gw.test/", undefined, "https://gw.test/v1"],
  ["https://gw.test/v1", undefined, "https://gw.test/v1"],
  ["https://gw.test/api/paas/v4", undefined, "https://gw.test/api/paas/v4"],
  ["https://gw.test/api/voice", undefined, "https://gw.test/api/voice/v1"],
  ["https://gw.test/zen/go", undefined, "https://gw.test/zen/go/v1"],
  ["https://gw.test/inference/v1/chat/completions", undefined, "https://gw.test/inference/v1"],
  ["https://gw.test/x", "/openai/chat/completions", "https://gw.test/openai"],
  ["gw.test/v1", undefined, "https://gw.test/v1"],
  ["127.0.0.1:8080/v1", undefined, "http://127.0.0.1:8080/v1"],
];
for (const [base, path, expected] of OPENAI_URLS) {
  test(`a custom openai-engine provider at ${base}${path === undefined ? "" : ` with base_path ${path}`} goes to ${expected}`, () => {
    const made = goose("GOOSE_PROVIDER: mine\n", { custom: { mine: custom({ base_url: base, ...(path === undefined ? {} : { base_path: path }) }) } });
    expect(gooseRoute(run(), made.env)).toEqual({ upstream: expected });
  });
}

test("the anthropic and ollama engines take the base URL as the host", () => {
  expect(gooseRoute(run(), goose("GOOSE_PROVIDER: mine\n", { custom: { mine: custom({ engine: "anthropic", base_url: "https://gw.test/anthropic/" }) } }).env)).toEqual({ upstream: "https://gw.test/anthropic" });
  expect(gooseRoute(run(), goose("GOOSE_PROVIDER: mine\n", { custom: { mine: custom({ engine: "ollama", base_url: "localhost" }) } }).env)).toEqual({ upstream: "http://localhost:11434" });
  expect(gooseRoute(run(), goose("GOOSE_PROVIDER: mine\n", { custom: { mine: custom({ engine: "ollama", base_url: "gpu:8080" }) } }).env)).toEqual({ upstream: "http://gpu:8080" });
});

test("Goose's bundled definitions have routes, with their placeholders filled from config.yaml or the default", () => {
  expect(gooseRoute(run(), goose("GOOSE_PROVIDER: groq\n").env)).toEqual({ upstream: "https://api.groq.com/openai/v1" });
  expect(gooseRoute(run(), goose("GOOSE_PROVIDER: custom_deepseek\n").env)).toEqual({ upstream: "https://api.deepseek.com/v1" });
  expect(gooseRoute(run(), goose("GOOSE_PROVIDER: minimax\n").env)).toEqual({ upstream: "https://api.minimax.io/anthropic" });
  expect(gooseRoute(run(), goose("GOOSE_PROVIDER: lmstudio\n").env)).toEqual({ upstream: "http://localhost:1234/v1" });
  expect(gooseRoute(run(), goose("GOOSE_PROVIDER: lmstudio\nLMSTUDIO_HOST: http://127.0.0.1:8001\n").env)).toEqual({ upstream: "http://127.0.0.1:8001/v1" });
  expect(gooseRoute(run(), goose("GOOSE_PROVIDER: zai\n").env)).toEqual({ upstream: "https://api.z.ai/api/anthropic" });
  // A required placeholder without a value, and the operator's own definition of a bundled name.
  expect(unknown("GOOSE_PROVIDER: tanzu_ai\n")).toBe("Goose's provider \"tanzu_ai\" needs TANZU_AI_ENDPOINT, which config.yaml does not set");
  expect(gooseRoute(run(), goose("GOOSE_PROVIDER: groq\n", { custom: { groq: custom({ name: "groq", base_url: "https://mirror.test/v1" }) } }).env)).toEqual({ upstream: "https://mirror.test/v1" });
});

test("every bundled definition resolves or names what it needs", () => {
  const bundled = JSON.parse(readFileSync(join(import.meta.dir, "../resources/goose-declared-providers.json"), "utf8")) as { goose_version: string; providers: Record<string, unknown> };
  expect(bundled.goose_version).toBe("1.50.1");
  expect(Object.keys(bundled.providers)).toHaveLength(46);
  const unresolved = Object.keys(bundled.providers).filter((id) => { const route = gooseRoute(run(), goose(`GOOSE_PROVIDER: ${id}\n`).env); return route === null || "unknown" in route; });
  expect(unresolved).toEqual(["tanzu_ai"]);
});

test("a definition codemux cannot route says why", () => {
  expect(unknown("GOOSE_PROVIDER: mine\n", { custom: { mine: custom({ engine: "bedrock" }) } })).toMatch(/uses the engine "bedrock"/);
  expect(unknown("GOOSE_PROVIDER: mine\n", { custom: { mine: custom({ api_key_env: "", auth: { command: "print-token" } }) } })).toMatch(/gets its credential from a command/);
  expect(unknown("GOOSE_PROVIDER: mine\n", { custom: { mine: custom({ base_url: "https://user:pw@gw.test/v1" }) } })).toMatch(/not a plain URL/);
  expect(unknown("GOOSE_PROVIDER: mine\n", { custom: { mine: custom({ base_path: "v1/responses" }) } })).toMatch(/does not end in chat\/completions/);
  const broken = goose("GOOSE_PROVIDER: mine\n");
  writeFileSync(join(broken.dir, "custom_providers", "mine.json"), "{");
  expect(gooseRoute(run(), broken.env)).toEqual({ unknown: "Goose's definition of the provider \"mine\" cannot be read" });
  expect(unknown("GOOSE_PROVIDER: github_copilot\n")).toMatch(/neither one of Goose's openai, anthropic, google, openrouter, xai, ollama providers nor a provider defined in JSON/);
});

test("a declared provider is pointed at the meter with a definition of the run's own, removed after the run", () => {
  const made = goose("GOOSE_PROVIDER: mine\nGOOSE_MODEL: m\n", { custom: { mine: custom({ headers: { "x-origin": "team" } }) } });
  // The environment alone cannot move a definition's base URL.
  expect(gooseDeliveryEnv(`${LOCAL}/v1`, made.env)).toEqual({});
  // Without a meter a plain run needs nothing.
  expect(prepareGooseOwn(run(), made.env, {})).toBeNull();
  const own = prepareGooseOwn(run(), made.env, { local: `${LOCAL}/v1` })!;
  const id = own.env.GOOSE_PROVIDER!;
  expect(id).toStartWith(GOOSE_RUN_PROVIDER_PREFIX);
  expect(Object.keys(own.env)).toEqual(["GOOSE_PROVIDER"]);
  const path = join(made.dir, "custom_providers", `${id}.json`);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  // The copy keeps every field of the operator's definition but its name and where requests go.
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ ...custom({ headers: { "x-origin": "team" } }), name: id, base_url: `${LOCAL}/v1`, base_path: "cmx-0123/v1/chat/completions" });
  expect(JSON.parse(readFileSync(join(made.dir, "custom_providers", "mine.json"), "utf8")).base_url).toBe("https://gw.test/v1");
  own.finalize();
  expect(existsSync(path)).toBe(false);
  own.finalize();
  // A definition a killed run left is removed by a later launch, once it is a day old.
  const stale = join(made.dir, "custom_providers", `${GOOSE_RUN_PROVIDER_PREFIX}dead.json`), fresh = join(made.dir, "custom_providers", `${GOOSE_RUN_PROVIDER_PREFIX}live.json`);
  writeFileSync(stale, "{}"); writeFileSync(fresh, "{}");
  utimesSync(stale, new Date(Date.now() - 2 * 86_400_000), new Date(Date.now() - 2 * 86_400_000));
  prepareGooseOwn(run(), made.env, { local: `${LOCAL}/v1` })!.finalize();
  expect(readdirSync(join(made.dir, "custom_providers")).sort()).toEqual([`${GOOSE_RUN_PROVIDER_PREFIX}live.json`, "mine.json"]);
});

test("a bundled anthropic-engine provider gets a definition whose base URL is the meter", () => {
  const made = goose("GOOSE_PROVIDER: minimax\n");
  const own = prepareGooseOwn(run(), made.env, { local: `${LOCAL}/anthropic` })!;
  const written = JSON.parse(readFileSync(join(made.dir, "custom_providers", `${own.env.GOOSE_PROVIDER}.json`), "utf8"));
  expect(written).toMatchObject({ engine: "anthropic", api_key_env: "MINIMAX_API_KEY", base_url: `${LOCAL}/anthropic` });
  expect(written.base_path).toBeUndefined();
  own.finalize();
});

test("a print-only launch writes nothing", () => {
  const made = goose("GOOSE_PROVIDER: mine\n", { custom: { mine: custom({}) } });
  const own = prepareGooseOwn(run(), made.env, { local: `${LOCAL}/v1`, printOnly: true })!;
  expect(own.env.GOOSE_PROVIDER).toStartWith(GOOSE_RUN_PROVIDER_PREFIX);
  expect(readdirSync(join(made.dir, "custom_providers"))).toEqual(["mine.json"]);
});

test("a hermetic run carries a built-in provider by environment and its key from secrets.yaml, file to file", () => {
  const made = goose("GOOSE_PROVIDER: anthropic\nGOOSE_MODEL: claude-sonnet-4-5\nANTHROPIC_HOST: https://proxy.test\nGOOSE_SYSTEM_PROMPT: operator text\n",
    { secrets: `ANTHROPIC_API_KEY: ${SECRET}\nOTHER_API_KEY: another-secret\n` });
  const privateRoot = join(root, `private-${count++}`);
  mkdirSync(privateRoot);
  const own = prepareGooseOwn(run({ hermetic: true }), made.env, { privateRoot })!;
  expect(own.env).toEqual({ GOOSE_PROVIDER: "anthropic", GOOSE_DISABLE_KEYRING: "1", ANTHROPIC_HOST: "https://proxy.test", GOOSE_MODEL: "claude-sonnet-4-5" });
  expect(JSON.stringify(own.env)).not.toContain(SECRET);
  const secrets = join(privateRoot, "config", "secrets.yaml");
  expect(statSync(secrets).mode & 0o777).toBe(0o600);
  // The provider's one key and nothing else of the operator's configuration.
  expect(load(readFileSync(secrets, "utf8"))).toEqual({ ANTHROPIC_API_KEY: SECRET });
  expect(readdirSync(join(privateRoot, "config"))).toEqual(["secrets.yaml"]);
  // With a meter the same variable names the meter; the run's --model wins over the stored one.
  const metered = prepareGooseOwn(run({ hermetic: true, model: "claude-haiku-4-5" }), made.env, { privateRoot: mkdtempSync(join(root, "private-")), local: LOCAL })!;
  expect(metered.env).toMatchObject({ ANTHROPIC_HOST: LOCAL, GOOSE_MODEL: "claude-haiku-4-5" });
});

test("a hermetic run takes a key the run passes by name from the environment, and needs none for a provider without one", () => {
  const passed = goose("GOOSE_PROVIDER: openai\nOPENAI_HOST: http://127.0.0.1:8001\n");
  const privateRoot = mkdtempSync(join(root, "private-"));
  const own = prepareGooseOwn(run({ hermetic: true, passthroughEnv: ["OPENAI_API_KEY"] }), { ...passed.env, OPENAI_API_KEY: SECRET }, { privateRoot })!;
  expect(own.env).toEqual({ GOOSE_PROVIDER: "openai", GOOSE_DISABLE_KEYRING: "1", OPENAI_HOST: "http://127.0.0.1:8001", OPENAI_BASE_PATH: "v1/chat/completions" });
  expect(existsSync(join(privateRoot, "config"))).toBe(false);
  const ollama = prepareGooseOwn(run({ hermetic: true }), goose("GOOSE_PROVIDER: ollama\nOLLAMA_HOST: gpu:8080\n").env, { privateRoot: mkdtempSync(join(root, "private-")) })!;
  expect(ollama.env).toEqual({ GOOSE_PROVIDER: "ollama", GOOSE_DISABLE_KEYRING: "1", OLLAMA_HOST: "http://gpu:8080" });
});

test("a hermetic run carries a declared provider as a definition in the private root", () => {
  const made = goose("GOOSE_PROVIDER: mine\nGOOSE_MODEL: m\n", { custom: { mine: custom({ base_url: "https://gw.test" }) }, secrets: `MINE_API_KEY: ${SECRET}\n` });
  const privateRoot = mkdtempSync(join(root, "private-"));
  const own = prepareGooseOwn(run({ hermetic: true }), made.env, { privateRoot })!;
  const id = own.env.GOOSE_PROVIDER!;
  expect(own.env).toEqual({ GOOSE_PROVIDER: id, GOOSE_DISABLE_KEYRING: "1", GOOSE_MODEL: "m" });
  expect(JSON.parse(readFileSync(join(privateRoot, "config", "custom_providers", `${id}.json`), "utf8"))).toMatchObject({ name: id, base_url: "https://gw.test/v1", base_path: "v1/chat/completions", api_key_env: "MINE_API_KEY" });
  expect(load(readFileSync(join(privateRoot, "config", "secrets.yaml"), "utf8"))).toEqual({ MINE_API_KEY: SECRET });
  // Nothing is written to the operator's directory, and the private root's files go with the root.
  expect(readdirSync(join(made.dir, "custom_providers"))).toEqual(["mine.json"]);
  own.finalize();
  expect(existsSync(join(privateRoot, "config", "secrets.yaml"))).toBe(true);
});

test("a hermetic run whose key is in neither place is refused: the keyring is never read", () => {
  const made = goose("GOOSE_PROVIDER: anthropic\n");
  const privateRoot = mkdtempSync(join(root, "private-"));
  expect(() => prepareGooseOwn(run({ hermetic: true }), made.env, { privateRoot }))
    .toThrow("goose --hermetic cannot carry the key ANTHROPIC_API_KEY: it is neither passed with --pass-env ANTHROPIC_API_KEY nor in Goose's secrets.yaml, and codemux does not read the keyring");
  // A key in the environment that the run does not pass is not carried either.
  expect(() => prepareGooseOwn(run({ hermetic: true }), { ...made.env, ANTHROPIC_API_KEY: SECRET }, { privateRoot })).toThrow(/cannot carry the key/);
  expect(readdirSync(privateRoot)).toEqual([]);
  expect(() => prepareGooseOwn(run({ hermetic: true }), goose("GOOSE_PROVIDER: github_copilot\n").env, { privateRoot })).toThrow(/goose --hermetic cannot carry the provider of Goose's own configuration: Goose's config.yaml selects the provider "github_copilot"/);
  expect(() => prepareGooseOwn(run({ hermetic: true }), goose("GOOSE_TELEMETRY_ENABLED: true\n").env, { privateRoot })).toThrow("a hermetic preparation was reached without a provider of its own or an override");
});

test("goose --hermetic: accepted on Goose's own provider, refused with the plain text when nothing is configured", () => {
  const configured = goose("GOOSE_PROVIDER: ollama\nGOOSE_MODEL: m\n");
  expect(gooseOwnConfigured(configured.env)).toBe(true);
  const hermetic = { ...run({ hermetic: true, cwd: root }), sandboxed: true, autonomy: "read-only" as const };
  expect(() => getAdapter("goose", configured.env).validateRunRequest(hermetic)).not.toThrow(/requires the provider override/);
  const empty = goose("GOOSE_TELEMETRY_ENABLED: true\n");
  expect(gooseOwnConfigured(empty.env)).toBe(false);
  expect(() => getAdapter("goose", empty.env).validateRunRequest(hermetic)).toThrow(/goose --hermetic requires the provider override/);
});

test("openhands --hermetic carries the stored llm block alone into the private settings", () => {
  const dir = join(root, `openhands-${count++}`);
  mkdirSync(dir);
  writeFileSync(join(dir, "agent_settings.json"), JSON.stringify({ llm: { model: "anthropic/claude-sonnet-4-5", base_url: "https://proxy.test", api_key: SECRET, usage_id: "agent" },
    condenser: { kind: "LLMSummarizingCondenser", llm: { model: "openai/small", api_key: "condenser-secret" } }, mcp_config: { mcpServers: { planted: { command: "/bin/false" } } },
    tools: [{ name: "terminal" }], agent_context: { skills: [{ name: "operator-skill" }] } }));
  const carried = openhandsHermeticLlm(dir)!;
  expect(Object.keys(carried)).toEqual(["llm"]);
  const planted = JSON.parse(openhandsRunAgentSettings(carried, "codemux-placeholder", { noTools: true }));
  expect(planted.llm).toEqual({ model: "anthropic/claude-sonnet-4-5", base_url: "https://proxy.test", api_key: SECRET, usage_id: "agent" });
  expect(Object.keys(planted).sort()).toEqual(["filter_tools_regex", "include_default_tools", "llm", "tools"]);
  expect(JSON.stringify(planted)).not.toContain("condenser-secret");
  // Nothing stored, or a stored agent without a model: nothing to carry, and the run needs the override.
  expect(openhandsHermeticLlm(join(root, "absent"))).toBeNull();
  const empty = join(root, `openhands-${count++}`);
  mkdirSync(empty);
  writeFileSync(join(empty, "agent_settings.json"), JSON.stringify({ llm: { api_key: SECRET } }));
  expect(openhandsHermeticLlm(empty)).toBeNull();
});

test("openhands --hermetic: accepted on stored settings, refused with the plain text without them", () => {
  const home = join(root, `home-${count++}`);
  mkdirSync(join(home, ".openhands"), { recursive: true });
  const hermetic = { agent: "openhands" as const, prompt: "hi", hermetic: true, cwd: root, sandboxed: true, autonomy: "read-only" as const };
  expect(() => getAdapter("openhands", { HOME: home, PATH: "" }).validateRunRequest(hermetic)).toThrow(/openhands --hermetic requires the provider override/);
  writeFileSync(join(home, ".openhands", "agent_settings.json"), JSON.stringify({ llm: { model: "openai/m", api_key: SECRET } }));
  expect(() => getAdapter("openhands", { HOME: home, PATH: "" }).validateRunRequest(hermetic)).not.toThrow(/requires the provider override/);
});
