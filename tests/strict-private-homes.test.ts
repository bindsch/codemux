/** Regression tests for the strict private home of Qwen (review
 * round 7): the untrusted preset takes the same home as --sandbox-strict,
 * and a session home drops what the operator removed. Fixture trees only: no harness and no model is started. */
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { QwenAdapter } from "../src/adapters/qwen.js";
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
const request = (agent: "qwen"): RunRequest =>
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

test("without strict or untrusted qwen prepares no home", () => {
  const home = operator();
  for (const sandbox of [{} as SandboxOptions, { trust: "standard" } as SandboxOptions, { trust: "trusted" } as SandboxOptions]) {
    const qwen = new QwenAdapter(() => "/opt/bin/qwen", { HOME: home, QWEN_HOME: join(home, ".qwen"), PATH: "/usr/bin:/bin" });
    expect(qwen.prepareRun(request("qwen"), sandbox.trust, sandbox).qwenStrictHome).toBeUndefined();
    expect(sandbox.harnessStateDirs).toBeUndefined();
  }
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
