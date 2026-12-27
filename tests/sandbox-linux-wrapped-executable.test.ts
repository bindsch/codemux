import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setScodeAccountHomeForTests } from "../src/account-home.js";
import { buildScodeCommand } from "../src/sandbox.js";
import { hiddenFromLinuxSandbox } from "../src/sandbox-command.js";

// On Linux scode shows the sandbox only the system roots, HOME and the
// project. An env-wrapped harness installed elsewhere (a bun prefix beside
// HOME, seen live on 2026-12-07 with agy) did not exist inside the sandbox:
// "env: '<prefix>/bin/agy': No such file or directory".
mkdirSync(join(import.meta.dir, "../scratch/fix"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/fix/linux-wrapped-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const cwd = join(root, "project");
const binary = join(root, "prefix", "bin", "harness");
mkdirSync(cwd);
mkdirSync(join(root, "prefix", "bin"), { recursive: true });
writeFileSync(binary, "#!/bin/sh\n");
chmodSync(binary, 0o755);

const values = (argv: string[], flag: string) => argv.flatMap((arg, index) => arg === flag ? [argv[index + 1]!] : []);
const build = (command: string[], platform: NodeJS.Platform, allowRo = true) =>
  buildScodeCommand(command, cwd, "low", {}, "scode", { HOME: join(root, "home"), PATH: "/usr/bin:/bin" }, allowRo, false, false, platform);

test("linux: an env-wrapped executable outside the visible roots gets an exact read-only grant at standard trust", () => {
  const argv = build(["/usr/bin/env", "HOME=/private-home", binary], "linux");
  expect(values(argv, "--allow-ro")).toEqual([binary]);
  expect(values(argv, "--allow")).not.toContain(binary);
});

test("no grant for a system executable, on macOS, or without scode's --allow-ro", () => {
  expect(values(build(["/usr/bin/env", "HOME=/private-home", "/bin/sh"], "linux"), "--allow-ro")).toEqual([]);
  expect(values(build(["/bin/sh"], "linux"), "--allow-ro")).toEqual([]);
  expect(values(build([binary], "darwin"), "--allow-ro")).toEqual([]);
  expect(values(build([binary], "linux", false), "--allow-ro")).toEqual([]);
  expect(values(build(["/usr/bin/env", "HOME=/private-home", binary], "darwin"), "--allow-ro")).toEqual([]);
  const old = build(["/usr/bin/env", "HOME=/private-home", binary], "linux", false);
  expect(values(old, "--allow-ro")).toEqual([]);
  expect(values(old, "--allow")).not.toContain(binary);
});

test("linux: a caller block over the wrapped executable leaves it ungranted outside strict, and refuses under strict", () => {
  const command = ["/usr/bin/env", "HOME=/private-home", binary];
  const env = { HOME: join(root, "home"), PATH: "/usr/bin:/bin" };
  const blocked = { blockPaths: [join(root, "prefix")], callerBlockPaths: [join(root, "prefix")] };
  const argv = buildScodeCommand(command, cwd, "low", blocked, "scode", env, true, false, false, "linux");
  expect(values(argv, "--allow-ro")).toEqual([]);
  expect(() => buildScodeCommand(command, cwd, "low", { ...blocked, strict: true }, "scode", env, true, false, false, "linux")).toThrow();
});

// Seen live on 2026-12-09 with Gemini installed under a bun prefix beside
// HOME: "bwrap: execvp <prefix>/node_modules/@google/gemini-cli/bundle/gemini.js:
// No such file or directory". scode binds no leading command on Linux.
test("linux: a leading executable outside the visible roots gets an exact read-only grant outside strict", () => {
  expect(values(build([binary], "linux"), "--allow-ro")).toEqual([binary]);
  // Under HOME, the project, or a system root it is visible already.
  const home = join(root, "home");
  expect(hiddenFromLinuxSandbox(binary, [home, cwd])).toBe(true);
  expect(hiddenFromLinuxSandbox(join(home, "bin", "harness"), [home, cwd])).toBe(false);
  expect(hiddenFromLinuxSandbox(join(cwd, "harness"), [home, cwd])).toBe(false);
  expect(hiddenFromLinuxSandbox("/usr/bin/env", [home, cwd])).toBe(false);
  // A relative path names nothing, and unusable roots hide nothing more.
  expect(hiddenFromLinuxSandbox("bin/harness", [home])).toBe(false);
  expect(hiddenFromLinuxSandbox(binary, [undefined, "relative"])).toBe(true);
});

test("linux: a Node-package harness outside the visible roots also gets its node_modules directory", () => {
  const modules = join(root, "prefix", "install", "node_modules");
  const launcher = join(modules, "@scope", "tool", "bundle", "cli.js");
  mkdirSync(join(modules, "@scope", "tool", "bundle"), { recursive: true });
  writeFileSync(launcher, "#!/usr/bin/env node\n");
  const env = { HOME: join(root, "home"), PATH: "/usr/bin:/bin" };
  const grants = (command: string[], agentId: "gemini" | "claude", platform: NodeJS.Platform = "linux") =>
    values(buildScodeCommand(command, cwd, "low", { agentId }, "scode", env, true, false, false, platform), "--allow-ro");
  // Leading and env-wrapped launches alike.
  expect(grants([launcher], "gemini").sort()).toEqual([launcher, modules].sort());
  expect(grants(["/usr/bin/env", "X=1", launcher], "gemini").sort()).toEqual([launcher, modules].sort());
  // Another harness gets the executable only; macOS never gets the directory outside strict.
  expect(grants([launcher], "claude")).toEqual([launcher]);
  expect(grants([launcher], "gemini", "darwin")).not.toContain(modules);
  // A caller block inside the directory leaves the directory ungranted.
  const blocked = { agentId: "gemini" as const, blockPaths: [join(modules, "other")], callerBlockPaths: [join(modules, "other")] };
  expect(values(buildScodeCommand([launcher], cwd, "low", blocked, "scode", env, true, false, false, "linux"), "--allow-ro")).toEqual([launcher]);
});

// Seen live on 2026-12-09 with OpenHands installed by uv: the launcher sat
// under HOME, its interpreter in a uv-managed Python beside HOME, and the
// launch ended with "env: '<launcher>': No such file or directory".
test("linux: a Python harness gets its hidden base interpreter, whether or not the launcher is hidden", () => {
  const home = join(root, "pyhome");
  const venv = join(home, ".local/share/uv/tools/openhands");
  const python = join(root, "uv-python/cpython-3.12");
  mkdirSync(join(venv, "bin"), { recursive: true });
  mkdirSync(join(python, "bin"), { recursive: true });
  mkdirSync(join(python, "lib/python3.12"), { recursive: true });
  writeFileSync(join(python, "lib/python3.12/os.py"), "");
  writeFileSync(join(venv, "pyvenv.cfg"), `home = ${join(python, "bin")}\n`);
  const launcher = join(venv, "bin/openhands");
  writeFileSync(launcher, "#!/bin/sh\n");
  const env = { HOME: home, PATH: "/usr/bin:/bin" };
  const grants = (command: string[], agentId: "openhands" | "aider" | "claude", platform: NodeJS.Platform = "linux") =>
    values(buildScodeCommand(command, cwd, "low", { agentId }, "scode", env, true, false, false, platform), "--allow-ro");
  // The launch keeps the operator's HOME, as the live one did. Without
  // this the result depended on the checkout: under the real account home
  // (a GitHub runner, a developer machine) scode blocks that home for the
  // fixture HOME, and the interpreter inside it is rightly not granted.
  setScodeAccountHomeForTests(home);
  try {
    // The environment under HOME is visible already; only the interpreter beside HOME is granted.
    expect(grants([launcher], "openhands")).toContain(python);
    expect(grants([launcher], "openhands")).not.toContain(venv);
    expect(grants(["/usr/bin/env", "HOME=/private-home", launcher], "aider")).toContain(python);
    expect(grants([launcher], "claude")).not.toContain(python);
    expect(grants([launcher], "openhands", "darwin")).not.toContain(python);
    // A HOME that is not the account home: scode blocks the account home,
    // and an interpreter inside it is not reopened as a directory.
    setScodeAccountHomeForTests(root);
    expect(grants([launcher], "openhands")).not.toContain(python);
  } finally {
    setScodeAccountHomeForTests(undefined);
  }
});

// Seen live on 2026-12-09 with a codemux checkout beside HOME: "aider:
// error: Unable to open config file: <codemux>/resources/aider-empty.yml".
test("linux: codemux's own resource files named in a launch are granted when its install is hidden", () => {
  const resource = realpathSync(join(import.meta.dir, "../resources/aider-empty.yml"));
  const grants = (home: string, platform: NodeJS.Platform) =>
    values(buildScodeCommand(["/usr/bin/aider", "--config", resource], cwd, "low", { agentId: "aider" }, "scode",
      { HOME: home, PATH: "/usr/bin:/bin" }, true, false, false, platform), "--allow-ro");
  expect(grants(join(root, "home"), "linux")).toContain(resource);
  // Visible already when the install is under HOME; never on macOS outside strict.
  expect(grants(realpathSync(join(import.meta.dir, "..")), "linux")).not.toContain(resource);
  expect(grants(join(root, "home"), "darwin")).not.toContain(resource);
});

// Review of 2026-12-10: inside a blocked operator store only the executable
// file is reopened, never a directory around it.
test("linux: an install directory inside a blocked operator store is not granted", () => {
  const store = join(root, "store");
  const modules = join(store, "node_modules");
  const launcher = join(modules, "tool", "cli.js");
  mkdirSync(join(modules, "tool"), { recursive: true });
  writeFileSync(launcher, "#!/usr/bin/env node\n");
  const argv = buildScodeCommand([launcher], cwd, "low", { agentId: "gemini", harnessHomeBlockedPaths: [store] }, "scode",
    { HOME: join(root, "home"), PATH: "/usr/bin:/bin" }, true, false, false, "linux");
  expect(values(argv, "--allow-ro")).toContain(launcher);
  expect(values(argv, "--allow-ro")).not.toContain(modules);
});
