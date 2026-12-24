import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownRoute } from "../src/own-route.js";
import { qwenMeterProviders, resolveQwenOwnRoute } from "../src/own-route-qwen.js";
import { NARROW_FEATURES, PARITY } from "../src/parity/index.js";
import { narrowGap } from "../src/parity/narrow.js";
import { METER_SERVED_AGENTS, OWN_CONFIG_ROUTE_AGENTS, OWN_ROUTE_UNCOVERED_LOGINS, RUN_ONLY_OWN_ROUTE_AGENTS } from "../src/provider-meter/route.js";

const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A home with the given Qwen settings, and an empty working directory inside it. */
function home(settings?: unknown): { env: Record<string, string>; cwd: string; root: string } {
  const root = mkdtempSync(join(tmpdir(), "own-route-qwen-"));
  made.push(root);
  mkdirSync(join(root, ".qwen"));
  mkdirSync(join(root, "work"));
  if (settings !== undefined) writeFileSync(join(root, ".qwen", "settings.json"), JSON.stringify(settings));
  return { env: { HOME: root }, cwd: join(root, "work"), root };
}
const request = (cwd: string, more: Record<string, unknown> = {}) => ({ agent: "qwen" as const, prompt: "x", cwd, ...more });
const openai = (baseUrl?: string) => ({ security: { auth: { selectedType: "openai", apiKey: "k", ...(baseUrl === undefined ? {} : { baseUrl }) } }, model: { name: "m1" } });

describe("Qwen's own-configuration route", () => {
  test("an openai login with security.auth.baseUrl names that endpoint", () => {
    const { env, cwd } = home(openai("https://llm.example/v1/"));
    expect(resolveQwenOwnRoute(request(cwd), env)).toEqual({ loginType: "openai", upstream: "https://llm.example/v1/", providers: null });
    expect(ownRoute("qwen", request(cwd), env)).toEqual({ upstream: "https://llm.example/v1" });
  });

  test("the base URL variable comes before the settings, and the trio in the environment selects the login", () => {
    const set = home(openai("https://settings.example/v1"));
    expect(resolveQwenOwnRoute(request(set.cwd), { ...set.env, OPENAI_BASE_URL: "https://settings.example/v1" })).toMatchObject({ upstream: "https://settings.example/v1" });
    expect(resolveQwenOwnRoute(request(set.cwd), { ...set.env, OPENAI_BASE_URL: "https://env.example/v1" })).toMatchObject({ upstream: "https://env.example/v1" });
    const bare = home();
    const trio = { ...bare.env, OPENAI_API_KEY: "k", OPENAI_BASE_URL: "https://env.example/v1", OPENAI_MODEL: "m1" };
    expect(resolveQwenOwnRoute(request(bare.cwd), trio)).toEqual({ loginType: "openai", upstream: "https://env.example/v1", providers: null });
  });

  test("a modelProviders entry of the model names the endpoint, and the delivery rewrites every base URL", () => {
    const providers = { openai: [{ id: "m1", envKey: "K", baseUrl: "https://plan.example/v1" }, { id: "m2", envKey: "K" }] };
    const { env, cwd } = home({ security: { auth: { selectedType: "openai" } }, model: { name: "m1" }, modelProviders: providers });
    expect(resolveQwenOwnRoute(request(cwd), env)).toEqual({ loginType: "openai", upstream: "https://plan.example/v1", providers });
    expect(qwenMeterProviders(request(cwd), env, "http://127.0.0.1:9/v1")).toEqual({
      openai: [{ id: "m1", envKey: "K", baseUrl: "http://127.0.0.1:9/v1" }, { id: "m2", envKey: "K" }],
    });
    // Another model of the run has no entry with a base URL, so the login's base URL would serve it: none is named.
    expect(resolveQwenOwnRoute(request(cwd, { model: "m2" }), env)).toEqual({ unknown: "Qwen's openai login names no base URL, in OPENAI_BASE_URL or in security.auth.baseUrl of its settings" });
  });

  test("settings that name two endpoints have no route", () => {
    const { env, cwd } = home({ ...openai("https://a.example/v1"), modelProviders: { openai: [{ id: "other", baseUrl: "https://b.example/v1" }] } });
    expect(resolveQwenOwnRoute(request(cwd), env)).toEqual({ unknown: "Qwen's settings name more than one endpoint, and the meter stands in front of one" });
    expect(qwenMeterProviders(request(cwd), env, "http://127.0.0.1:9/v1")).toBeUndefined();
  });

  test("a Qwen OAuth login, no login and a project-settings run have no route", () => {
    const oauth = home({ security: { auth: { selectedType: "qwen-oauth" } } });
    expect(resolveQwenOwnRoute(request(oauth.cwd), oauth.env)).toBeNull();
    const none = home();
    expect(resolveQwenOwnRoute(request(none.cwd), none.env)).toBeNull();
    const set = home(openai("https://llm.example/v1"));
    expect(resolveQwenOwnRoute(request(set.cwd, { experimentProjectSettings: true }), set.env)).toBeNull();
  });

  test("a login type without a carrier, a login without a base URL and unreadable settings say why", () => {
    const anthropic = home({ security: { auth: { selectedType: "anthropic", baseUrl: "https://a.example" } } });
    expect(resolveQwenOwnRoute(request(anthropic.cwd), anthropic.env)).toEqual({ unknown: "codemux has no carrier that puts its meter in front of Qwen's anthropic login" });
    const bare = home(openai());
    expect(resolveQwenOwnRoute(request(bare.cwd), bare.env)).toEqual({ unknown: "Qwen's openai login names no base URL, in OPENAI_BASE_URL or in security.auth.baseUrl of its settings" });
    const broken = home();
    writeFileSync(join(broken.root, ".qwen", "settings.json"), "{ not json");
    expect(resolveQwenOwnRoute(request(broken.cwd), broken.env)).toEqual({ unknown: "Qwen's settings.json cannot be read as JSON" });
  });

  test("a workspace settings file or an env file that sets a route field makes the route unknown", () => {
    const work = home(openai("https://llm.example/v1"));
    mkdirSync(join(work.cwd, ".qwen"));
    writeFileSync(join(work.cwd, ".qwen", "settings.json"), JSON.stringify({ modelProviders: { openai: [] } }));
    expect(resolveQwenOwnRoute(request(work.cwd), work.env)).toEqual({
      unknown: `the Qwen settings file ${join(work.cwd, ".qwen", "settings.json")} sets modelProviders, and codemux reads the endpoint from the user settings file only`,
    });
    const file = home(openai("https://llm.example/v1"));
    writeFileSync(join(file.cwd, ".env"), "export OPENAI_BASE_URL=https://other.example/v1\n");
    expect(resolveQwenOwnRoute(request(file.cwd), file.env)).toEqual({
      unknown: `the env file ${join(file.cwd, ".env")} sets OPENAI_BASE_URL, and codemux does not read Qwen's env files for the endpoint`,
    });
    const plain = home(openai("https://llm.example/v1"));
    writeFileSync(join(plain.cwd, ".env"), "UNRELATED=1\n");
    mkdirSync(join(plain.cwd, ".qwen"));
    writeFileSync(join(plain.cwd, ".qwen", "settings.json"), JSON.stringify({ ui: { theme: "dark" } }));
    expect(resolveQwenOwnRoute(request(plain.cwd), plain.env)).toMatchObject({ upstream: "https://llm.example/v1" });
  });

  test("a base URL that is not a plain http(s) URL has no route", () => {
    const { env, cwd } = home(openai("https://user:secret@llm.example/v1"));
    expect(ownRoute("qwen", request(cwd), env)).toEqual({ unknown: "the base URL of Qwen's login is not a plain http(s) URL" });
  });

  test("the meter of the route is started by run and check only", () => {
    expect(OWN_CONFIG_ROUTE_AGENTS.has("qwen")).toBe(true);
    expect(RUN_ONLY_OWN_ROUTE_AGENTS.has("qwen")).toBe(true);
  });

  test("a harness with a configured login outside its route keeps its own-login cells as gaps, with text that names the login", () => {
    // One refused condition is one gap: a harness without an entry has its refusals in a run.own-login.* cell instead.
    const narrowOwnLogin = NARROW_FEATURES.filter((feature) => feature.startsWith("run.own-login."));
    for (const agent of OWN_CONFIG_ROUTE_AGENTS) {
      const inNarrowCell = narrowOwnLogin.some((feature) => PARITY[agent][feature].state === "harness-limitation");
      expect((OWN_ROUTE_UNCOVERED_LOGINS[agent]?.length ?? 0) > 0 || inNarrowCell, agent).toBe(true);
    }
    for (const agent of ["aider", "goose", "openhands"] as const) {
      expect(OWN_ROUTE_UNCOVERED_LOGINS[agent], agent).toBeUndefined();
      expect(PARITY[agent]["run.max-budget-usd.own-login"].state, agent).toBe("supported");
    }
    expect(OWN_ROUTE_UNCOVERED_LOGINS.qwen).toContain("a Qwen OAuth login");
    for (const agent of OWN_CONFIG_ROUTE_AGENTS) {
      if ((OWN_ROUTE_UNCOVERED_LOGINS[agent]?.length ?? 0) === 0) continue;
      expect(PARITY[agent]["run.max-budget-usd.own-login"].state, agent).toBe("harness-limitation");
      if (!METER_SERVED_AGENTS.has(agent)) continue;
      expect(PARITY[agent]["run.served-model-evidence.own-login"].state, agent).toBe("harness-limitation");
      expect(PARITY[agent]["check.provider-override.served-model.own-login"].state, agent).toBe("harness-limitation");
    }
    for (const feature of ["run.max-budget-usd.own-login", "run.served-model-evidence.own-login", "check.provider-override.served-model.own-login"] as const) {
      const text = narrowGap("qwen", feature)!.reason;
      expect(text, feature).toContain("Qwen OAuth login");
      expect(text, feature).toContain("API-key login");
      expect(text, feature).toContain("qwen-settings-served.txt");
    }
  });
});
