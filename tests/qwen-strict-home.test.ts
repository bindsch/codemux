import { afterAll, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { QwenAdapter } from "../src/adapters/qwen.js";
import { QWEN_ACCESS_ONLY_REFRESH_TOKEN } from "../src/qwen-access-login.js";
import {
  createQwenStrictHome, openQwenSessionStrictHome, previewQwenStrictHome, qwenStrictEnvironment, qwenUsesApiKey,
} from "../src/qwen-strict-home.js";
import type { SandboxOptions } from "../src/sandbox.js";
import type { RunRequest } from "../src/types.js";

// Fixture trees only: no harness and no model is started.
mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/qwen-strict-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let count = 0;
/** A fresh operator Qwen home; `make` false leaves it absent. */
const brand = (make = true): string => {
  const dir = join(root, `brand-${count += 1}`, ".qwen");
  if (make) mkdirSync(dir, { recursive: true });
  return dir;
};
const login = (expiry = Date.now() + 3_600_000) => JSON.stringify({
  access_token: "fixture-access", token_type: "Bearer", refresh_token: "fixture-refresh", expiry_date: expiry,
});
const SESSION = "0b6f2c1e-3a4d-4e5f-8a9b-0c1d2e3f4a5b";

test("a run home inherits the settings file and is removed by finalize", () => {
  const home = brand();
  writeFileSync(join(home, "settings.json"), '{"ui":{"theme":"dark"}}');
  const strict = createQwenStrictHome(home, true);
  expect(dirname(strict.home)).toBe(join(home, ".codemux-hermetic"));
  expect(strict.home).toMatch(/\/run-\d+-/);
  expect(lstatSync(strict.home).mode & 0o777).toBe(0o700);
  expect(readFileSync(join(strict.home, "settings.json"), "utf8")).toBe('{"ui":{"theme":"dark"}}');
  // An API-key launch receives no login file.
  expect(existsSync(join(strict.home, "oauth_creds.json"))).toBe(false);
  strict.finalize();
  expect(existsSync(strict.home)).toBe(false);
  strict.finalize();
});

test("an OAuth launch receives the access-only login, never the refresh token", () => {
  const home = brand();
  writeFileSync(join(home, "oauth_creds.json"), login());
  const strict = createQwenStrictHome(home, false);
  const written = JSON.parse(readFileSync(join(strict.home, "oauth_creds.json"), "utf8"));
  expect(written.access_token).toBe("fixture-access");
  expect(written.refresh_token).toBe(QWEN_ACCESS_ONLY_REFRESH_TOKEN);
  strict.finalize();
  // An expired login refuses the launch and leaves no directory behind.
  writeFileSync(join(home, "oauth_creds.json"), login(Date.now() - 1));
  expect(() => createQwenStrictHome(home, false)).toThrow("expired access token");
  expect(readdirSync(join(home, ".codemux-hermetic"))).toEqual([]);
});

test("a missing Qwen home, a missing login, and a symlinked settings file are not errors", () => {
  const absent = brand(false);
  const first = createQwenStrictHome(absent, false);
  expect(readdirSync(first.home)).toEqual([]);
  first.finalize();
  const home = brand();
  writeFileSync(join(root, "secret.json"), '{"secret":true}');
  symlinkSync(join(root, "secret.json"), join(home, "settings.json"));
  const second = createQwenStrictHome(home, false);
  expect(readdirSync(second.home)).toEqual([]);
  second.finalize();
});

test("the environment moves every Qwen home path into the granted directory", () => {
  expect(qwenStrictEnvironment("/x/home")).toEqual({
    QWEN_HOME: "/x/home", QWEN_RUNTIME_DIR: "/x/home",
    QWEN_CODE_TRUSTED_FOLDERS_PATH: "/x/home/trusted-folders.json",
    QWEN_CODE_MCP_APPROVALS_PATH: "/x/home/mcp-approvals.json",
  });
  expect(qwenUsesApiKey({ OPENAI_API_KEY: "k", OPENAI_BASE_URL: "u", OPENAI_MODEL: "m" })).toBe(true);
  expect(qwenUsesApiKey({ OPENAI_API_KEY: "k", OPENAI_BASE_URL: "u" })).toBe(false);
  expect(qwenUsesApiKey({})).toBe(false);
});

test("a preview names a directory and creates nothing", () => {
  const home = brand(false);
  expect(previewQwenStrictHome(home).home).toBe(join(home, ".codemux-hermetic", "preview"));
  expect(existsSync(home)).toBe(false);
});

test("a session home is keyed by the session id, kept, and refreshed on every turn", () => {
  const home = brand();
  writeFileSync(join(home, "settings.json"), '{"turn":1}');
  const first = openQwenSessionStrictHome(home, SESSION, true);
  expect(first.home).toBe(join(home, ".codemux-hermetic", "strict-sessions", SESSION));
  mkdirSync(join(first.home, "projects"));
  first.finalize();
  // The transcript directory survives finalize and the next turn.
  writeFileSync(join(home, "settings.json"), '{"turn":2}');
  const second = openQwenSessionStrictHome(home, SESSION, true);
  expect(second.home).toBe(first.home);
  expect(existsSync(join(second.home, "projects"))).toBe(true);
  expect(readFileSync(join(second.home, "settings.json"), "utf8")).toBe('{"turn":2}');
  // A name that is not a session id could leave the sessions directory.
  for (const id of ["", "..", "../x", "not-a-session"]) expect(() => openQwenSessionStrictHome(home, id, true)).toThrow("session id");
});

const adapter = (home: string, extra: NodeJS.ProcessEnv = {}) =>
  new QwenAdapter(() => "/opt/bin/qwen", { HOME: dirname(home), QWEN_HOME: home, PATH: "/usr/bin:/bin", ...extra });
const request = (extra: Partial<RunRequest> = {}): RunRequest =>
  ({ agent: "qwen", prompt: "hi", autonomy: "read-only", sandboxed: true, cwd: root, ...extra }) as RunRequest;

test("a strict run prepares the private home, grants it, and points Qwen at it", () => {
  const home = brand();
  const qwen = adapter(home);
  const sandbox: SandboxOptions = { strict: true };
  const context = qwen.prepareRun(request(), "standard", sandbox);
  const strict = context.qwenStrictHome!.home;
  expect(sandbox.harnessStateDirs).toEqual([strict]);
  expect(qwen.getRunEnv(request(), context)).toMatchObject({ QWEN_HOME: strict, QWEN_RUNTIME_DIR: strict });
  // The argv is the non-strict one: the home rides the environment.
  expect(qwen.buildRunCommand(request(), context)).toEqual(qwen.buildRunCommand(request(), {}));
  qwen.cleanupRunSync(context);
  expect(existsSync(strict)).toBe(false);
});

test("a strict run keeps its effort settings file inside the private home", () => {
  const home = brand();
  const qwen = adapter(home);
  const sandbox: SandboxOptions = { strict: true };
  const context = qwen.prepareRun(request({ effort: "low" }), "standard", sandbox);
  const strict = context.qwenStrictHome!.home;
  expect(context.qwenEffortSettings!.path.startsWith(`${strict}/`)).toBe(true);
  expect(existsSync(join(home, ".codemux"))).toBe(false);
  qwen.cleanupRunSync(context);
  expect(existsSync(strict)).toBe(false);
});

test("without strict nothing changes: no home, no grant, no redirect", () => {
  const home = brand();
  const qwen = adapter(home);
  for (const sandbox of [undefined, {} as SandboxOptions, { strict: false } as SandboxOptions]) {
    const context = qwen.prepareRun(request(), "standard", sandbox);
    expect(context.qwenStrictHome).toBeUndefined();
    expect(sandbox?.harnessStateDirs).toBeUndefined();
    expect(qwen.getRunEnv(request(), context).QWEN_HOME).toBeUndefined();
    qwen.cleanupRunSync(context);
  }
  expect(existsSync(join(home, ".codemux-hermetic"))).toBe(false);
});

test("a caller block over the private home refuses and leaves no directory", () => {
  const home = brand();
  const qwen = adapter(home);
  expect(() => qwen.prepareRun(request(), "standard", { strict: true, blockPaths: [home] })).toThrow("--sandbox-block");
  expect(readdirSync(join(home, ".codemux-hermetic"))).toEqual([]);
});

test("a strict print-only preview creates nothing and names the preview directory", () => {
  const home = brand(false);
  const qwen = adapter(home);
  const sandbox: SandboxOptions = { strict: true };
  const context = qwen.prepareRun(request(), "standard", sandbox, { printOnly: true });
  expect(sandbox.harnessStateDirs).toEqual([join(home, ".codemux-hermetic", "preview")]);
  expect(existsSync(home)).toBe(false);
  qwen.cleanupRunSync(context);
});
