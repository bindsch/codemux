import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import { resolveEffortForAdapter } from "../src/cli-runtime/options.js";
import { RUN_DECLARATIONS } from "../src/parity/declarations-run.js";
import { runCli } from "./helpers/cli.js";
import { createAnswerFakeBinaryEnv as createFakeBinaryEnv } from "./helpers/native-answer-cli.js";

// `--effort none` on claude, zai and gemini: the native thinking-off on a
// model where it is verified; on every other model the old behavior (no
// effort setting, the same exit code) plus one stderr line.
const WARNING = (agent: string, model: string) =>
  `Warning: ${agent} --effort none: thinking could not be turned off on model '${model}'`;
const TAIL = "; no effort setting was sent";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });

function scratch(): { home: string; argvFile: string; env: Record<string, string> } {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "codemux-none-native-")));
  const argvFile = join(home, "argv.txt");
  const fake = createFakeBinaryEnv({
    claude: `
if [ "$1" = "--version" ]; then printf '2.1.317\\n'; exit 0; fi
printf '%s\\n' "$@" > ${argvFile}
printf 'OK'
`,
  });
  cleanup.push(() => { fake.cleanup(); rmSync(home, { recursive: true, force: true }); });
  return { home, argvFile, env: { ...fake.env, HOME: home, ZAI_API_KEY: "synthetic-key" } };
}
const argvOf = (file: string) => readFileSync(file, "utf8").split("\n");
const count = (text: string, needle: string) => text.split(needle).length - 1;

describe("native --effort none with a fallback (claude, zai, gemini)", () => {
  test("the cells are supported and their notes state both halves", () => {
    for (const agent of ["claude", "zai", "gemini"] as const) {
      const cell = RUN_DECLARATIONS[agent]["run.effort.none-native"];
      expect(cell.state).toBe("supported");
      if (cell.state === "supported") {
        expect(cell.note).toContain("no effort setting");
        expect(cell.note).toContain("warning");
      }
      expect(getAdapter(agent, {}).capabilities().effortLevels).toContain("none");
    }
  });

  test.each([
    ["zai", ["-m", "glm-5.3"]],
    ["claude", ["-m", "claude-sonnet-5"]],
  ] as const)("%s run on a verified model sends --thinking disabled and no warning", async (agent, model) => {
    const { home, argvFile, env } = scratch();
    const result = await runCli(["run", "--no-sandbox", "--auto", "high", "-a", agent, "--cwd", home, ...model, "--effort", "none", "-p", "test"], env);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe("OK\n");
    const argv = argvOf(argvFile);
    expect(argv[argv.indexOf("--thinking") + 1]).toBe("disabled");
    expect(argv).not.toContain("--effort");
    expect(result.stderr).not.toContain("--effort none");
  });

  test.each([
    ["zai", [], "opus"],
    ["claude", [], "default"],
    ["claude", ["-m", "claude-opus-5-5"], "claude-opus-5-5"],
  ] as const)("%s run with %j sends no effort setting, exits as before, and warns once", async (agent, model, named) => {
    const { home, argvFile, env } = scratch();
    const result = await runCli(["run", "--no-sandbox", "--auto", "high", "-a", agent, "--cwd", home, ...model, "--effort", "none", "-p", "test"], env);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe("OK\n");
    const argv = argvOf(argvFile);
    expect(argv).not.toContain("--thinking");
    expect(argv).not.toContain("--effort");
    expect(count(result.stderr, WARNING(agent, named))).toBe(1);
    expect(result.stderr).toContain(TAIL);
  });

  test("a project modelOverrides file turns a verified model into the fallback, and the line names the file", async () => {
    const { home, argvFile, env } = scratch();
    mkdirSync(join(home, ".claude"));
    const file = join(home, ".claude", "settings.local.json");
    writeFileSync(file, JSON.stringify({ modelOverrides: { "claude-sonnet-5": "claude-opus-5-5" } }));
    const result = await runCli(["run", "--no-sandbox", "--auto", "high", "-a", "claude", "--cwd", home, "-m", "claude-sonnet-5", "--effort", "none", "-p", "test"], env);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(argvOf(argvFile)).not.toContain("--thinking");
    expect(result.stderr).toContain(`${WARNING("claude", "claude-sonnet-5")} (${file} sets modelOverrides)${TAIL}`);
  });

  test("tui follows the same rule", async () => {
    const { home, argvFile, env } = scratch();
    const base = ["tui", "--no-sandbox", "--auto", "high", "-a", "zai", "--cwd", home, "--effort", "none"];
    const fallback = await runCli(base, env);
    expect(fallback.exitCode, fallback.stderr).toBe(0);
    expect(argvOf(argvFile)).not.toContain("--thinking");
    expect(count(fallback.stderr, WARNING("zai", "opus"))).toBe(1);
    const native = await runCli([...base, "-m", "glm-5.3"], env);
    expect(native.exitCode, native.stderr).toBe(0);
    const argv = argvOf(argvFile);
    expect(argv[argv.indexOf("--thinking") + 1]).toBe("disabled");
    expect(native.stderr).not.toContain("--effort none");
  });

  test("the resolution: native where verified, undefined plus one line elsewhere, untouched without a scope", () => {
    const lines: string[] = [];
    const warn = (line: string) => { lines.push(line); };
    const home = realpathSync(mkdtempSync(join(tmpdir(), "codemux-none-resolve-")));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const gemini = getAdapter("gemini", { HOME: home });
    const caps = gemini.capabilities();
    expect(resolveEffortForAdapter("gemini", caps, "none", { adapter: gemini, model: "gemini-2.5-flash-lite", cwd: home, warn })).toBe("none");
    expect(lines).toEqual([]);
    expect(resolveEffortForAdapter("gemini", caps, "none", { adapter: gemini, model: "gemini-3-pro-preview", cwd: home, warn })).toBeUndefined();
    expect(resolveEffortForAdapter("gemini", caps, "none", { adapter: gemini, cwd: home, warn })).toBeUndefined();
    expect(lines).toEqual([`${WARNING("gemini", "gemini-3-pro-preview")}${TAIL}`, `${WARNING("gemini", "default")}${TAIL}`]);
    expect(resolveEffortForAdapter("gemini", caps, "low", { adapter: gemini, cwd: home, warn })).toBe("low");
    expect(resolveEffortForAdapter("gemini", caps, "none")).toBe("none");
    // An adapter whose none needs no verification never falls back.
    const codex = getAdapter("codex", { HOME: home });
    expect(codex.nativeNoneFallback()).toBeNull();
    const claude = getAdapter("claude", { HOME: home });
    expect(claude.nativeNoneFallback("claude-sonnet-5", undefined, home)).toBeNull();
    expect(claude.nativeNoneFallback("claude-sonnet-5", ["CLAUDE_CODE_EXTRA_BODY"], home))
      .toBe("thinking could not be turned off on model 'claude-sonnet-5' (--pass-env CLAUDE_CODE_EXTRA_BODY can change the request)");
    expect(claude.nativeNoneFallback("sonnet", undefined, home)).toBe("thinking could not be turned off on model 'sonnet'");
  });
});
