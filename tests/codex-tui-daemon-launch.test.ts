import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createFakeBinaryEnv, runCli } from "./helpers/cli.js";

// The real launch sites of the Codex TUI (src/tui-command.ts): the
// unsandboxed interactive spawn, the sandboxed scode spawn, and the
// --print-sandbox preview. `check --tui` launches `codemux tui`, so it
// takes the same path. Each one reads the installed version from the
// harness gate and passes `--no-daemon` only where Codex has the flag
// (0.156.0 and later, src/codex-tui-daemon.ts). The Codex and scode
// replacements record their arguments and start nothing.
mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/codex-tui-daemon-launch-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** The Codex arguments of a recorded or printed command: what follows the
 * codex executable. In an scode argv the wrapped command starts after the
 * first `--`; scode's own options before it also name paths. */
function codexArgs(argv: string[], wrapped: boolean): string[] {
  const command = wrapped ? argv.slice(argv.indexOf("--") + 1) : argv;
  if (wrapped) expect(argv, argv.join(" ")).toContain("--");
  const at = command.findIndex((arg) => arg === "codex" || arg.endsWith("/codex"));
  expect(at, argv.join(" ")).toBeGreaterThanOrEqual(0);
  // The remaining arguments are Codex's own, so the model flag proves the slice is the TUI command.
  expect(command.slice(at + 1), argv.join(" ")).toContain("gpt-5.1");
  return command.slice(at + 1);
}

const cases: Array<{ version: string; flag: boolean }> = [
  { version: "0.155.0", flag: false },
  { version: "0.156.0", flag: true },
  { version: "0.172.0", flag: true },
];

for (const { version, flag } of cases) {
  test(`codex ${version}: every TUI launch ${flag ? "carries" : "omits"} --no-daemon`, async () => {
    const home = join(root, version), cwd = join(home, "project"), temp = join(home, "tmp");
    mkdirSync(join(cwd, ".git"), { recursive: true });
    mkdirSync(temp);
    const codexArgv = join(home, "codex-argv"), scodeArgv = join(home, "scode-argv");
    const fake = createFakeBinaryEnv({
      codex: `if [ "$1" = "--version" ]; then echo 'codex-cli ${version}'; exit 0; fi\n` +
        `printf '%s\\n' codex "$@" > ${quote(codexArgv)}\nexit 0`,
      scode: 'if [ "$1" = "--help" ]; then echo --keep-env; exit 0; fi\n' +
        `printf '%s\\n' "$@" > ${quote(scodeArgv)}\nexit 91`,
    });
    const env = { ...fake.env, HOME: home, TMPDIR: temp, TMP: temp, TEMP: temp,
      XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"),
      XDG_STATE_HOME: join(home, ".local/state"), XDG_CACHE_HOME: join(home, ".cache"),
      CODEMUX_CALL_LOG: join(home, "calls.jsonl"), BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" };
    const expectArgs = (args: string[], where: string): void => {
      if (flag) expect(args[0], where).toBe("--no-daemon");
      expect(args.filter((arg) => arg === "--no-daemon"), where).toHaveLength(flag ? 1 : 0);
    };
    try {
      // Unsandboxed: codemux starts Codex itself.
      const direct = await runCli(["tui", "-a", "codex", "-m", "gpt-5.1", "--no-sandbox", "--auto", "high", "--no-quota-gate", "--cwd", cwd], env);
      expect(direct.exitCode, direct.stderr).toBe(0);
      expectArgs(codexArgs(readFileSync(codexArgv, "utf8").trimEnd().split("\n"), false), "unsandboxed");
      rmSync(codexArgv);

      // Sandboxed preview and sandboxed launch: the same Codex arguments.
      const sandboxed = ["tui", "-a", "codex", "-m", "gpt-5.1", "--sandbox", "--sandbox-scrub-env", "--no-quota-gate", "--cwd", cwd];
      const preview = await runCli([...sandboxed, "--print-sandbox"], env);
      expect(preview.exitCode, preview.stderr).toBe(0);
      expect(existsSync(scodeArgv)).toBe(false);
      const previewArgs = codexArgs(preview.stdout.trimEnd().split("\n"), true);
      expectArgs(previewArgs, "preview");
      const real = await runCli(sandboxed, env);
      expect(existsSync(scodeArgv), real.stderr + real.stdout).toBe(true);
      const realArgs = codexArgs(readFileSync(scodeArgv, "utf8").trimEnd().split("\n"), true);
      expectArgs(realArgs, "sandboxed");
      expect(previewArgs).toEqual(realArgs);
      // Codex ran only through the unsandboxed launch above.
      expect(existsSync(codexArgv)).toBe(false);
    } finally { fake.cleanup(); }
  }, 30_000);
}
