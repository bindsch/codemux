import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { scodeAccountHome } from "../src/account-home.js";
import { ConfigError, loadConfig } from "../src/config.js";
import { buildScodeCommand, type SandboxOptions } from "../src/sandbox.js";
import { configuredReadOnlyGrants, withOperatorReadOnlyGrants } from "../src/sandbox-operator-grants.js";

// Fixture trees only: no harness and no model is started.
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/operator-grants-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
// The launch keeps the account home, as a plain run does; the fixtures
// stand in for program directories somewhere beneath it.
const account = realpathSync(homedir());
const home = join(root, "tree");
const project = join(home, "project");
mkdirSync(project, { recursive: true });
const env: NodeJS.ProcessEnv = { HOME: account, PATH: "/usr/bin:/bin" };
const dir = (path: string) => { mkdirSync(path, { recursive: true }); return path; };
const values = (argv: string[], flag: string) => argv.slice(0, argv.indexOf("--"))
  .flatMap((value, index) => value === flag ? [argv[index + 1]!] : []);
const build = (options: SandboxOptions, allowRo = true, environment = env) =>
  buildScodeCommand(["/bin/echo"], project, "low", options, "scode", environment, allowRo);
const config = (text: string) => {
  const path = join(root, `config-${Math.random().toString(16).slice(2)}.yaml`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};

test("a configured path is granted read-only in strict and plain sandboxes", () => {
  const hooks = dir(join(home, "tools/hooks"));
  for (const strict of [true, false]) {
    expect(values(build({ strict, allowReadOnlyPaths: [hooks] }), "--allow-ro")).toContain(hooks);
    expect(values(build({ strict, allowReadOnlyPaths: [hooks] }), "--allow")).not.toContain(hooks);
  }
  // Nothing configured, nothing granted.
  expect(values(build({ strict: true }), "--allow-ro")).not.toContain(hooks);
});

test("an untrusted launch takes no configured path", () => {
  const hooks = dir(join(home, "tools/untrusted"));
  expect(values(build({ trust: "untrusted", allowReadOnlyPaths: [hooks] }), "--allow-ro")).toEqual([]);
});

test("a missing path is skipped and a symlink is granted at its target", () => {
  const target = dir(join(home, "tools/real"));
  const link = join(home, "tools/link");
  symlinkSync(target, link);
  const argv = build({ strict: true, allowReadOnlyPaths: [join(home, "tools/absent"), link] });
  expect(values(argv, "--allow-ro").filter((path) => path.startsWith(home))).toEqual([target]);
});

test("a block over the path, or inside it, omits the grant", () => {
  const store = dir(join(home, "store"));
  const hooks = dir(join(store, "hooks"));
  const inner = dir(join(hooks, "private"));
  // A caller block that covers the path.
  expect(values(build({ strict: true, allowReadOnlyPaths: [hooks], blockPaths: [store] }), "--allow-ro")).not.toContain(hooks);
  // A caller block inside the path.
  expect(values(build({ strict: true, allowReadOnlyPaths: [hooks], blockPaths: [inner] }), "--allow-ro")).not.toContain(hooks);
  // The operator store a private harness home blocks is not reopened.
  expect(values(build({ strict: true, allowReadOnlyPaths: [hooks], harnessHomeBlockedPaths: [store] }), "--allow-ro")).not.toContain(hooks);
});

test("the root, the account home, and a parent of the home are refused", () => {
  for (const path of ["/", account, dirname(account)]) {
    expect(() => build({ strict: true, allowReadOnlyPaths: [path] })).toThrow("sandboxAllowRo refuses");
  }
  expect(() => build({ strict: true, allowReadOnlyPaths: ["relative/path"] })).toThrow("absolute paths");
});

test("a launch under a private HOME takes no path beneath the account home", () => {
  const hooks = dir(join(home, "tools/private-home"));
  const privateHome = dir(join(root, "private-home"));
  const argv = build({ strict: true, allowReadOnlyPaths: [hooks] }, true, { ...env, HOME: privateHome });
  // The fixture sits beneath the account home on a workstation checkout,
  // and beside it where the checkout lives on another volume: only the
  // first is withheld. An account home that cannot be looked up withholds nothing.
  const accountHome = scodeAccountHome();
  const beneath = accountHome !== null && hooks.startsWith(`${realpathSync(accountHome)}/`);
  expect(values(argv, "--allow-ro").includes(hooks)).toBe(!beneath);
});

test("an scode without read-only grants refuses the configured list", () => {
  const hooks = dir(join(home, "tools/old"));
  expect(() => build({ strict: true, allowReadOnlyPaths: [hooks] }, false)).toThrow("scode 0.6.7 or newer");
  // An empty list never refuses, and neither does a list no grant comes from:
  // a missing path, or one a block covers.
  expect(() => build({ strict: true, allowReadOnlyPaths: [] }, false)).not.toThrow();
  expect(() => build({ strict: true, allowReadOnlyPaths: [join(home, "tools/never-made")] }, false)).not.toThrow();
  expect(() => build({ strict: true, allowReadOnlyPaths: [hooks], blockPaths: [hooks] }, false)).not.toThrow();
});

test("a path already readable through another grant is not repeated", () => {
  const state = dir(join(home, "state"));
  const inside = dir(join(state, "hooks"));
  const argv = build({ strict: true, harnessStateDirs: [state], allowReadOnlyPaths: [inside] });
  expect(values(argv, "--allow-ro")).not.toContain(inside);
  expect(values(argv, "--allow")).toContain(state);
});

test("the configuration key is a list of absolute paths", () => {
  expect(loadConfig(config("sandboxAllowRo:\n  - /opt/tools/hooks\n")).sandboxAllowRo).toEqual(["/opt/tools/hooks"]);
  expect(loadConfig(config("defaultAgent: claude\n")).sandboxAllowRo).toBeUndefined();
  for (const bad of ["sandboxAllowRo: /opt/tools\n", "sandboxAllowRo:\n  - relative\n", "sandboxAllowRo:\n  - 3\n"]) {
    expect(() => loadConfig(config(bad))).toThrow(ConfigError);
  }
});

test("the configured list reaches a launch's sandbox options", () => {
  expect(configuredReadOnlyGrants(() => ({ sandboxAllowRo: ["/opt/x"] }))).toEqual(["/opt/x"]);
  expect(configuredReadOnlyGrants(() => ({}))).toEqual([]);
  const options: SandboxOptions = { strict: true };
  expect(withOperatorReadOnlyGrants(options, ["/opt/x"])).toEqual({ strict: true, allowReadOnlyPaths: ["/opt/x"] });
  // A launch without the operator's customization takes none of the list.
  const isolated: SandboxOptions = { strict: true, noOperatorGrants: true };
  expect(withOperatorReadOnlyGrants(isolated, ["/opt/x"])).toBe(isolated);
  // Nothing configured leaves the options object untouched; no sandbox, no options.
  expect(withOperatorReadOnlyGrants(options, [])).toBe(options);
  expect(withOperatorReadOnlyGrants(undefined, ["/opt/x"])).toBeUndefined();
});
