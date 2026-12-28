// A caller-owned Kimi home shared the operator's tokens and no model list,
// so the first turn of `session --harness-home` failed with
// `No model configured` (Kimi 2.10.0 and 2.11.0, live 2026-12-24).
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { kimiLoginConfig } from "../src/kimi-hermetic.js";
import { loginOnlyConfig, seedKimiCallerConfig } from "../src/session/kimi-caller-config.js";

/** Whether the operator config is held back: it has something a login does not write. */
const holdsProviderKey = (config: string): boolean => loginOnlyConfig(config) === null;

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const OPERATOR_CONFIG = [
  'default_model = "fixture/model-a"',
  "telemetry = false",
  "[loop_control]",
  "max_steps_per_turn = 7",
  '[providers."managed:fixture"]',
  'type = "kimi"',
  'api_key = ""',
  '[models."fixture/model-a"]',
  'provider = "managed:fixture"',
  'model = "model-a"',
  'capabilities = [ "tool_use" ]',
  "[[hooks]]",
  'event = "PreToolUse"',
  'command = "operator-hook"',
  "",
].join("\n");

function fixture(config: string | null = OPERATOR_CONFIG) {
  mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/kimi-caller-config-")));
  roots.push(root);
  const operator = join(root, "operator", ".kimi-code"), caller = join(root, "caller", ".kimi-code");
  for (const path of [operator, caller]) mkdirSync(path, { recursive: true, mode: 0o700 });
  if (config !== null) writeFileSync(join(operator, "config.toml"), config, { mode: 0o600 });
  return { operator, caller, path: join(caller, "config.toml") };
}

test("a fresh caller home gets the login keys and no other operator setting", () => {
  const f = fixture();
  expect(seedKimiCallerConfig(f.operator, f.caller)).toBe(true);
  expect(Bun.TOML.parse(readFileSync(f.path, "utf8"))).toEqual({
    default_model: "fixture/model-a",
    providers: { "managed:fixture": { type: "kimi", api_key: "" } },
    models: { "fixture/model-a": { provider: "managed:fixture", model: "model-a", capabilities: ["tool_use"] } },
  });
  expect(statSync(f.path).mode & 0o777).toBe(0o600);
  // No staging file is left beside it.
  expect(readdirSync(f.caller)).toEqual(["config.toml"]);
});

test("a caller's own config is never replaced", () => {
  const f = fixture();
  writeFileSync(f.path, "caller-customization", { mode: 0o600 });
  expect(seedKimiCallerConfig(f.operator, f.caller)).toBe(false);
  expect(readFileSync(f.path, "utf8")).toBe("caller-customization");
  expect(readdirSync(f.caller)).toEqual(["config.toml"]);
});

test("an operator without a config or without login keys seeds nothing", () => {
  const absent = fixture(null);
  expect(kimiLoginConfig(absent.operator)).toBeNull();
  expect(seedKimiCallerConfig(absent.operator, absent.caller)).toBe(false);
  const other = fixture("telemetry = false\n");
  expect(seedKimiCallerConfig(other.operator, other.caller)).toBe(false);
  expect(readdirSync(other.caller)).toEqual([]);
});

test("a login config that holds a provider key is not copied", () => {
  expect(holdsProviderKey('[providers."managed:fixture"]\ntype = "kimi"\napi_key = ""\n')).toBe(false);
  expect(holdsProviderKey('[providers.a]\napi_key = \'\'  # none\n')).toBe(false);
  expect(holdsProviderKey('[providers.own]\n  api_key = "fixture-provider-key"\n')).toBe(true);
  expect(holdsProviderKey('providers = { own = { type = "openai", api_key = "fixture-provider-key" } }\n')).toBe(true);
  expect(holdsProviderKey("[providers.a]\napi_key = 7\n")).toBe(true);
  expect(holdsProviderKey("not toml [\n")).toBe(true);
});

test("an operator config with a provider key leaves the caller home without a config", () => {
  const f = fixture('default_model = "own/model"\n[providers.own]\ntype = "openai"\napi_key = "fixture-provider-key"\n');
  expect(seedKimiCallerConfig(f.operator, f.caller)).toBe(false);
  expect(readdirSync(f.caller)).toEqual([]);
});

test("a provider secret outside api_key keeps the config from being copied", () => {
  // Kimi's provider schema also takes custom headers and provider
  // variables, and reads camelCase spellings.
  expect(holdsProviderKey('[providers.own]\ntype = "openai"\napi_key = ""\n[providers.own.custom_headers]\nAuthorization = "Bearer fixture-token"\n')).toBe(true);
  expect(holdsProviderKey('[providers.own]\ntype = "openai"\n[providers.own.env]\nOPENAI_API_KEY = "fixture-provider-key"\n')).toBe(true);
  expect(holdsProviderKey('[providers.own]\ntype = "openai"\napiKey = "fixture-provider-key"\n')).toBe(true);
  expect(holdsProviderKey('[providers.own]\ntype = "openai"\nsome_new_field = "x"\n')).toBe(true);
  expect(holdsProviderKey('providers = "not a table"\n')).toBe(true);
  // What /login writes passes.
  expect(holdsProviderKey('[providers."managed:fixture"]\ntype = "kimi"\nbase_url = "https://example.invalid/v1"\napi_key = ""\n[providers."managed:fixture".oauth]\nstorage = "file"\nkey = "fixture"\n')).toBe(false);
  const f = fixture('default_model = "own/model"\n[providers.own]\ntype = "openai"\napi_key = ""\n[providers.own.custom_headers]\nAuthorization = "Bearer fixture-token"\n');
  expect(seedKimiCallerConfig(f.operator, f.caller)).toBe(false);
  expect(readdirSync(f.caller)).toEqual([]);
});

test("credentials in an endpoint or on a model entry keep the config from being copied", () => {
  const provider = '[providers."managed:fixture"]\ntype = "kimi"\napi_key = ""\n';
  expect(holdsProviderKey(provider + 'base_url = "https://user:fixture-pass@example.invalid/v1"\n')).toBe(true);
  expect(holdsProviderKey(provider + 'base_url = "https://example.invalid/v1?key=fixture"\n')).toBe(true);
  expect(holdsProviderKey(provider + 'base_url = "not a url"\n')).toBe(true);
  expect(holdsProviderKey(provider + 'base_url = "https://example.invalid/v1"\n')).toBe(false);
  const model = '[models."fixture/model-a"]\nprovider = "managed:fixture"\nmodel = "model-a"\n';
  expect(holdsProviderKey(provider + model)).toBe(false);
  expect(holdsProviderKey(provider + model + 'api_key = "fixture-provider-key"\n')).toBe(true);
  expect(holdsProviderKey(provider + model + '[models."fixture/model-a".custom_headers]\nAuthorization = "Bearer fixture-token"\n')).toBe(true);
  // A model whose name holds such a word is only a name.
  expect(holdsProviderKey(provider + '[models."fixture/token-saver"]\nprovider = "managed:fixture"\nmodel = "token-saver"\ncapabilities = ["tool_use"]\n')).toBe(false);
});

test("round 4: token pointers, fragments, table-only model entries, and an unreadable operator config", () => {
  const provider = '[providers."managed:fixture"]\ntype = "kimi"\napi_key = ""\n';
  expect(holdsProviderKey(provider + '[providers."managed:fixture".oauth]\nstorage = "file"\nkey = "fixture"\n')).toBe(false);
  expect(holdsProviderKey(provider + '[providers."managed:fixture".oauth]\naccess_token = "fixture-token"\n')).toBe(true);
  expect(holdsProviderKey(provider + 'oauth = "fixture-token"\n')).toBe(true);
  expect(holdsProviderKey(provider + 'base_url = "https://example.invalid/v1#key=fixture"\n')).toBe(true);
  // A model entry made of tables only is still searched.
  expect(holdsProviderKey(provider + '[models.x.api_key_holder]\nvalue = "fixture-secret"\n')).toBe(true);
  // A field the list does not know is not copied either.
  expect(holdsProviderKey(provider + '[models.x.limits]\nmax_output = 10\n')).toBe(true);
  // An operator config that does not parse seeds nothing and refuses nothing.
  const f = fixture("this is [not toml\n");
  expect(seedKimiCallerConfig(f.operator, f.caller)).toBe(false);
  expect(readdirSync(f.caller)).toEqual([]);
});

test("review of the follow-up: scalars under a table of entries, the sign-in host, and what is written", () => {
  const provider = '[providers."managed:fixture"]\ntype = "kimi"\napi_key = ""\n';
  // A scalar directly under `models` or `providers` is not an entry.
  expect(holdsProviderKey(provider + '[models]\napi_key = "fixture-provider-key"\n')).toBe(true);
  expect(holdsProviderKey('[providers]\napi_key = "fixture-provider-key"\n')).toBe(true);
  // The sign-in host is checked like the endpoint.
  const oauth = (host: string) => provider + `[providers."managed:fixture".oauth]\nstorage = "file"\nkey = "fixture"\noauth_host = "${host}"\n`;
  expect(holdsProviderKey(oauth("https://auth.example.invalid"))).toBe(false);
  expect(holdsProviderKey(oauth("https://user:fixture-pass@auth.example.invalid"))).toBe(true);
  expect(holdsProviderKey(oauth("https://auth.example.invalid/?token=fixture"))).toBe(true);
  // A key outside the four login tables is not written.
  expect(holdsProviderKey(provider + 'telemetry = false\n')).toBe(true);
  // What is written parses back to exactly the login fields.
  const written = loginOnlyConfig('default_model = "fixture/model-a"\n' + oauth("https://auth.example.invalid") +
    '[models."fixture/model-a"]\nprovider = "managed:fixture"\nmodel = "model-a"\nmax_context_size = 1000\ncapabilities = ["tool_use"]\n');
  expect(Bun.TOML.parse(written!)).toEqual({
    default_model: "fixture/model-a",
    providers: { "managed:fixture": { type: "kimi", api_key: "", oauth: { storage: "file", key: "fixture", oauth_host: "https://auth.example.invalid" } } },
    models: { "fixture/model-a": { provider: "managed:fixture", model: "model-a", max_context_size: 1000, capabilities: ["tool_use"] } },
  });
});

test("a datetime is a value, not a table, and is not written", () => {
  const provider = '[providers."managed:fixture"]\ntype = "kimi"\napi_key = ""\n';
  expect(holdsProviderKey(provider + "oauth = 2026-12-24T00:00:00Z\n")).toBe(true);
  expect(holdsProviderKey(provider + '[models.x]\nprovider = "managed:fixture"\nmodel = 2026-12-24T00:00:00Z\n')).toBe(true);
  expect(holdsProviderKey("providers = 2026-12-24T00:00:00Z\n")).toBe(true);
});

test("every listed field is accepted in both spellings and rejected with a wrong value", () => {
  const config = (provider: string, oauth = "", model = "") =>
    `[providers.p]\n${provider}${oauth === "" ? "" : `[providers.p.oauth]\n${oauth}`}${model === "" ? "" : `[models.m]\n${model}`}`;
  const accepted = [
    config('type = "kimi"\nbase_url = "https://example.invalid/v1"\napi_key = ""\ndefault_model = "m"\nmodel_source = "remote"\n'),
    config('type = "kimi"\nbaseUrl = "http://example.invalid/v1"\napiKey = ""\ndefaultModel = "m"\nmodelSource = "remote"\n'),
    config('type = "kimi"\n', 'storage = "file"\nkey = "k"\noauth_host = "https://auth.example.invalid"\n'),
    config('type = "kimi"\n', 'storage = "file"\nkey = "k"\noauthHost = "https://auth.example.invalid"\n'),
    config('type = "kimi"\n', "", 'provider = "p"\nmodel = "m"\ndisplay_name = "M"\ndefault_effort = "high"\nmax_context_size = 1000\ncapabilities = ["tool_use"]\nsupport_efforts = ["low", "high"]\n'),
    config('type = "kimi"\n', "", 'provider = "p"\nmodel = "m"\ndisplayName = "M"\ndefaultEffort = "high"\nmaxContextSize = 1000\nsupportEfforts = ["low"]\n'),
    'default_provider = "p"\ndefault_model = "m"\n',
  ];
  for (const text of accepted) expect(loginOnlyConfig(text), text).not.toBeNull();
  const rejected = [
    config("type = 1\n"), config('type = "kimi"\nbase_url = 1\n'), config('type = "kimi"\nbaseUrl = "ftp://example.invalid"\n'),
    config('type = "kimi"\napiKey = "fixture-provider-key"\n'), config('type = "kimi"\ndefault_model = 1\n'),
    config('type = "kimi"\ndefaultModel = 1\n'), config('type = "kimi"\nmodel_source = 1\n'), config('type = "kimi"\nmodelSource = 1\n'),
    config('type = "kimi"\n', "storage = 1\n"), config('type = "kimi"\n', "key = 1\n"),
    config('type = "kimi"\n', 'oauthHost = "https://u:fixture-pass@auth.example.invalid"\n'),
    config('type = "kimi"\n', "", "provider = 1\n"), config('type = "kimi"\n', "", "model = 1\n"),
    config('type = "kimi"\n', "", "display_name = 1\n"), config('type = "kimi"\n', "", "displayName = 1\n"),
    config('type = "kimi"\n', "", "default_effort = 1\n"), config('type = "kimi"\n', "", "defaultEffort = 1\n"),
    config('type = "kimi"\n', "", 'max_context_size = "big"\n'), config('type = "kimi"\n', "", 'maxContextSize = "big"\n'),
    config('type = "kimi"\n', "", "capabilities = [1]\n"), config('type = "kimi"\n', "", 'support_efforts = "low"\n'),
    config('type = "kimi"\n', "", "supportEfforts = [1]\n"),
    "default_provider = 1\n", "default_model = 1\n",
  ];
  for (const text of rejected) expect(loginOnlyConfig(text), text).toBeNull();
});

test("an unreadable operator config says so once and seeds nothing", () => {
  const f = fixture(null);
  mkdirSync(join(f.operator, "config.toml"));
  const lines: string[] = [];
  const original = console.error;
  console.error = (line: string) => { lines.push(line); };
  try {
    expect(seedKimiCallerConfig(f.operator, f.caller)).toBe(false);
  } finally {
    console.error = original;
  }
  expect(lines.join("\n")).toContain("could not be read");
  expect(readdirSync(f.caller)).toEqual([]);
});
