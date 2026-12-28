// End to end: the model that reaches the harness's own command line from
// run, tui, check, and session, with a fake harness that records its argv.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeBinaryEnv, runCli } from "./helpers/cli.js";
import { seedClaudeRecord } from "./helpers/session-cli.js";

const ID = "11111111-2222-3333-4444-555555555555";
const DIRECT = ["--no-sandbox", "--auto", "high", "--no-quota-gate"];

let root: string;
let home: string;
let work: string;
let argvFile: string;
let fake: ReturnType<typeof createFakeBinaryEnv>;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-model-launch-")));
  [home, work, argvFile] = [join(root, "home"), join(root, "work"), join(root, "argv")];
  mkdirSync(join(home, ".config", "codemux"), { recursive: true });
  mkdirSync(join(work, ".git"), { recursive: true });
  const record = (version: string): string =>
    `if [ "$1" = "--version" ]; then printf '${version}\\n'; exit 0; fi\nprintf '%s\\n' "$@" > '${argvFile}'\nprintf 'OK\\n'`;
  fake = createFakeBinaryEnv({ claude: record("2.1.317 (Claude Code)"), gemini: record("0.60.0"), opencode: record("1.19.5") });
});
afterEach(() => {
  fake.cleanup();
  rmSync(root, { recursive: true, force: true });
});

async function launch(args: string[]) {
  const result = await runCli(args, { ...fake.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config") });
  const argv = existsSync(argvFile) ? readFileSync(argvFile, "utf8").split("\n") : [];
  const at = argv.findIndex((value) => value === "--model" || value === "-m");
  return { ...result, started: argv.length > 0, model: at === -1 ? null : argv[at + 1]! };
}
const run = (...args: string[]) => launch(["run", "-a", "claude", ...DIRECT, "--cwd", work, "-p", "x", ...args]);

describe("a launch without -m", () => {
  test.each([
    ["run", ["-p", "x"]],
    ["check", []],
    ["tui", []],
    ["session", ["--shutdown-grace", "2"]],
  ])("%s passes the shipped model and prints its source", async (command, extra) => {
    const result = await launch([command, "-a", "claude", ...DIRECT, "--cwd", work, ...extra]);
    expect(result.model).toBe("claude-opus-5-6");
    expect(result.stderr).toContain("claude (model: claude-opus-5-6, codemux default)...");
    expect(result.stdout).not.toContain("codemux default");
  });

  const FOLLOW = 'defaults:\n  claude: { follow: opus, skip: ["5.6"] }\n';
  const PROJECT = "defaults: { claude: claude-sonnet-5-5 }\n";
  test.each([
    ["the user's default applies", null, [], "claude-opus-5-5"],
    ["the project's default outranks the user's", PROJECT, [], "claude-sonnet-5-5"],
    ["-m outranks both", PROJECT, ["-m", "claude-typed"], "claude-typed"],
    ["-m harness-default passes no model", PROJECT, ["-m", "harness-default"], null],
  ] as const)("%s", async (_name, project, args, expected) => {
    writeFileSync(join(home, ".config/codemux/config.yaml"), FOLLOW);
    if (project !== null) writeFileSync(join(work, ".codemux.yaml"), project);
    expect(await run(...args)).toMatchObject({ started: true, model: expected });
  });

  test("--hermetic ignores the project's default", async () => {
    writeFileSync(join(work, ".codemux.yaml"), "defaults: { claude: claude-sonnet-5-5 }\n");
    expect((await run("--hermetic")).model).toBe("claude-opus-5-6");
  });

  test.each(["run", "session"])("a project file with another key refuses %s before the harness starts", async (command) => {
    writeFileSync(join(work, ".codemux.yaml"), "sandboxLoginStore: true\n");
    const result = await launch([command, "-a", "claude", ...DIRECT, "--cwd", work, ...(command === "run" ? ["-p", "x"] : [])]);
    expect(result).toMatchObject({ exitCode: 1, started: false });
    expect(result.stderr).toContain("a project file may set only 'defaults', not sandboxLoginStore");
  });

  test("a harness without a shipped default runs on its own and names the config key", async () => {
    const result = await launch(["run", "-a", "opencode", ...DIRECT, "--cwd", work, "-p", "x"]);
    expect(result).toMatchObject({ started: true, model: null });
    expect(result.stderr).toContain("Set defaults.opencode in the codemux config.yaml, or pass -m.");
  });
});

describe("a session resumed without -m", () => {
  const PASS = ["--pass-env", "FAKE_CWD,FAKE_STATE_DIR", "--resume", ID, "--shutdown-grace", "2"];
  const resume = (...args: string[]) => launch(["session", "-a", "claude", ...DIRECT, "--cwd", work, ...PASS, ...args]);

  test("runs on the recorded model, not on a default", async () => {
    const registry = seedClaudeRecord(home, work, ID, "high");
    writeFileSync(registry, readFileSync(registry, "utf8").replace('"model":null', '"model":"claude-recorded"'), { mode: 0o600 });
    writeFileSync(join(work, ".codemux.yaml"), "defaults: { claude: claude-sonnet-5-5 }\n");
    const result = await resume();
    expect(result.model).toBe("claude-recorded");
    expect(result.stderr).toContain("(model: claude-recorded, resumed session)");
  });

  test.each([
    ["gets no model when the record has none", [], null],
    ["runs on the typed model with -m", ["-m", "claude-typed"], "claude-typed"],
  ] as const)("%s", async (_name, args, expected) => {
    seedClaudeRecord(home, work, ID, "high");
    expect(await resume(...args)).toMatchObject({ started: true, model: expected });
  });
});

describe("the deprecated gemini harness", () => {
  const count = (text: string): number => text.split("gemini is deprecated").length - 1;

  test("still runs, with one warning on stderr and none on stdout", async () => {
    const result = await launch(["run", "-a", "gemini", ...DIRECT, "--cwd", work, "-p", "x"]);
    expect(result.started).toBe(true);
    expect(count(result.stderr)).toBe(1);
    expect(count(result.stdout)).toBe(0);
  });

  test.each([[["--version"]], [["--help"]], [["run", "-a", "gemini", "--help"]]])("%j prints no warning", async (args) => {
    const result = await launch(args);
    expect(count(result.stdout + result.stderr)).toBe(0);
  });

  test("list names the replacement", async () => {
    expect((await launch(["list"])).stdout).toMatch(/gemini \[.*\] \(deprecated: use agy\)/);
  });

  test("list --json carries the entry as data, with no warning", async () => {
    const listed = await launch(["list", "--json"]);
    expect(listed.stderr).not.toContain("deprecated");
    const { agents } = JSON.parse(listed.stdout) as { agents: { id: string; deprecation: { replacement: string } | null }[] };
    expect(agents.filter(({ deprecation }) => deprecation !== null).map(({ id, deprecation }) => [id, deprecation!.replacement]))
      .toEqual([["gemini", "agy"]]);
  });
});
