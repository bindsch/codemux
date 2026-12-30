// The shipped default models are the vendor's own names. A harness whose own
// configuration selects another endpoint must not get one.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { getDefaultConfig } from "../src/config.js";
import { configuredEndpoint, usesPrivateConfig } from "../src/configured-endpoint.js";
import { selectModel } from "../src/model-selection.js";
import type { AgentId } from "../src/types.js";

let home: string;
beforeEach(() => { home = realpathSync(mkdtempSync(join(tmpdir(), "codemux-endpoint-"))); });
afterEach(() => rmSync(home, { recursive: true, force: true }));
function put(path: string, text: string): void {
  mkdirSync(dirname(join(home, path)), { recursive: true });
  writeFileSync(join(home, path), text);
}

const CUSTOM: [AgentId, string, string, string][] = [
  ["codex", ".codex/config.toml", 'model_provider = "company"\n', "model_provider in codex's config.toml"],
  ["codex", ".codex/config.toml", 'profile = "work"\n[profiles.work]\nmodel_provider = "company"\n', "model_provider in codex's config.toml"],
  ["codex", ".codex/config.toml", 'openai_base_url = "https://gateway.invalid"\n', "openai_base_url in codex's config.toml"],
  ["codex", ".codex/config.toml", "model_provider = [broken\n", "the unreadable config.toml of codex"],
  ["claude", ".claude/settings.json", '{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}', "env.CLAUDE_CODE_USE_BEDROCK in claude's settings.json"],
  ["claude", ".claude/settings.json", '{"env":{"ANTHROPIC_BASE_URL":"https://gateway.invalid"}}', "env.ANTHROPIC_BASE_URL in claude's settings.json"],
  ["claude", ".claude/settings.json", "[]", "the unreadable settings.json of claude"],
  ["kimi", ".kimi-code/config.toml", 'default_model = "own"\n[models.own]\nprovider = "company"\n', "default_model in kimi's config.toml"],
];
test.each(CUSTOM)("%s: %s with %j", (agent, path, text, expected) => {
  put(path, text);
  expect(configuredEndpoint(agent, { HOME: home })).toBe(expected);
  const selection = selectModel({ adapter: getAdapter(agent, { HOME: home, PATH: "/usr/bin" }), config: getDefaultConfig(),
    option: undefined, selectable: true, cwd: home, passthroughEnv: [], ignoreProject: true });
  expect(selection.model).toBeUndefined();
  expect(selection.note).toContain(`Note: ${expected} can send ${agent} to another endpoint`);
  expect(selection.note).not.toContain("gateway.invalid");
});

const VENDOR: [AgentId, string, string][] = [
  ["codex", ".codex/config.toml", 'model = "gpt-x"\nmodel_provider = "openai"\n[model_providers.company]\nbase_url = "https://gateway.invalid"\n'],
  ["codex", ".codex/config.toml", 'model_provider = "company"\nprofile = "work"\n[profiles.work]\nmodel_provider = "openai"\n'],
  ["claude", ".claude/settings.json", '{"model":"opus","env":{"CLAUDE_CODE_USE_BEDROCK":""}}'],
  ["kimi", ".kimi-code/config.toml", 'default_model = "kimi-code/k3"\n[models."kimi-code/k3"]\nprovider = "managed:kimi-code"\n'],
  ["kimi", ".kimi-code/config.toml", "telemetry = false\n"],
];
test.each(VENDOR)("%s on its vendor's endpoint keeps the default: %s with %j", (agent, path, text) => {
  put(path, text);
  expect(configuredEndpoint(agent, { HOME: home })).toBeNull();
});

test("the harness's directory variable and a --harness-home directory decide which file is read", () => {
  put("other/config.toml", 'model_provider = "company"\n');
  put("caller/.codex/config.toml", 'openai_base_url = "https://gateway.invalid"\n');
  expect(configuredEndpoint("codex", { HOME: home })).toBeNull();
  expect(configuredEndpoint("codex", { HOME: home, CODEX_HOME: join(home, "other") })).toContain("model_provider");
  expect(configuredEndpoint("codex", { HOME: home, CODEX_HOME: join(home, "other") }, { harnessHome: join(home, "caller") })).toContain("openai_base_url");
  expect(configuredEndpoint("codex", {})).toBeNull();
  expect(configuredEndpoint("droid", { HOME: home })).toBeNull();
});

// Review of 2.3.6: the model was chosen before a new Kimi home got the
// operator's configuration, so it got a model its provider may not have.
test("a new Kimi --harness-home follows the operator's file until it has its own", () => {
  const harnessHome = join(home, "caller"), kimi = () => configuredEndpoint("kimi", { HOME: home }, { harnessHome });
  mkdirSync(harnessHome);
  expect(kimi()).toBeNull();
  put(".kimi-code/config.toml", 'default_model = "own"\n[models.own]\nprovider = "company"\n');
  expect(kimi()).toBe("default_model in kimi's config.toml");
  put("caller/.kimi-code/config.toml", 'default_provider = "managed:kimi-code"\ndefault_model = "kimi-code/k3"\n');
  expect(kimi()).toBeNull();
  // Codex and Claude homes get no copy.
  put(".codex/config.toml", 'model_provider = "company"\n');
  expect(configuredEndpoint("codex", { HOME: home }, { harnessHome })).toBeNull();
});

// Review of 2.3.6: a hermetic Claude session lost its default because of a
// settings file it never reads.
test("a file the launch does not read withholds nothing; a variable still does", () => {
  put(".claude/settings.json", '{"env":{"ANTHROPIC_BASE_URL":"https://gateway.invalid"}}');
  expect(configuredEndpoint("claude", { HOME: home }, { privateConfig: true })).toBeNull();
  expect(configuredEndpoint("claude", { HOME: home, ANTHROPIC_BASE_URL: "https://gateway.invalid" }, { privateConfig: true }))
    .toBe("ANTHROPIC_BASE_URL");
});

test("which launches use a private configuration", () => {
  const plain = { hermetic: false, session: false }, run = { hermetic: true, session: false }, session = { hermetic: true, session: true };
  const row = (agent: AgentId) => [plain, run, session, { ...run, projectSettings: true }].map((how) => usesPrivateConfig(agent, how));
  expect(row("codex")).toEqual([false, true, true, true]);
  expect(row("claude")).toEqual([false, false, true, true]);
  expect(row("kimi")).toEqual([false, false, false, false]);
});

// Review of 2026-12-30: a project-settings run loads the project's settings,
// and codemux still sent its own default model to the endpoint they name.
test.each(["settings.json", "settings.local.json"])("a project-settings run follows the endpoint in the project's %s", (file) => {
  const select = (projectSettings: boolean) => selectModel({ adapter: getAdapter("claude", { HOME: home, PATH: "/usr/bin" }), config: getDefaultConfig(),
    option: undefined, selectable: true, cwd: join(home, "project"), passthroughEnv: [], ignoreProject: true, privateConfig: true, projectSettings });
  put("project/.claude/settings.json", "{}");
  expect(select(true).model).toBeString();
  put(`project/.claude/${file}`, '{"model":"own","env":{"ANTHROPIC_BASE_URL":"https://gateway.invalid"}}');
  expect(select(true).model).toBeUndefined();
  expect(select(true).note).toContain(`env.ANTHROPIC_BASE_URL in claude's ${file} of the project`);
  // Every other run leaves the project's settings out.
  expect(select(false).model).toBeString();
});
