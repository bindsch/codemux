import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DroidAdapter } from "../src/adapters/droid.js";
import { DROID_PROVIDER_KEY_ENV } from "../src/droid-provider.js";
import { ownRoute } from "../src/own-route.js";
import { DROID_OWN_ENTRY_ID, droidEntryIds, droidOwnSettings, resolveDroidOwnRoute, type DroidOwnRoute } from "../src/own-route-droid.js";
import { closeDefaultMeterRoute, openDefaultMeterRoute, OWN_CONFIG_ROUTE_AGENTS, OWN_ROUTE_UNCOVERED_LOGINS, RUN_ONLY_OWN_ROUTE_AGENTS } from "../src/provider-meter/route.js";

const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A home with the given Droid settings, and an empty working directory inside it. */
function home(settings?: unknown): { env: Record<string, string>; cwd: string; root: string } {
  const root = mkdtempSync(join(tmpdir(), "own-route-droid-"));
  made.push(root);
  mkdirSync(join(root, ".factory"));
  mkdirSync(join(root, "work"));
  if (settings !== undefined) writeFileSync(join(root, ".factory", "settings.json"), JSON.stringify(settings));
  return { env: { HOME: root }, cwd: join(root, "work"), root };
}
const request = (cwd: string, more: Record<string, unknown> = {}) => ({ agent: "droid" as const, prompt: "x", cwd, ...more });
const ENDPOINT = "https://llm.example/v1";
const entry = (more: Record<string, unknown> = {}) => ({ model: "served-name", displayName: "My Model", baseUrl: ENDPOINT, apiKey: "sk-literal-secret", provider: "generic-chat-completion-api", ...more });
const resolve = (settings: unknown, more: Record<string, unknown> = {}, extraEnv: Record<string, string> = {}) => {
  const { env, cwd } = home(settings);
  return resolveDroidOwnRoute(request(cwd, more), { ...env, ...extraEnv }, DROID_PROVIDER_KEY_ENV);
};
const MODEL = { model: "custom:My-Model-0" };

describe("Droid's own-configuration route", () => {
  test("the ids are the ones Droid derives: the display name with dashes, an index per name, or the entry's own id", () => {
    expect(droidEntryIds([{ model: "a", displayName: " My  Model " }, { model: "b" }, { model: "c", displayName: "My Model" }, { model: "d", id: "custom:own" }]))
      .toEqual(["custom:My-Model-0", "custom:b-0", "custom:My-Model-1", "custom:own"]);
  });

  test("a literal key stays out of the run's settings: the file names a variable, and the key goes to the process", () => {
    const route = resolve({ customModels: [entry({ maxOutputTokens: 4096, extraArgs: { temperature: 0 } })] }, MODEL) as DroidOwnRoute;
    expect(route.upstream).toBe(ENDPOINT);
    expect(route.literalKey).toBe("sk-literal-secret");
    const settings = droidOwnSettings(route, "http://127.0.0.1:9");
    expect(JSON.stringify(settings)).not.toContain("sk-literal-secret");
    expect(settings).toEqual({ model: DROID_OWN_ENTRY_ID, customModels: [{ id: DROID_OWN_ENTRY_ID, index: 0, displayName: "codemux own route", model: "served-name",
      provider: "generic-chat-completion-api", maxOutputTokens: 4096, extraArgs: { temperature: 0 }, apiKey: `\${${DROID_PROVIDER_KEY_ENV}}`, baseUrl: "http://127.0.0.1:9" }] });
    // Droid derives an id with a trailing index for an entry without one, so the run's id is never an operator's derived id.
    expect(/-\d+$/.test(DROID_OWN_ENTRY_ID)).toBe(false);
  });

  test("a key named by a variable is copied as the reference, and needs the variable in the run", () => {
    const settings = { customModels: [entry({ apiKey: "${MY_PROVIDER_KEY}" })] };
    const route = resolve(settings, MODEL, { MY_PROVIDER_KEY: "sk-from-env" }) as DroidOwnRoute;
    expect(route.literalKey).toBeUndefined();
    expect(route.entry.apiKey).toBe("${MY_PROVIDER_KEY}");
    expect(JSON.stringify(droidOwnSettings(route, "http://127.0.0.1:9"))).not.toContain("sk-from-env");
    expect(resolve(settings, MODEL)).toEqual({ unknown: "the Droid model custom:My-Model-0 reads its key from MY_PROVIDER_KEY, which does not reach the run; pass it with --pass-env" });
    expect(resolve({ customModels: [entry({ apiKey: "Bearer ${MY_PROVIDER_KEY}" })] }, MODEL)).toEqual({ unknown: "the API key of the Droid model custom:My-Model-0 mixes text and variable references" });
  });

  test("the session default selects the entry when the run names no model", () => {
    expect(resolve({ customModels: [entry()], sessionDefaultSettings: { model: "custom:My-Model-0" } })).toMatchObject({ upstream: ENDPOINT });
    expect(resolve({ customModels: [entry({ id: "custom:mine" })], model: "custom:mine" })).toMatchObject({ upstream: ENDPOINT });
  });

  test("a Factory model, no model, no list and no settings file have no route", () => {
    expect(resolve({ customModels: [entry()] }, { model: "claude-opus-4-5" })).toBeNull();
    expect(resolve({ customModels: [entry()] })).toBeNull();
    expect(resolve({ logoAnimation: "off" }, MODEL)).toBeNull();
    expect(resolve(undefined, MODEL)).toBeNull();
    // Droid drops an entry whose key is a documentation placeholder, so it has no id.
    expect(resolve({ customModels: [entry({ apiKey: "YOUR_API_KEY" })] }, MODEL)).toBeNull();
    expect(resolve({ customModels: [entry()] }, { ...MODEL, experimentProjectSettings: true })).toBeNull();
  });

  test("an entry with a credential codemux does not copy has no route, with the reason", () => {
    for (const field of ["apiKeyHelper", "extraHeaders", "bedrock", "authMode"]) {
      expect(resolve({ customModels: [entry({ [field]: field === "apiKeyHelper" || field === "authMode" ? "x" : { a: "b" } })] }, MODEL))
        .toEqual({ unknown: `the Droid model custom:My-Model-0 sets ${field}, which codemux does not copy into the run's settings` });
    }
    expect(resolve({ customModels: [entry({ provider: "gemini" })] }, MODEL)).toEqual({ unknown: "the Droid model custom:My-Model-0 uses the provider type gemini, whose requests the meter does not read" });
    expect(resolve({ customModels: "x" }, MODEL)).toEqual({ unknown: "customModels in Droid's settings is not a list of objects" });
    const bad = home();
    writeFileSync(join(bad.root, ".factory", "settings.json"), "{ not json");
    expect(resolveDroidOwnRoute(request(bad.cwd, MODEL), bad.env, DROID_PROVIDER_KEY_ENV)).toEqual({ unknown: `the Droid settings file ${join(bad.root, ".factory", "settings.json")} cannot be read as JSON` });
  });

  test("a settings layer codemux does not read ends the route when it names models", () => {
    for (const place of ["local", "project"] as const) {
      const { env, cwd, root } = home({ customModels: [entry()] });
      const path = place === "local" ? join(root, ".factory", "settings.local.json") : join(cwd, ".factory", "settings.local.json");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ customModels: [] }));
      expect(resolveDroidOwnRoute(request(cwd, MODEL), env, DROID_PROVIDER_KEY_ENV), place)
        .toEqual({ unknown: `the Droid settings file ${path} sets customModels, and codemux reads the model's endpoint from the user settings file only` });
      writeFileSync(path, JSON.stringify({ logoAnimation: "off" }));
      expect(resolveDroidOwnRoute(request(cwd, MODEL), env, DROID_PROVIDER_KEY_ENV), place).toMatchObject({ upstream: ENDPOINT });
    }
  });

  test("the carrier names the endpoint, and refuses a base URL that is not a plain http(s) URL", () => {
    const { env, cwd } = home({ customModels: [entry()] });
    expect(ownRoute("droid", request(cwd, MODEL), env)).toEqual({ upstream: ENDPOINT });
    const withUser = home({ customModels: [entry({ baseUrl: "https://user:secret@llm.example/v1" })] });
    expect(ownRoute("droid", request(withUser.cwd, MODEL), withUser.env)).toEqual({ unknown: "the base URL of the Droid model is not a plain http(s) URL" });
    expect(OWN_CONFIG_ROUTE_AGENTS.has("droid")).toBe(true);
    expect(RUN_ONLY_OWN_ROUTE_AGENTS.has("droid")).toBe(true);
    expect(OWN_ROUTE_UNCOVERED_LOGINS.droid).toContain("a Factory login on a Factory model");
  });

  test("a metered run gets a private settings file that names the meter, selects it by id, and is removed with the run", () => {
    const { env, cwd, root } = home({ customModels: [entry()] });
    const adapter = new DroidAdapter({ ...env, PATH: process.env.PATH ?? "" }, root);
    const run = request(cwd, { ...MODEL, maxBudgetUsd: 1 });
    expect(adapter.defaultRouteUpstream(run)).toBe(ENDPOINT);
    // Without the launch's meter the run is the plain one.
    expect(adapter.buildRunCommand(run).slice(0, 4)).toEqual(["droid", "exec", "-m", "custom:My-Model-0"]);
    expect(adapter.getRunEnv(run)).toEqual({});
    // A hermetic run without a meter carries the entry with its own endpoint: its private home holds no list.
    const hermetic = request(cwd, { ...MODEL, hermetic: true, sandboxed: true });
    const carried = adapter.prepareRun(hermetic);
    try {
      expect(JSON.parse(readFileSync(carried.droidProviderSettings!.path, "utf8")).customModels[0]).toMatchObject({ id: DROID_OWN_ENTRY_ID, baseUrl: ENDPOINT });
      expect(adapter.buildRunCommand(hermetic, carried)).toContain(DROID_OWN_ENTRY_ID);
    } finally {
      adapter.cleanupRunSync(carried);
    }
    const local = "http://127.0.0.1:9";
    openDefaultMeterRoute(adapter.meterRouteKey(), "droid", local);
    try {
      const context = adapter.prepareRun(run);
      const path = context.droidProviderSettings!.path;
      try {
        expect(path.startsWith(join(root, ".factory", ".codemux"))).toBe(true);
        expect(statSync(path).mode & 0o777).toBe(0o600);
        expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
        const body = readFileSync(path, "utf8");
        expect(body).not.toContain("sk-literal-secret");
        expect(JSON.parse(body).customModels[0].baseUrl).toBe(local);
        expect(adapter.buildRunCommand(run, context).slice(0, 6)).toEqual(["droid", "--settings", path, "exec", "-m", DROID_OWN_ENTRY_ID]);
        expect(adapter.getRunEnv(run, context)).toEqual({ [DROID_PROVIDER_KEY_ENV]: "sk-literal-secret" });
      } finally {
        adapter.cleanupRunSync(context);
      }
      expect(existsSync(dirname(path))).toBe(false);
    } finally {
      closeDefaultMeterRoute(adapter.meterRouteKey(), "droid", local);
    }
  });
});
