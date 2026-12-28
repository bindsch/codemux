// Review of 2026-12-28: a key in the environment counted as replacing the
// login in a caller-owned home, whether or not the harness uses it. With a
// stray OPENAI_API_KEY a new --harness-home for Codex or Kimi got no login.
import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { CODEX_API_ENDPOINT, CODEX_CHATGPT_ENDPOINT } from "../src/codex-default-route.js";
import { callerHarnessHomeLogin, callerHarnessHomeSharedLogins, openCallerHarnessHome } from "../src/session/harness-home.js";
import type { AgentId } from "../src/types.js";
import { hermeticFixture } from "./helpers/session-cli-hermetic.js";
import { registerNoLeakedSignals } from "./helpers/signal-listeners.js";

registerNoLeakedSignals();
mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function put(path: string, text = "synthetic-login"): string {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { mode: 0o600 });
  return path;
}
function place() {
  const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/key-login-")));
  roots.push(root);
  const operator = join(root, "operator"), cwd = join(root, "work"), dir = join(root, "caller");
  for (const path of [operator, cwd, dir]) mkdirSync(path, { mode: 0o700 });
  return { root, operator, cwd, dir };
}

test.each(["OPENAI_API_KEY", "CODEX_API_KEY"])("a Codex session links the login into a new caller home with %s set", async (name) => {
  const s = hermeticFixture("codex");
  try {
    s.env[name] = "synthetic-key";
    const caller = join(s.root, "caller");
    const turn = await s.run(["--harness-home", caller]);
    expect(turn.exitCode, turn.stderr).toBe(0);
    expect(existsSync(join(caller, ".codex", "auth.json"))).toBe(true);
    expect(statSync(join(caller, ".codex", "auth.json")).ino).toBe(statSync(join(s.home, ".codex", "auth.json")).ino);
  } finally { s.cleanup(); }
}, 60_000);

test("a Kimi session links the store into a new caller home with OPENAI_API_KEY set, and the sandbox grants it", async () => {
  const s = hermeticFixture("kimi");
  try {
    s.env.OPENAI_API_KEY = "synthetic-key";
    const store = join(s.home, ".kimi-code", "credentials"), caller = join(s.root, "caller");
    put(join(store, "kimi-code.json"));
    const turn = await s.run(["--harness-home", caller]);
    expect(turn.exitCode, turn.stderr).toBe(0);
    const link = join(caller, ".kimi-code", "credentials");
    expect(lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(store);
    const argv = readFileSync(join(s.state, "scode.txt"), "utf8").split("\n");
    expect(argv.some((value, index) => value === store && argv[index - 1] === "--allow")).toBe(true);
  } finally { s.cleanup(); }
}, 60_000);

test("a hermetic Codex session links the login with CODEX_API_KEY set: the app-server does not read it", async () => {
  const s = hermeticFixture("codex");
  try {
    s.env.CODEX_API_KEY = "synthetic-key";
    const turn = await s.run(["--hermetic"]);
    expect(turn.exitCode, turn.stderr).toBe(0);
    const home = turn.events.find((event) => event.type === "session_started")!.private_home as string;
    expect(existsSync(join(home, ".codex", "auth.json"))).toBe(true);
    unlinkSync(join(s.home, ".codex", "auth.json"));
    const refused = await s.run(["--hermetic"]);
    expect(refused.exitCode).not.toBe(0);
    expect(`${refused.stdout}${refused.stderr}`).toContain("a session does not read CODEX_API_KEY");
  } finally { s.cleanup(); }
}, 60_000);

test("a Codex session or TUI meter follows the stored login, and a run's follows CODEX_API_KEY", () => {
  const { operator, cwd } = place();
  put(join(operator, ".codex", "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "synthetic" } }));
  const env = { PATH: "", HOME: operator, CODEX_HOME: join(operator, ".codex"), CODEX_API_KEY: "synthetic" };
  const upstream = (interactive: boolean) => {
    const adapter = getAdapter("codex", env);
    adapter.interactiveCommand = interactive;
    return adapter.defaultRouteUpstream({ agent: "codex", prompt: "", cwd });
  };
  expect(upstream(false)).toBe(CODEX_API_ENDPOINT);
  expect(upstream(true)).toBe(CODEX_CHATGPT_ENDPOINT);
  for (const file of ["session/cli-request", "tui-command"]) {
    expect(readFileSync(join(import.meta.dir, `../src/${file}.ts`), "utf8")).toContain("adapter.interactiveCommand = true;");
  }
});

test("which key replaces the login, for each harness and configuration", () => {
  const key = "synthetic-key";
  const at = (agent: AgentId, env: Record<string, string>, files: Record<string, string> = {}) => {
    const { dir, cwd } = place();
    for (const [name, text] of Object.entries(files)) put(name.startsWith("work/") ? join(cwd, name.slice(5)) : join(dir, name), text);
    return callerHarnessHomeLogin(agent, env, false, { dir, cwd });
  };
  const auth = (selectedType: string) => JSON.stringify({ security: { auth: { selectedType } } });
  for (const agent of ["codex", "kimi", "gemini", "qwen", "claude", "cursor", "droid", "aider", "agy", "pi", "opencode"] as const) {
    expect([agent, at(agent, {})]).toEqual([agent, "required"]);
    expect([agent, callerHarnessHomeLogin(agent, {}, true, { dir: "/", cwd: "/" })]).toEqual([agent, "none"]);
  }
  for (const name of ["CODEX_API_KEY", "OPENAI_API_KEY"]) expect(at("codex", { [name]: key })).toBe("optional");
  expect(at("droid", { FACTORY_API_KEY: key })).toBe("optional");
  expect(at("aider", { OPENAI_API_KEY: key })).toBe("optional");
  expect(at("agy", { GEMINI_API_KEY: key })).toBe("required");
  expect(at("cursor", { CURSOR_API_KEY: key })).toBe("none");
  expect(at("claude", { ANTHROPIC_API_KEY: key })).toBe("none");
  expect(at("claude", { CLAUDE_CODE_OAUTH_TOKEN: key })).toBe("none");
  expect(at("claude", { ANTHROPIC_AUTH_TOKEN: key })).toBe("optional");

  for (const name of ["KIMI_API_KEY", "OPENAI_API_KEY"]) {
    expect(at("kimi", { [name]: key })).toBe("optional");
    expect(at("kimi", { [name]: key }, { ".kimi-code/config.toml": `[providers.a]\ntype = "openai"\napi_key_env = "${name}"\n` })).toBe("none");
    expect(at("kimi", { [name]: key }, { ".kimi-code/config.toml": '[providers.a.oauth]\nstorage = "file"\n' })).toBe("optional");
  }

  expect(at("gemini", { GOOGLE_API_KEY: key })).toBe("optional");
  expect(at("gemini", { GEMINI_API_KEY: key })).toBe("none");
  expect(at("gemini", { GEMINI_API_KEY: key, GOOGLE_GENAI_USE_GCA: "true" })).toBe("optional");
  expect(at("gemini", { GEMINI_API_KEY: key }, { ".gemini/settings.json": auth("oauth-personal") })).toBe("optional");
  expect(at("gemini", { GEMINI_API_KEY: key }, { "work/.gemini/settings.json": auth("oauth-personal") })).toBe("optional");
  expect(at("gemini", { GEMINI_API_KEY: key }, { ".gemini/settings.json": "not json" })).toBe("optional");

  const trio = { OPENAI_API_KEY: key, OPENAI_BASE_URL: "http://127.0.0.1:9/v1", OPENAI_MODEL: "m" };
  for (const name of ["OPENAI_API_KEY", "DASHSCOPE_API_KEY", "QWEN_API_KEY"]) expect(at("qwen", { [name]: key })).toBe("optional");
  expect(at("qwen", trio)).toBe("none");
  expect(at("qwen", trio, { ".qwen/settings.json": auth("qwen-oauth") })).toBe("optional");
});

test("an optional login is linked where its place is free, and refuses nothing otherwise", () => {
  const f = place();
  const open = (agent: AgentId, dir: string) => openCallerHarnessHome({ agent, dir, cwd: f.cwd, blockedPaths: [f.operator],
    sourceHome: agent === "codex" ? join(f.operator, ".codex") : f.operator, sourceEnv: { HOME: f.operator }, apiKeyAuth: false, loginOptional: true });
  const source = join(f.operator, ".codex", "auth.json"), at = (dir: string) => join(dir, ".codex", "auth.json");
  mkdirSync(dirname(source), { mode: 0o700 });
  // No login: the session starts without one.
  const none = join(f.root, "none");
  open("codex", none).verify();
  expect(existsSync(at(none))).toBe(false);
  for (const agent of ["kimi", "qwen", "droid", "gemini", "claude"] as const) open(agent, join(f.root, `none-${agent}`)).verify();
  expect(callerHarnessHomeSharedLogins("kimi", f.operator, {}, f.cwd, false, join(f.root, "none-kimi"))).toEqual([]);
  // The caller's own login stays.
  put(source);
  const own = join(f.root, "own");
  put(at(own), "the caller's");
  open("codex", own).verify();
  expect(readFileSync(at(own), "utf8")).toBe("the caller's");
  // A link codemux made is checked as on every launch with the login.
  open("codex", none).verify();
  expect(statSync(at(none)).ino).toBe(statSync(source).ino);
  linkSync(source, `${source}.old`);
  unlinkSync(source);
  put(source, "a new login");
  expect(() => open("codex", none)).toThrow("login link changed");
  // Kimi: a store of the caller's own is not replaced, and the operator's is not granted beside it.
  put(join(f.operator, ".kimi-code", "credentials", "kimi-code.json"));
  const kimi = join(f.root, "kimi");
  put(join(kimi, ".kimi-code", "credentials", "kimi-code.json"), "the caller's");
  open("kimi", kimi).verify();
  expect(readFileSync(join(kimi, ".kimi-code", "credentials", "kimi-code.json"), "utf8")).toBe("the caller's");
  expect(callerHarnessHomeSharedLogins("kimi", f.operator, {}, f.cwd, false, kimi)).toEqual([]);
  expect(callerHarnessHomeSharedLogins("kimi", f.operator, {}, f.cwd, false, join(f.root, "new"))).toHaveLength(2);
});

test("an optional login that cannot be linked is reported once and does not refuse the session", () => {
  const f = place();
  const notices: string[] = [];
  const error = spyOn(console, "error").mockImplementation((...values: unknown[]) => { notices.push(values.join(" ")); });
  const open = (agent: AgentId, loginOptional: boolean) => openCallerHarnessHome({ agent, dir: join(f.root, `no-link-${agent}`), cwd: f.cwd,
    blockedPaths: [f.operator], sourceHome: f.operator, sourceEnv: { HOME: f.operator }, apiKeyAuth: false, loginOptional });
  try {
    // A symlinked login, an expired access token, and a store reached through a link.
    mkdirSync(join(f.operator, ".factory"), { mode: 0o700 });
    symlinkSync(put(join(f.root, "elsewhere", "auth.json")), join(f.operator, ".factory", "auth.json"));
    put(join(f.operator, ".qwen", "oauth_creds.json"), JSON.stringify({ access_token: "synthetic", token_type: "Bearer", expiry_date: 1 }));
    put(join(f.root, "store", "kimi-code.json"));
    mkdirSync(join(f.operator, ".kimi-code"), { mode: 0o700 });
    symlinkSync(join(f.root, "store"), join(f.operator, ".kimi-code", "credentials"));
    for (const agent of ["droid", "qwen", "kimi"] as const) expect(() => open(agent, false)).toThrow();
    for (const agent of ["droid", "qwen", "kimi"] as const) open(agent, true).verify();
    expect(notices.map((line) => /^codemux: (\w+)'s login was not put into /.exec(line)?.[1])).toEqual(["droid", "qwen"]);
    expect(callerHarnessHomeSharedLogins("kimi", f.operator, {}, f.cwd, false, join(f.root, "no-link-kimi"))).toEqual([]);
  } finally { error.mockRestore(); }
});
