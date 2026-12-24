import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createFakeBinaryEnv, runCli } from "./helpers/cli.js";
import { runSessionCommand } from "./helpers/session-command.js";

// Review of 2026-12-09: the documentation said a launch with a private home
// takes none of the operator's read-only paths, but only a launch whose
// HOME itself was private was covered. A hermetic Claude run keeps HOME,
// so it still received the hook directories, which may hold instruction
// files. Fixture binaries only: no harness and no model is started.
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/operator-isolated-")));
// The program directory sits outside the account home: a fixture HOME is a
// private home, and paths beneath the account home are withheld from it.
const tools = realpathSync(mkdtempSync(join(tmpdir(), "codemux-operator-tools-")));
afterAll(() => { rmSync(root, { recursive: true, force: true }); rmSync(tools, { recursive: true, force: true }); });
const home = join(root, "home"), cwd = join(root, "clean"), hooks = join(tools, "hooks");
for (const directory of [home, cwd, hooks, join(home, ".config/codemux")]) mkdirSync(directory, { recursive: true });
writeFileSync(join(home, ".config/codemux/config.yaml"), `sandboxAllowRo:\n  - ${hooks}\n`);
const claude = `case "$1" in --version) printf '%s\\n' '2.1.317'; exit 0;; esac\nexit 99`;
const binaries = { claude, scode: "exit 99" };
const env = { HOME: home, XDG_CONFIG_HOME: join(home, ".config") };
const flags = ["-a", "claude", "--sandbox", "--sandbox-strict", "--cwd", cwd, "--print-sandbox"];
const grants = (stdout: string) => {
  const argv = stdout.trimEnd().split("\n");
  return argv.slice(0, argv.indexOf("--")).filter((_, index) => argv[index - 1] === "--allow-ro");
};

test("a plain run takes the operator's read-only paths; a hermetic run takes none", async () => {
  const fake = createFakeBinaryEnv(binaries, "0.6.11");
  const plain = await runCli(["run", ...flags, "-p", "unused preview"], { ...fake.env, ...env });
  expect(plain.exitCode, plain.stderr).toBe(0);
  expect(grants(plain.stdout)).toContain(hooks);
  const hermetic = await runCli(["run", ...flags, "--hermetic", "-p", "unused preview"], { ...fake.env, ...env });
  expect(hermetic.exitCode, hermetic.stderr).toBe(0);
  expect(grants(hermetic.stdout)).not.toContain(hooks);
});

test("a plain session takes the operator's read-only paths; a hermetic session takes none", async () => {
  const plain = await runSessionCommand(flags, binaries, { env, scodeVersion: "0.6.11" });
  expect(plain.exitCode, plain.stderr).toBe(0);
  expect(grants(plain.stdout)).toContain(hooks);
  const hermetic = await runSessionCommand([...flags, "--hermetic"], binaries, { env, scodeVersion: "0.6.11" });
  expect(hermetic.exitCode, hermetic.stderr).toBe(0);
  expect(grants(hermetic.stdout)).not.toContain(hooks);
});
