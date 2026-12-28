// Review of 2026-12-28: the meter of a --harness-home session read its
// endpoint from the operator's own configuration, not from the caller's home.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { CODEX_API_ENDPOINT, CODEX_CHATGPT_ENDPOINT } from "../src/codex-default-route.js";
import { callerHarnessHomeConfigEnvironment } from "../src/session/harness-home.js";
import type { AgentId } from "../src/types.js";

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function put(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
}
function fixture(agent: AgentId, extra: Record<string, string> = {}) {
  const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/caller-route-")));
  roots.push(root);
  const operator = join(root, "operator"), caller = join(root, "caller"), cwd = join(root, "work");
  for (const path of [operator, caller, join(cwd, ".git")]) mkdirSync(path, { recursive: true });
  const env = { PATH: "", HOME: operator, ...extra };
  const route = (own: boolean) => {
    const adapter = getAdapter(agent, env);
    adapter.interactiveCommand = true;
    if (own) adapter.callerHomeEnvironment = callerHarnessHomeConfigEnvironment(agent, caller, env, cwd);
    const request = { agent, prompt: "", cwd, ...(agent === "opencode" ? { model: "synthetic/model" } : {}) };
    return adapter.defaultRouteUpstream(request) ?? adapter.defaultRouteRefusal(request);
  };
  return { operator, caller, route };
}
const CHATGPT = { auth_mode: "chatgpt", tokens: { access_token: "synthetic" } };

test("codex: the login in the caller's home decides the endpoint, else the operator's, which is linked there", () => {
  const f = fixture("codex", { CODEX_API_KEY: "synthetic" });
  put(join(f.operator, ".codex", "auth.json"), CHATGPT);
  expect(f.route(true)).toBe(CODEX_CHATGPT_ENDPOINT);
  put(join(f.caller, ".codex", "auth.json"), { auth_mode: "apikey", OPENAI_API_KEY: "synthetic" });
  expect(f.route(true)).toBe(CODEX_API_ENDPOINT);
  expect(f.route(false)).toBe(CODEX_CHATGPT_ENDPOINT);
});

test("codex: the caller's config.toml decides the provider, and the operator's is not read", () => {
  const f = fixture("codex");
  const provider = (host: string) => `model_provider = "own"\n[model_providers.own]\nbase_url = "https://${host}.invalid/v1"\n`;
  put(join(f.operator, ".codex", "auth.json"), CHATGPT);
  put(join(f.operator, ".codex", "config.toml"), provider("operator"));
  expect(f.route(true)).toBe(CODEX_CHATGPT_ENDPOINT);
  put(join(f.caller, ".codex", "config.toml"), provider("caller"));
  expect(f.route(true)).toBe("https://caller.invalid/v1");
  expect(f.route(false)).toBe("https://operator.invalid/v1");
});

test("opencode: the caller's config decides the endpoint; the catalog stays the operator's", () => {
  const f = fixture("opencode");
  const config = (host: string) => ({ provider: { synthetic: { options: { baseURL: `https://${host}.invalid/v1` } } } });
  put(join(f.operator, ".cache", "opencode", "models.json"), { synthetic: { api: "https://catalog.invalid/v1" } });
  put(join(f.operator, ".config", "opencode", "opencode.json"), config("operator"));
  expect(f.route(true)).toBe("https://catalog.invalid/v1");
  put(join(f.caller, ".config", "opencode", "opencode.json"), config("caller"));
  expect(f.route(true)).toBe("https://caller.invalid/v1");
  expect(f.route(false)).toBe("https://operator.invalid/v1");
});

test("a session sets the caller home's environment, and its meter reads the project of --cwd", () => {
  const source = (name: string) => readFileSync(join(import.meta.dir, `../src/session/${name}.ts`), "utf8");
  expect(source("cli-request")).toContain("adapter.callerHomeEnvironment = callerHarnessHomeConfigEnvironment(agentId, options.harnessHome, process.env, workdir);");
  expect(source("session-meter")).toContain("{ cwd: runLike.cwd }");
});
