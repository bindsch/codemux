// A caller-owned Kimi home shared the operator's tokens and no model list,
// so the first turn of `session --harness-home` failed with
// `No model configured` (Kimi 2.10.0 and 2.11.0, live 2026-12-24).
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { kimiLoginConfig } from "../src/kimi-hermetic.js";
import { holdsProviderKey, seedKimiCallerConfig } from "../src/session/kimi-caller-config.js";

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
