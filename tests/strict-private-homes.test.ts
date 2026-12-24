/** Regression tests for the strict private homes of Gemini and Qwen
 * (review round 7): the untrusted preset takes the same home as
 * --sandbox-strict, Gemini copies the OAuth login only when OAuth is the
 * authentication in use, and a Qwen session home drops what the operator
 * removed. Fixture trees only: no harness and no model is started. */
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GeminiAdapter } from "../src/adapters/gemini.js";
import { QwenAdapter } from "../src/adapters/qwen.js";
import { geminiAuthType, geminiUsesOAuthLogin } from "../src/gemini-settings.js";
import { openQwenSessionStrictHome } from "../src/qwen-strict-home.js";
import { buildScodeCommand, sandboxIsStrict, type SandboxOptions } from "../src/sandbox.js";
import type { RunRequest } from "../src/types.js";

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/strict-homes-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let count = 0;
const operator = (): string => {
  const home = join(root, `operator-${count += 1}`);
  mkdirSync(home, { recursive: true });
  return home;
};
const request = (agent: "gemini" | "qwen"): RunRequest =>
  ({ agent, prompt: "hi", autonomy: "read-only", sandboxed: true, cwd: root }) as RunRequest;
const oauth = (expiry: number) => JSON.stringify({ access_token: "fixture-access", refresh_token: "fixture-refresh", token_type: "Bearer", expiry_date: expiry });
const HOUR = 3_600_000;
const SESSION = "0b6f2c1e-3a4d-4e5f-8a9b-0c1d2e3f4a5b";

test("one predicate: the strict flag or the untrusted preset", () => {
  expect(sandboxIsStrict({ strict: true })).toBe(true);
  expect(sandboxIsStrict({ trust: "untrusted" })).toBe(true);
  expect(sandboxIsStrict({}, "untrusted")).toBe(true);
  expect(sandboxIsStrict({ trust: "standard" }, "standard")).toBe(false);
  expect(sandboxIsStrict({ strict: false, trust: "trusted" })).toBe(false);
  expect(sandboxIsStrict(undefined)).toBe(false);
});

test.each([
  ["the strict flag", { strict: true } as SandboxOptions, undefined],
  ["the untrusted preset in the options", { trust: "untrusted" } as SandboxOptions, undefined],
  ["the untrusted preset as the trust argument", {} as SandboxOptions, "untrusted" as const],
])("qwen: %s prepares and grants the private home", (_name, sandbox, trust) => {
  const brandHome = join(operator(), ".qwen");
  const qwen = new QwenAdapter(() => "/opt/bin/qwen", { HOME: dirname(brandHome), QWEN_HOME: brandHome, PATH: "/usr/bin:/bin" });
  const context = qwen.prepareRun(request("qwen"), trust, sandbox);
  try {
    const home = context.qwenStrictHome!.home;
    expect(sandbox.harnessStateDirs).toEqual([home]);
    expect(qwen.getRunEnv(request("qwen"), context).QWEN_HOME).toBe(home);
    // The untrusted preset takes no runtime grants, but this explicit one reaches scode.
    const argv = buildScodeCommand(["/bin/echo"], root, "read-only", sandbox, "scode", { HOME: dirname(brandHome), PATH: "/usr/bin:/bin" }, true);
    expect(argv.slice(0, argv.indexOf("--")).flatMap((value, index) => value === "--allow" ? [argv[index + 1]] : [])).toContain(home);
  } finally { qwen.cleanupRunSync(context); }
});

test.each([
  ["the strict flag", { strict: true } as SandboxOptions, undefined],
  ["the untrusted preset in the options", { trust: "untrusted" } as SandboxOptions, undefined],
  ["the untrusted preset as the trust argument", {} as SandboxOptions, "untrusted" as const],
])("gemini: %s prepares and grants the private home", (_name, sandbox, trust) => {
  const home = operator();
  mkdirSync(join(home, ".gemini"));
  const gemini = new GeminiAdapter({ HOME: home, PATH: "/usr/bin:/bin" });
  const context = gemini.prepareRun(request("gemini"), trust, sandbox);
  try {
    expect(sandbox.harnessStateDirs).toEqual([context.geminiHermeticHome!.home]);
    expect(context.geminiHermeticHome!.home.startsWith(join(home, ".gemini", ".codemux-hermetic"))).toBe(true);
  } finally { gemini.cleanupRunSync(context); }
});

test("without strict or untrusted neither harness prepares a home", () => {
  const home = operator();
  mkdirSync(join(home, ".gemini"));
  for (const sandbox of [{} as SandboxOptions, { trust: "standard" } as SandboxOptions, { trust: "trusted" } as SandboxOptions]) {
    const gemini = new GeminiAdapter({ HOME: home, PATH: "/usr/bin:/bin" });
    const context = gemini.prepareRun(request("gemini"), sandbox.trust, sandbox);
    expect(context.geminiHermeticHome).toBeUndefined();
    expect(sandbox.harnessStateDirs).toBeUndefined();
    const qwen = new QwenAdapter(() => "/opt/bin/qwen", { HOME: home, QWEN_HOME: join(home, ".qwen"), PATH: "/usr/bin:/bin" });
    expect(qwen.prepareRun(request("qwen"), sandbox.trust, sandbox).qwenStrictHome).toBeUndefined();
  }
});

test("gemini: the authentication type follows the settings, then the CLI's environment order", () => {
  expect(geminiAuthType({ security: { auth: { selectedType: "gemini-api-key" } } }, { GOOGLE_GENAI_USE_GCA: "true" })).toBe("gemini-api-key");
  expect(geminiAuthType({}, { GOOGLE_GENAI_USE_GCA: "true", GEMINI_API_KEY: "k" })).toBe("oauth-personal");
  expect(geminiAuthType({}, { GOOGLE_GENAI_USE_VERTEXAI: "true", GEMINI_API_KEY: "k" })).toBe("vertex-ai");
  expect(geminiAuthType({}, { GOOGLE_GEMINI_BASE_URL: "http://127.0.0.1:1", GEMINI_API_KEY: "k" })).toBe("gateway");
  expect(geminiAuthType({}, { GEMINI_API_KEY: "k" })).toBe("gemini-api-key");
  expect(geminiAuthType({}, { CLOUD_SHELL: "true" })).toBe("compute-default-credentials");
  expect(geminiAuthType({ security: { auth: { selectedType: "" } } }, {})).toBeUndefined();
  expect(geminiUsesOAuthLogin({ security: { auth: { selectedType: "oauth-personal" } } }, { GEMINI_API_KEY: "k" })).toBe(true);
  expect(geminiUsesOAuthLogin({}, { GEMINI_API_KEY: "k" })).toBe(false);
  expect(geminiUsesOAuthLogin({}, {})).toBe(false);
});

/** A strict Gemini preparation over one operator directory; returns the
 * private `.gemini` directory, or the refusal text. */
function strictGemini(settings: object | null, expiry: number, environment: NodeJS.ProcessEnv = {}): { dir: string; cleanup: () => void } | string {
  const home = operator();
  const source = join(home, ".gemini");
  mkdirSync(source);
  if (settings !== null) writeFileSync(join(source, "settings.json"), JSON.stringify(settings));
  writeFileSync(join(source, "oauth_creds.json"), oauth(expiry));
  const gemini = new GeminiAdapter({ HOME: home, PATH: "/usr/bin:/bin", ...environment });
  try {
    const context = gemini.prepareRun(request("gemini"), undefined, { strict: true });
    return { dir: context.geminiHermeticHome!.geminiDir, cleanup: () => gemini.cleanupRunSync(context) };
  } catch (error) { return (error as Error).message; }
}

test("gemini: API-key authentication ignores an expired OAuth file and copies no login", () => {
  const expired = Date.now() - HOUR;
  for (const [settings, environment] of [
    [{ security: { auth: { selectedType: "gemini-api-key" } } }, { GEMINI_API_KEY: "k" }],
    [null, { GEMINI_API_KEY: "k" }],
    [{ security: { auth: { selectedType: "vertex-ai" } } }, {}],
  ] as const) {
    const prepared = strictGemini(settings, expired, environment);
    if (typeof prepared === "string") throw new Error(`refused: ${prepared}`);
    expect(existsSync(join(prepared.dir, "oauth_creds.json"))).toBe(false);
    prepared.cleanup();
  }
  // A valid OAuth file is not copied either when OAuth is not the method in use.
  const unused = strictGemini({ security: { auth: { selectedType: "gemini-api-key" } } }, Date.now() + HOUR, { GEMINI_API_KEY: "k" });
  if (typeof unused === "string") throw new Error(`refused: ${unused}`);
  expect(existsSync(join(unused.dir, "oauth_creds.json"))).toBe(false);
  unused.cleanup();
});

test("gemini: OAuth authentication copies the access token only and refuses an expired one", () => {
  const selected = { security: { auth: { selectedType: "oauth-personal" } } };
  const prepared = strictGemini(selected, Date.now() + HOUR);
  if (typeof prepared === "string") throw new Error(`refused: ${prepared}`);
  const login = JSON.parse(readFileSync(join(prepared.dir, "oauth_creds.json"), "utf8"));
  expect(login.access_token).toBe("fixture-access");
  expect(login.refresh_token).toBeUndefined();
  prepared.cleanup();
  expect(strictGemini(selected, Date.now() - HOUR)).toContain("expired access token");
  // The environment selects OAuth when the settings select nothing.
  expect(strictGemini(null, Date.now() - HOUR, { GOOGLE_GENAI_USE_GCA: "true" })).toContain("expired access token");
});

test("qwen: a session home drops the settings and login the operator removed", () => {
  const brandHome = join(operator(), ".qwen");
  mkdirSync(brandHome);
  writeFileSync(join(brandHome, "settings.json"), '{"turn":1}');
  writeFileSync(join(brandHome, "oauth_creds.json"), oauth(Date.now() + HOUR));
  const first = openQwenSessionStrictHome(brandHome, SESSION, false);
  expect(existsSync(join(first.home, "settings.json"))).toBe(true);
  expect(existsSync(join(first.home, "oauth_creds.json"))).toBe(true);
  mkdirSync(join(first.home, "projects"));
  // The operator deletes both files between turns.
  rmSync(join(brandHome, "settings.json"));
  rmSync(join(brandHome, "oauth_creds.json"));
  const second = openQwenSessionStrictHome(brandHome, SESSION, false);
  expect(existsSync(join(second.home, "settings.json"))).toBe(false);
  expect(existsSync(join(second.home, "oauth_creds.json"))).toBe(false);
  // The session's own state is untouched.
  expect(existsSync(join(second.home, "projects"))).toBe(true);
});

test("qwen: a session that moves to API-key authentication loses the copied login", () => {
  const brandHome = join(operator(), ".qwen");
  mkdirSync(brandHome);
  writeFileSync(join(brandHome, "oauth_creds.json"), oauth(Date.now() + HOUR));
  const first = openQwenSessionStrictHome(brandHome, SESSION, false);
  expect(existsSync(join(first.home, "oauth_creds.json"))).toBe(true);
  openQwenSessionStrictHome(brandHome, SESSION, true);
  expect(existsSync(join(first.home, "oauth_creds.json"))).toBe(false);
});

test("qwen: a planted symlink at an inherited name is unlinked, not followed; a directory refuses", () => {
  const brandHome = join(operator(), ".qwen");
  mkdirSync(brandHome);
  const first = openQwenSessionStrictHome(brandHome, SESSION, true);
  const outside = join(dirname(brandHome), "outside.json");
  writeFileSync(outside, "keep");
  symlinkSync(outside, join(first.home, "settings.json"));
  openQwenSessionStrictHome(brandHome, SESSION, true);
  expect(existsSync(join(first.home, "settings.json"))).toBe(false);
  expect(readFileSync(outside, "utf8")).toBe("keep");
  mkdirSync(join(first.home, "oauth_creds.json"));
  expect(() => openQwenSessionStrictHome(brandHome, SESSION, true)).toThrow("holds a directory");
});

test("docs: the Gemini login copy is stated for an OAuth login only", () => {
  const row = readFileSync(join(import.meta.dir, "../docs/isolation.md"), "utf8").split("\n").find((line) => line.startsWith("| Gemini | No grant of"))!;
  expect(row).toContain("for an OAuth login");
  expect(row).toContain("no login is copied");
  const changelog = readFileSync(join(import.meta.dir, "../CHANGELOG.md"), "utf8");
  expect(changelog).toContain("for an OAuth login, receives an access-token-only copy of the login");
  expect(changelog).not.toContain("settings file and receives an access-token-only copy of the login");
});
