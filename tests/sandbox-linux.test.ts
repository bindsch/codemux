// What the Linux sandbox needs beyond scode's own mounts (src/sandbox-linux.ts).
// The live failures (2026-12-29): "bwrap: execvp <install>/codex.js: No such
// file or directory" for a Codex outside HOME, and "scode: cannot enforce
// Linux block because its parent does not exist: <HOME>/.cache/cline".
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scodeAccountHome } from "../src/account-home.js";
import { applyHarnessHomeSandboxBlocks, harnessHomeBlockedPaths } from "../src/launch/harness-home-sandbox.js";
import { buildScodeCommand, type SandboxOptions } from "../src/sandbox.js";
import { linuxBlockPath } from "../src/sandbox-linux.js";

let root: string, home: string, work: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-sandbox-linux-")));
  home = join(root, "home");
  work = join(root, "work");
  mkdirSync(home);
  mkdirSync(work);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function file(path: string, text: string, mode = 0o600): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
  return path;
}

function build(command: string[], options: SandboxOptions = {}, platform: NodeJS.Platform = "linux", PATH = "/usr/bin:/bin"): string[] {
  return buildScodeCommand(command, work, "read-only", options, "scode", { HOME: home, PATH }, true, false, true, platform);
}
const values = (argv: string[], flag: string): string[] =>
  argv.slice(0, argv.indexOf("--")).flatMap((word, index) => word === flag ? [argv[index + 1]!] : []);

/** The layout of the failed install: a wrapper, and its platform package beside it. */
function install(prefix: string): string {
  const modules = join(prefix, "node_modules");
  file(join(modules, "@openai/codex/package.json"),
    JSON.stringify({ optionalDependencies: { "@openai/codex-linux-x64": "1", "@openai/codex-darwin-x64": "1" }, dependencies: { "../../secret": "1" } }));
  file(join(modules, "@openai/codex-linux-x64/package.json"), "{}");
  file(join(modules, "@openai/codex-linux-x64/answer"), "from the platform package\n");
  file(join(modules, "unrelated/package.json"), "{}");
  file(join(prefix, "secret/token"), "secret\n");
  return file(join(modules, "@openai/codex/bin/codex.js"),
    '#!/bin/sh\ncat "$(dirname "$0")/../../codex-linux-x64/answer"\ncat "$(dirname "$0")/../../../secret/token" 2>/dev/null\nexit 0\n', 0o700);
}

test("a package outside HOME is granted with its declared packages and nothing else", () => {
  const program = install(join(root, "opt"));
  const modules = join(root, "opt/node_modules/@openai");
  const expected = [join(modules, "codex"), join(modules, "codex-linux-x64")];
  expect(values(build([program]), "--allow-ro").sort()).toEqual(expected);
  // A hermetic run starts the harness through env.
  expect(values(build(["/usr/bin/env", `HOME=${work}`, program]), "--allow-ro").sort()).toEqual(expected);
  expect(values(build([program], { strict: true }), "--allow-ro").sort()).toEqual(expected);
});

test("a node_modules folder that holds only the harness is one grant", () => {
  const program = install(join(root, "opt"));
  const modules = join(root, "opt/node_modules");
  rmSync(join(modules, "unrelated"), { recursive: true });
  file(join(modules, ".bin/codex"), "");
  expect(values(build([program]), "--allow-ro")).toEqual([modules]);
  // A cache folder there can hold anything.
  file(join(modules, ".cache/data"), "");
  expect(values(build([program]), "--allow-ro")).toHaveLength(2);
});

test("a stray @file in node_modules is not a scope: the packages are granted one by one (review 2026-12-29)", () => {
  const program = install(join(root, "opt"));
  rmSync(join(root, "opt/node_modules/unrelated"), { recursive: true });
  file(join(root, "opt/node_modules/@stray"), "");
  expect(values(build([program]), "--allow-ro").sort()).toEqual(["codex", "codex-linux-x64"].map((name) => join(root, "opt/node_modules/@openai", name)));
});

test("a program that scode already mounts gets no grant, and macOS none at all", () => {
  expect(values(build([install(join(home, "opt"))]), "--allow-ro")).toEqual([]);
  expect(values(build([install(join(root, "opt"))], {}, "darwin"), "--allow-ro")).toEqual([]);
});

test("a single program file is granted alone", () => {
  const program = file(join(root, "other-home/.kimi-code/bin/kimi"), "\x7fELF", 0o700);
  expect(values(build([program]), "--allow-ro")).toEqual([program]);
});

test("Cursor's version folder and a Python environment are granted whole", () => {
  const cursor = file(join(root, "share/cursor-agent/versions/1/cursor-agent"), "#!/bin/sh\n", 0o700);
  expect(values(build([cursor]), "--allow-ro")).toEqual([dirname(cursor)]);
  const aider = file(join(root, "venv/bin/aider"), "#!/bin/sh\n", 0o700);
  file(join(root, "venv/pyvenv.cfg"), "");
  expect(values(build([aider]), "--allow-ro")).toEqual([join(root, "venv")]);
});

test("a package store grants the store entries, which hold the links", () => {
  const store = join(root, "x/node_modules/.pnpm");
  const program = file(join(store, "pi@1/node_modules/pi/cli.js"), "#!/bin/sh\n", 0o700);
  file(join(store, "pi@1/node_modules/pi/package.json"), '{"dependencies":{"dep":"1"}}');
  file(join(store, "dep@1/node_modules/dep/package.json"), "{}");
  symlinkSync("../../dep@1/node_modules/dep", join(store, "pi@1/node_modules/dep"));
  expect(values(build([program]), "--allow-ro").sort()).toEqual([join(store, "dep@1/node_modules"), join(store, "pi@1/node_modules")]);
});

// With an `allowed` list in the account's own scode configuration, codemux
// leaves the decision to scode, and nothing here is refused.
const hostScodeAllows = ((): boolean => {
  try { return /^\s*allowed(?:_ro)?\s*:/m.test(readFileSync(join(scodeAccountHome() ?? "/", ".config/scode/sandbox.yaml"), "utf8")); }
  catch { return false; }
})();

test.skipIf(hostScodeAllows)("a layout without a safe grant is refused by name", () => {
  const checkout = file(join(root, "src/pi/dist/cli.js"), "#!/bin/sh\n", 0o700);
  file(join(root, "src/pi/package.json"), '{"bin":{"pi":"dist/cli.js"}}');
  expect(() => build([checkout])).toThrow(`cannot run ${checkout}: it belongs to the source checkout ${join(root, "src/pi")}`);

  const linked = file(join(root, "l/node_modules/pi/cli.js"), "#!/bin/sh\n", 0o700);
  file(join(root, "l/node_modules/pi/package.json"), '{"dependencies":{"dep":"1"}}');
  symlinkSync(join(root, "src/pi"), join(root, "l/node_modules/dep"));
  expect(() => build([linked])).toThrow(`its package dep is a link (${join(root, "l/node_modules/dep")})`);

  const script = file(join(root, "s/node_modules/pi/cli.js"), "#!/usr/bin/env codemux-no-such-node\n", 0o700);
  expect(() => build([script])).toThrow("its interpreter codemux-no-such-node is not in a folder the sandbox can read");
  // The user's own scode configuration may grant what codemux cannot judge;
  // the interpreter is found when it is in HOME.
  file(join(home, "bin/codemux-no-such-node"), "", 0o700);
  expect(values(build([script], {}, "linux", join(home, "bin")), "--allow-ro")).toEqual([dirname(dirname(script))]);
});

test.skipIf(hostScodeAllows)("a source checkout inside a folder the launch already grants is not refused (review 2026-12-29)", () => {
  const checkout = file(join(root, "caller/pi/dist/cli.js"), "#!/bin/sh\n", 0o700);
  file(join(root, "caller/pi/package.json"), '{"bin":{"pi":"dist/cli.js"}}');
  expect(() => build([checkout])).toThrow("it belongs to the source checkout");
  const argv = build([checkout], { harnessStateDirs: [join(root, "caller")] });
  expect(values(argv, "--allow")).toContain(join(root, "caller"));
  expect(values(argv, "--allow-ro")).toEqual([]);
});

test.skipIf(hostScodeAllows)("an installation folder that also holds a login is refused (review 2026-12-29)", () => {
  const program = file(join(root, "venv/bin/aider"), "#!/bin/sh\n", 0o700);
  file(join(root, "venv/pyvenv.cfg"), "");
  file(join(root, "venv/oauth-keys.env"), "synthetic");
  expect(values(build([program]), "--allow-ro")).toEqual([join(root, "venv")]);
  expect(() => build([program], { harnessHomeBlockedPaths: [join(root, "venv/oauth-keys.env")] })).toThrow("also holds a login");
});

test("a caller's block over the installation is refused", () => {
  const program = install(join(root, "opt"));
  expect(() => build([program], { blockPaths: [join(root, "opt")] })).toThrow("--sandbox-block");
});

test("every operator store with a missing parent is blocked at the topmost missing folder", () => {
  const options: SandboxOptions = {};
  applyHarnessHomeSandboxBlocks(options, join(root, "caller"), harnessHomeBlockedPaths({ HOME: home }, home, work));
  const command = [file(join(home, "bin/codex"), "\x7fELF", 0o700)];
  const blocks = values(build(command, options), "--block");
  // scode accepts a block only when its parent exists.
  expect(blocks.filter((path) => !existsSync(path) && !existsSync(dirname(path)))).toEqual([]);
  // No store loses its block.
  for (const store of options.harnessHomeBlockedPaths!) {
    expect(blocks.some((block) => store === block || store.startsWith(`${block}/`)), store).toBe(true);
  }
  expect(blocks).toContain(join(home, ".cache"));
  expect(blocks).not.toContain(home);
  // With the parent present only the store is blocked, and macOS is unchanged.
  mkdirSync(join(home, ".cache"));
  expect(values(build(command, options), "--block")).toContain(join(home, ".cache/cline"));
  expect(values(build(command, options), "--block")).not.toContain(join(home, ".cache"));
  expect(values(build(command, options, "darwin"), "--block")).toEqual([...options.blockPaths!]);
});

test("the topmost missing folder is never the root, and an existing path stays", () => {
  expect(linuxBlockPath("/codemux-missing/a/b")).toBe("/codemux-missing");
  expect(linuxBlockPath(home)).toBe(home);
  expect(linuxBlockPath(join(home, "a"))).toBe(join(home, "a"));
});

const realScode = process.platform === "linux" && Bun.which("bwrap") !== null ? Bun.which("scode") : null;
const usable = realScode !== null &&
  Bun.spawnSync(["bwrap", "--ro-bind", "/", "/", "--unshare-user", "/bin/true"]).exitCode === 0 &&
  Bun.spawnSync([realScode, "--help"]).stdout.toString().includes("--allow-ro");

function run(command: string[], options: SandboxOptions = {}) {
  const argv = build(command, options);
  const child = Bun.spawnSync([realScode!, ...argv.slice(1)], { env: { HOME: home, PATH: process.env.PATH ?? "" } });
  return { code: child.exitCode, out: child.stdout.toString(), err: child.stderr.toString() };
}

test.skipIf(!usable)("bubblewrap starts a harness installed outside HOME and hides its neighbors", () => {
  const program = install(join(root, "opt"));
  for (const command of [[program], ["/usr/bin/env", `HOME=${work}`, program]]) {
    expect(run(command)).toMatchObject({ code: 0, out: "from the platform package\n" });
  }
});

test.skipIf(!usable)("bubblewrap keeps a child from creating a store whose parent is missing", () => {
  const options: SandboxOptions = {};
  mkdirSync(join(root, "caller"));
  applyHarnessHomeSandboxBlocks(options, join(root, "caller"), harnessHomeBlockedPaths({ HOME: home }, home, work));
  const result = run(["/bin/sh", "-c", `mkdir -p ${home}/.cache/cline ${home}/.config/goose; echo x > ${home}/.cache/cline/f; echo x > ${home}/.config/goose/f; echo ran`], options);
  expect(result).toMatchObject({ code: 0, out: "ran\n" });
  expect(existsSync(join(home, ".cache/cline"))).toBe(false);
  expect(existsSync(join(home, ".config/goose"))).toBe(false);
});
