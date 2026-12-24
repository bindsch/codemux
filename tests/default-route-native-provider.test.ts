/** The default-route meter keeps the route the operator's own harness
 * config selects (review round 8): a codex `model_provider` or an opencode
 * `provider.<id>.options.baseURL` is metered in place, and a route codemux
 * cannot read gets no meter and a refused --max-budget-usd. Fixtures only:
 * no harness and no model is started. */
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { CODEX_CHATGPT_ENDPOINT, CODEX_METER_PROVIDER_ID, codexDefaultRoute } from "../src/codex-default-route.js";
import { opencodeDefaultRouteRefusal, opencodeDefaultRouteUpstream } from "../src/opencode-default-route.js";
import { openRunMeter, type RunMeter } from "../src/provider-meter/launch.js";
import type { RunRequest } from "../src/types.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-native-route-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const open: RunMeter[] = [];
afterEach(async () => { for (const meter of open.splice(0)) await meter.close(); });
const file = (path: string, value: unknown) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value)); };
let count = 0;
const dir = (name: string) => { const made = join(root, `${name}-${count++}`); mkdirSync(made, { recursive: true }); return made; };
const launch = { networkRestricted: false, printOnly: true };

const COMPANY = 'model_provider = "company"\n[model_providers.company]\nname = "Company"\nbase_url = "https://llm.company.invalid/v1"\nenv_key = "COMPANY_KEY"\nwire_api = "chat"\n';

/** A codex adapter over a home whose config.toml holds `config`, run from an empty project. */
function codex(config: string | null, extra: NodeJS.ProcessEnv = {}) {
  const home = dir("codex"), cwd = dir("project");
  if (config !== null) file(join(home, ".codex", "config.toml"), config);
  const env = { PATH: "", HOME: home, CODEX_HOME: join(home, ".codex"), ...extra };
  const request: RunRequest = { agent: "codex", prompt: "p", autonomy: "high", cwd };
  return { adapter: () => getAdapter("codex", env), env, request, home: join(home, ".codex"), cwd };
}

test("codex: the operator's model provider is metered in place, never replaced by codemux's own entry", () => {
  const { adapter, request } = codex(COMPANY);
  expect(adapter().defaultRouteUpstream(request)).toBe("https://llm.company.invalid/v1");
  const metered = adapter();
  const meter = openRunMeter(metered, request, launch);
  expect(meter).not.toBeNull();
  open.push(meter!);
  const argv = metered.buildRunCommand(request);
  // Only the endpoint of the operator's entry moves; its key variable, wire and name stay the file's.
  expect(argv[argv.indexOf('model_providers.company.base_url="http://127.0.0.1:0/v1"') - 1]).toBe("-c");
  expect(argv).toContain("model_providers.company.supports_websockets=false");
  expect(argv).toContain("features.enable_request_compression=false");
  expect(argv.join(" ")).not.toContain(CODEX_METER_PROVIDER_ID);
  expect(argv.some((value) => value.startsWith("model_provider="))).toBe(false);
  // The limit is kept on that route.
  expect(() => adapter().forMeteredCommand().validateRunRequest({ ...request, maxBudgetUsd: 1 })).not.toThrow();
});

test("codex: a profile's provider and a moved built-in endpoint are followed", () => {
  const profiled = codex(`profile = "work"\n[profiles.work]\nmodel_provider = "company"\n${COMPANY.slice(COMPANY.indexOf("[model_providers"))}`);
  expect(codexDefaultRoute(profiled.home, profiled.env)).toEqual({ route: { upstream: "https://llm.company.invalid/v1", provider: "company" } });
  const moved = codex('openai_base_url = "https://proxy.company.invalid/v1"\n');
  expect(codexDefaultRoute(moved.home, moved.env)).toEqual({ route: { upstream: "https://proxy.company.invalid/v1", provider: null } });
  const plain = codex('model = "gpt-5"\nmodel_provider = "openai"\n');
  expect(codexDefaultRoute(plain.home, plain.env)).toEqual({ route: { upstream: CODEX_CHATGPT_ENDPOINT, provider: null } });
  // A hermetic run's private home holds no operator config: the built-in route.
  const hermetic = codex(COMPANY);
  expect(hermetic.adapter().defaultRouteUpstream({ ...hermetic.request, hermetic: true })).toBe(CODEX_CHATGPT_ENDPOINT);
});

test("codex: a route codemux cannot read gets no meter, and --max-budget-usd is refused with the cause", () => {
  const unknown: Array<[ReturnType<typeof codex>, string]> = [
    [codex('model_provider = "ollama"\n'), 'selects the model provider "ollama", whose endpoint the file does not state'],
    [codex('model_provider = "a.b"\n[model_providers."a.b"]\nbase_url = "https://x.invalid/v1"\n'), "names a model provider codemux cannot address"],
    [codex('model_provider = "creds"\n[model_providers.creds]\nbase_url = "https://user:secret@x.invalid/v1"\n'), "whose endpoint the file does not state"],
    [codex('profile = "missing"\n'), "selects a profile it does not define"],
    [codex("model_provider = \n"), "cannot be read as TOML"],
    [codex('openai_base_url = "ftp://x.invalid"\n'), "sets an openai_base_url codemux cannot forward to"],
    [codex(null, { OPENAI_BASE_URL: "https://x.invalid/v1" }), "OPENAI_BASE_URL is set"],
  ];
  // A project layer that sets the provider: Codex merges it over the operator's file.
  const layered = codex(null);
  mkdirSync(join(layered.cwd, ".git"));
  file(join(layered.cwd, ".codex", "config.toml"), 'model_provider = "company"\n');
  unknown.push([layered, "the project config"]);
  for (const [made, reason] of unknown) {
    const { adapter, request } = made;
    expect(adapter().defaultRouteUpstream(request)).toBeNull();
    expect(adapter().defaultRouteRefusal(request)).toContain(reason);
    // No meter, and the run's command is the operator's own route: nothing of codemux's in it.
    expect(openRunMeter(adapter(), request, launch)).toBeNull();
    const argv = adapter().buildRunCommand(request).join(" ");
    expect(argv).not.toContain(CODEX_METER_PROVIDER_ID);
    expect(argv).not.toContain("model_providers");
    // Never an unmetered run under a limit.
    const refusal = (() => { try { adapter().forMeteredCommand().validateRunRequest({ ...request, maxBudgetUsd: 1 }); return ""; } catch (error) { return (error as Error).message; } })();
    expect(refusal).toContain("codex keeps --max-budget-usd through codemux's provider meter, and this run has none: ");
    expect(refusal).toContain(reason);
  }
  // A project layer without a route key changes nothing.
  const quiet = codex(null);
  mkdirSync(join(quiet.cwd, ".git"));
  file(join(quiet.cwd, ".codex", "config.toml"), 'model = "gpt-5"\n');
  expect(quiet.adapter().defaultRouteUpstream(quiet.request)).toBe(CODEX_CHATGPT_ENDPOINT);
});

/** An opencode home with a catalog entry for `alpha` and the given config files. */
function opencode(files: Record<string, unknown> = {}, extra: NodeJS.ProcessEnv = {}) {
  const home = dir("opencode"), cwd = dir("project");
  file(join(home, ".cache/opencode/models.json"), { alpha: { api: "https://alpha.invalid/v4" } });
  for (const [path, value] of Object.entries(files)) file(join(path.startsWith("cwd:") ? cwd : home, path.replace(/^cwd:/, "")), value);
  const env = { PATH: "", HOME: home, ...extra };
  const request: RunRequest = { agent: "opencode", prompt: "p", autonomy: "high", model: "alpha/model-1", cwd };
  return { adapter: () => getAdapter("opencode", env), env, request, cwd };
}

test("opencode: an endpoint the operator's config gives the provider is the meter's upstream, not the catalog's", () => {
  const gateway = { provider: { alpha: { options: { baseURL: "https://gateway.company.invalid/v1" } } } };
  for (const files of [{ ".config/opencode/opencode.json": gateway },
    { ".config/opencode/opencode.jsonc": `// the company gateway\n${JSON.stringify(gateway)}` },
    { "cwd:opencode.json": gateway }, { "cwd:.opencode/opencode.json": gateway },
    { ".config/opencode/opencode.json": gateway, "cwd:opencode.json": gateway }]) {
    const { adapter, request } = opencode(files);
    expect(adapter().defaultRouteUpstream(request)).toBe("https://gateway.company.invalid/v1");
    expect(adapter().defaultRouteRefusal(request)).toBeNull();
  }
  // Another provider's endpoint does not move this one's; a hermetic run reads no operator layer.
  const other = opencode({ ".config/opencode/opencode.json": { provider: { beta: { options: { baseURL: "https://beta.invalid/v1" } } } } });
  expect(other.adapter().defaultRouteUpstream(other.request)).toBe("https://alpha.invalid/v4");
  const hermetic = opencode({ ".config/opencode/opencode.json": gateway });
  expect(hermetic.adapter().defaultRouteUpstream({ ...hermetic.request, hermetic: true })).toBe("https://alpha.invalid/v4");
  // A file named by OPENCODE_CONFIG counts as a layer.
  const named = opencode({ "named.json": gateway });
  expect(opencodeDefaultRouteUpstream("alpha/m", { ...named.env, OPENCODE_CONFIG: join(named.env.HOME, "named.json") })).toBe("https://gateway.company.invalid/v1");
});

test("opencode: a route codemux cannot resolve gets no meter, and --max-budget-usd is refused with the cause", () => {
  const cases: Array<[ReturnType<typeof opencode>, string]> = [
    [opencode({ ".config/opencode/opencode.json": { provider: { alpha: { api: "https://moved.invalid/v1" } } } }), "sets provider.alpha.api"],
    [opencode({ ".config/opencode/opencode.json": { provider: { alpha: { options: { baseURL: "https://one.invalid/v1" } } } },
      "cwd:opencode.json": { provider: { alpha: { options: { baseURL: "https://two.invalid/v1" } } } } }), "in a way codemux cannot resolve"],
    [opencode({ ".config/opencode/opencode.json": { provider: { alpha: { options: { baseURL: "{env:GATEWAY_URL}" } } } } }), "in a way codemux cannot resolve"],
    [opencode({ ".config/opencode/opencode.json": "{ not json" }), "cannot be read"],
    [opencode({}, { OPENCODE_CONFIG_CONTENT: "{}" }), "OPENCODE_CONFIG_CONTENT is set"],
  ];
  for (const [made, reason] of cases) {
    const { adapter, request, env } = made;
    expect(adapter().defaultRouteUpstream(request)).toBeNull();
    expect(opencodeDefaultRouteRefusal(request.model, env, undefined, { cwd: request.cwd })).toContain(reason);
    expect(openRunMeter(adapter(), request, launch)).toBeNull();
    expect(() => adapter().forMeteredCommand().validateRunRequest({ ...request, maxBudgetUsd: 1 }))
      .toThrow("opencode keeps --max-budget-usd through codemux's provider meter, and this run has none: ");
  }
});
