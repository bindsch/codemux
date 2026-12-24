import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GeminiAdapter } from "../src/adapters/gemini.js";
import { ownRoute, ownRouteDelivery } from "../src/own-route.js";
import { GEMINI_API_ENDPOINT, onGoogleFrontEnd, resolveGeminiOwnRoute } from "../src/own-route-gemini.js";
import { closeDefaultMeterRoute, openDefaultMeterRoute, OWN_CONFIG_ROUTE_AGENTS, RUN_ONLY_OWN_ROUTE_AGENTS } from "../src/provider-meter/route.js";

const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A home with the given Gemini settings, and an empty working directory inside it. */
function home(settings?: unknown): { env: Record<string, string>; cwd: string; root: string } {
  const root = mkdtempSync(join(tmpdir(), "own-route-gemini-"));
  made.push(root);
  mkdirSync(join(root, ".gemini"));
  mkdirSync(join(root, "work"));
  if (settings !== undefined) writeFileSync(join(root, ".gemini", "settings.json"), JSON.stringify(settings));
  return { env: { HOME: root }, cwd: join(root, "work"), root };
}
const request = (cwd: string, more: Record<string, unknown> = {}) => ({ agent: "gemini" as const, prompt: "x", cwd, ...more });
const selected = (type: string) => ({ security: { auth: { selectedType: type } } });
const GATEWAY = "https://gateway.example/gemini";

describe("Gemini's own-configuration route", () => {
  test("an API-key login with a base URL variable names that endpoint", () => {
    const { env, cwd } = home(selected("gemini-api-key"));
    const child = { ...env, GEMINI_API_KEY: "k", GOOGLE_GEMINI_BASE_URL: `${GATEWAY}/` };
    expect(resolveGeminiOwnRoute(request(cwd), child)).toEqual({ upstream: `${GATEWAY}/`, gateway: false });
    expect(ownRoute("gemini", request(cwd, { passthroughEnv: ["GOOGLE_GEMINI_BASE_URL"] }), child)).toEqual({ upstream: GATEWAY });
    // Not passed by name, the variable does not reach the harness.
    expect(ownRoute("gemini", request(cwd), child)).toEqual({ upstream: GEMINI_API_ENDPOINT });
  });

  test("an API-key login without a base URL goes to the Gemini API", () => {
    const { env, cwd } = home(selected("gemini-api-key"));
    expect(resolveGeminiOwnRoute(request(cwd), env)).toMatchObject({ upstream: GEMINI_API_ENDPOINT, gateway: false });
    const bare = home();
    expect(resolveGeminiOwnRoute(request(bare.cwd), { ...bare.env, GEMINI_API_KEY: "k" })).toMatchObject({ upstream: GEMINI_API_ENDPOINT, gateway: false });
  });

  test("the key of the env file Gemini loads selects the login as the variable does", () => {
    const { env, root } = home();
    // A working directory outside the home: the upward search does not pass through the home.
    const cwd = mkdtempSync(join(tmpdir(), "own-route-gemini-cwd-"));
    made.push(cwd);
    writeFileSync(join(root, ".gemini", ".env"), "GEMINI_API_KEY=k\n");
    expect(resolveGeminiOwnRoute(request(cwd), env)).toMatchObject({ upstream: GEMINI_API_ENDPOINT, gateway: false });
    // A hermetic run's home is a private directory: it reads neither the settings nor the home's env file.
    expect(resolveGeminiOwnRoute(request(cwd, { hermetic: true }), env)).toBeNull();
    expect(resolveGeminiOwnRoute(request(cwd, { hermetic: true }), { ...env, GEMINI_API_KEY: "k" })).toMatchObject({ upstream: GEMINI_API_ENDPOINT, gateway: false });
  });

  test("the variables alone select the gateway type, which needs a key", () => {
    const { env, cwd } = home();
    expect(resolveGeminiOwnRoute(request(cwd), { ...env, GEMINI_API_KEY: "k", GOOGLE_GEMINI_BASE_URL: GATEWAY })).toEqual({ upstream: GATEWAY, gateway: true });
    expect(resolveGeminiOwnRoute(request(cwd), { ...env, GOOGLE_GEMINI_BASE_URL: GATEWAY }))
      .toEqual({ unknown: "Gemini's gateway login has no GEMINI_API_KEY in the run's environment" });
  });

  test("a Google account login, no login and a project-settings run have no route", () => {
    const oauth = home(selected("oauth-personal"));
    expect(resolveGeminiOwnRoute(request(oauth.cwd), { ...oauth.env, GEMINI_API_KEY: "k" })).toBeNull();
    const none = home();
    expect(resolveGeminiOwnRoute(request(none.cwd), none.env)).toBeNull();
    expect(resolveGeminiOwnRoute(request(none.cwd), { ...none.env, GEMINI_API_KEY: "k", GOOGLE_GENAI_USE_GCA: "true" })).toBeNull();
    const key = home(selected("gemini-api-key"));
    expect(resolveGeminiOwnRoute(request(key.cwd, { experimentProjectSettings: true }), key.env)).toBeNull();
  });

  test("Vertex AI, a route variable in an env file and a login field in another settings file leave the route unknown", () => {
    const vertex = home(selected("vertex-ai"));
    expect(resolveGeminiOwnRoute(request(vertex.cwd), vertex.env)).toEqual({ unknown: "codemux has no carrier that puts its meter in front of Gemini's Vertex AI login" });
    const file = home(selected("gemini-api-key"));
    writeFileSync(join(file.cwd, ".env"), "export GOOGLE_GEMINI_BASE_URL=https://other.example\n");
    expect(resolveGeminiOwnRoute(request(file.cwd), file.env))
      .toEqual({ unknown: "an env file Gemini would load sets GOOGLE_GEMINI_BASE_URL, and codemux does not read env files for the endpoint" });
    const layer = home(selected("gemini-api-key"));
    mkdirSync(join(layer.cwd, ".gemini"));
    writeFileSync(join(layer.cwd, ".gemini", "settings.json"), JSON.stringify(selected("oauth-personal")));
    const answer = resolveGeminiOwnRoute(request(layer.cwd), layer.env);
    expect(answer !== null && "unknown" in answer && answer.unknown).toContain("sets security.auth");
    const broken = home();
    writeFileSync(join(broken.root, ".gemini", "settings.json"), "[1]");
    expect(resolveGeminiOwnRoute(request(broken.cwd), broken.env)).toEqual({ unknown: "Gemini's settings.json is not a JSON object" });
  });

  test("a base URL that is not a plain URL is refused with its variable's name", () => {
    const { env, cwd } = home(selected("gemini-api-key"));
    expect(ownRoute("gemini", request(cwd, { passthroughEnv: ["GOOGLE_GEMINI_BASE_URL"] }), { ...env, GOOGLE_GEMINI_BASE_URL: "https://user:secret@gateway.example" }))
      .toEqual({ unknown: "GOOGLE_GEMINI_BASE_URL is not a plain http(s) URL" });
  });

  test("the meter is delivered in the base URL variable, on run and check only", () => {
    expect(ownRouteDelivery("gemini", "http://127.0.0.1:9", [])).toEqual({ env: { GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:9" }, omit: [] });
    expect(OWN_CONFIG_ROUTE_AGENTS.has("gemini")).toBe(true);
    expect(RUN_ONLY_OWN_ROUTE_AGENTS.has("gemini")).toBe(true);
  });

  test("a metered run gets the meter's URL in place of the operator's, in a private home that selects API-key authentication", () => {
    const { env, cwd } = home();
    const environment = { ...env, PATH: process.env.PATH ?? "", GEMINI_API_KEY: "k", GOOGLE_GEMINI_BASE_URL: GATEWAY };
    const adapter = new GeminiAdapter(environment);
    const run = request(cwd, { passthroughEnv: ["GOOGLE_GEMINI_BASE_URL"], maxBudgetUsd: 1 });
    expect(adapter.defaultRouteUpstream(run)).toBe(GATEWAY);
    const local = "http://127.0.0.1:9";
    openDefaultMeterRoute(adapter.meterRouteKey(), "gemini", local);
    try {
      expect(adapter.buildExecutionEnv({}, ["GOOGLE_GEMINI_BASE_URL"]).GOOGLE_GEMINI_BASE_URL).toBe(local);
      const context = adapter.prepareRun(run);
      try {
        const settings = JSON.parse(readFileSync(join(context.geminiHermeticHome!.geminiDir, "settings.json"), "utf8"));
        expect(settings.security.auth.selectedType).toBe("gemini-api-key");
        expect(adapter.buildRunCommand(run, context).slice(0, 2)).toEqual(["env", `GEMINI_CLI_HOME=${context.geminiHermeticHome!.home}`]);
      } finally {
        adapter.cleanupRunSync(context);
      }
    } finally {
      closeDefaultMeterRoute(adapter.meterRouteKey(), "gemini", local);
    }
  });

  test("--sandbox-provider-net takes the endpoint an API-key login names, and none on Google's own hosts", () => {
    const { env, cwd } = home(selected("gemini-api-key"));
    const gateway = new GeminiAdapter({ ...env, GEMINI_API_KEY: "k", GOOGLE_GEMINI_BASE_URL: GATEWAY });
    expect(gateway.ownEndpoint(request(cwd, { passthroughEnv: ["GOOGLE_GEMINI_BASE_URL"] }))).toBe(GATEWAY);
    // Not passed by name, the variable does not reach the harness, which then uses the Gemini API.
    expect(gateway.ownEndpoint(request(cwd))).toBeNull();
    expect(new GeminiAdapter({ ...env, GEMINI_API_KEY: "k" }).ownEndpoint(request(cwd))).toBeNull();
    expect(onGoogleFrontEnd(GEMINI_API_ENDPOINT)).toBe(true);
    expect(onGoogleFrontEnd("https://aiplatform.googleapis.com")).toBe(true);
    expect(onGoogleFrontEnd("https://notgoogleapis.com")).toBe(false);
    expect(onGoogleFrontEnd("not a url")).toBe(true);
  });
});
