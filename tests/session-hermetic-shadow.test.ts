import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runSessionCommand } from "./helpers/session-command.js";

// Review of 2026-12-10: hermetic runs of some harnesses hide the project's
// instruction files through scode instead of refusing the directory, but
// only the run launcher applied the blocks. A hermetic session in a
// repository with such files was accepted and left them readable.
// Fixture binaries only: no harness and no model is started.
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/session-shadow-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const home = join(root, "home"), cwd = join(root, "project");
for (const directory of [home, join(cwd, ".git")]) mkdirSync(directory, { recursive: true });
// Codex loads project skills from here; its hermetic launch hides them.
const instructions = join(cwd, ".agents/skills");
mkdirSync(instructions, { recursive: true });
writeFileSync(join(instructions, "SKILL.md"), "planted\n");
const codex = `case "$1" in --version) printf '%s\\n' 'codex-cli 0.166.0'; exit 0;; esac\nexit 99`;
const blocks = (stdout: string) => {
  const argv = stdout.trimEnd().split("\n");
  return argv.slice(0, argv.indexOf("--")).filter((_, index) => argv[index - 1] === "--block");
};

test("a hermetic sandboxed session blocks the project instruction files; a plain session does not", async () => {
  const flags = ["-a", "codex", "--sandbox", "--cwd", cwd, "--print-sandbox"];
  const options = { env: { HOME: home }, scodeVersion: "0.6.11" };
  const hermetic = await runSessionCommand([...flags, "--hermetic"], { codex, scode: "exit 99" }, options);
  expect(hermetic.exitCode, hermetic.stderr).toBe(0);
  expect(blocks(hermetic.stdout)).toContain(instructions);
  const plain = await runSessionCommand(flags, { codex, scode: "exit 99" }, options);
  expect(plain.exitCode, plain.stderr).toBe(0);
  expect(blocks(plain.stdout)).not.toContain(instructions);
});
