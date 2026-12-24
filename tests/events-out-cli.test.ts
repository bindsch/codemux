/** `codemux run --events-out` through the command line, with fake
 * binaries: the whole launch of the claude, codex and droid adapters (their own
 * stdout sinks included), the refusals, and the harnesses with no live
 * proof (src/unproven-carriers.ts). */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NATIVE_SUFFIX } from "../src/events-out.js";
import { TRY_UNPROVEN_ENV, UNPROVEN_CARRIERS } from "../src/unproven-carriers.js";
import { createRunFakeBinaryEnv, runCli } from "./helpers/cli.js";

const scratch = join(import.meta.dir, "../scratch/fix");
const CLAUDE_FIXTURE = join(import.meta.dir, "fixtures/claude-2.1.337-held-results.ndjson");
const DROID_FIXTURE = join(import.meta.dir, "fixtures/events-out/droid.native");
const CODEX_FIXTURE = join(import.meta.dir, "fixtures/events-out/codex.native");
const version = (text: string) => `if [ "$1" = --version ]; then printf "${text}\\n"; exit 0; fi\n`;
const types = (path: string): string[] =>
  readFileSync(path, "utf8").split("\n").filter((line) => line !== "").map((line) => (JSON.parse(line) as { type: string }).type);

let dir: string;
let cwd: string;
let fake: ReturnType<typeof createRunFakeBinaryEnv>;
beforeEach(() => {
  mkdirSync(scratch, { recursive: true });
  dir = mkdtempSync(join(scratch, "events-out-cli-"));
  cwd = join(dir, "work");
  mkdirSync(cwd);
  fake = createRunFakeBinaryEnv({
    claude: `${version("2.1.337")}cat >/dev/null; cat '${CLAUDE_FIXTURE}'`,
    codex: `${version("codex-cli 0.166.0")}cat >/dev/null; cat '${CODEX_FIXTURE}'`,
    droid: `${version("0.186.0")}cat >/dev/null; cat '${DROID_FIXTURE}'`,
    scode: 'echo "the fake scode must not launch" >&2; exit 97',
  });
});
afterEach(() => { fake.cleanup(); rmSync(dir, { recursive: true, force: true }); });

describe("a harness with no live proof", () => {
  test("the list names a proof command for each, and the command tries the carrier", () => {
    expect(Object.keys(UNPROVEN_CARRIERS["run.events-out"]).sort()).toEqual(["agy", "codex"]);
    for (const [agent, command] of Object.entries(UNPROVEN_CARRIERS["run.events-out"])) {
      expect(command).toStartWith(`${TRY_UNPROVEN_ENV}=1 codemux run -a ${agent} `);
      expect(command).toContain("--events-out ");
    }
  });

  test("codex: the option is refused, and no file is created", async () => {
    const path = join(dir, "refused.jsonl");
    const { stderr, exitCode } = await runCli(["run", "-a", "codex", "--no-sandbox", "--auto", "high", "--cwd", cwd, "--events-out", path, "-p", "hello"], fake.env);
    expect(exitCode).toBe(64);
    expect(stderr).toContain("--events-out is not supported for codex: the carrier is implemented and no live run has shown it; set CODEMUX_TRY_UNPROVEN=1 to try it");
    expect(existsSync(path) || existsSync(path + NATIVE_SUFFIX)).toBe(false);
  });

  test("codex: a tried launch writes both files, the envelope names them, and stderr says the carrier is unproven", async () => {
    const path = join(dir, "tried.jsonl");
    const { stdout, stderr, exitCode } = await runCli(
      ["run", "-a", "codex", "--no-sandbox", "--auto", "high", "--cwd", cwd, "--result-json", "--events-out", path, "-p", "hello"],
      { ...fake.env, [TRY_UNPROVEN_ENV]: "1" });
    expect(stderr).toContain("codemux: run.events-out on codex has no live proof yet");
    expect(exitCode).toBe(0);
    expect(readFileSync(path + NATIVE_SUFFIX).equals(readFileSync(CODEX_FIXTURE))).toBe(true);
    for (const type of ["message", "tool_call", "tool_result", "usage"]) expect(types(path)).toContain(type);
    const envelope = JSON.parse(stdout) as { codemux: { events: { path: string; native_path: string; contents: string; native_bytes: number } } };
    expect(envelope.codemux.events).toMatchObject({ path, native_path: path + NATIVE_SUFFIX, contents: "full", native_bytes: statSync(CODEX_FIXTURE).size });
  });
});

describe("a harness with a live proof", () => {
  test("claude: a run writes both files, the envelope names them, and stderr has no unproven notice", async () => {
    const path = join(dir, "claude.jsonl");
    const { stdout, stderr, exitCode } = await runCli(
      ["run", "-a", "claude", "--no-sandbox", "--auto", "high", "--cwd", cwd, "--result-json", "--events-out", path, "-p", "hello"], fake.env);
    expect(stderr).not.toContain("has no live proof yet");
    expect(exitCode).toBe(0);
    expect(readFileSync(path + NATIVE_SUFFIX).equals(readFileSync(CLAUDE_FIXTURE))).toBe(true);
    const written = types(path);
    for (const type of ["message", "tool_call", "tool_result", "usage"]) expect(written).toContain(type);
    const envelope = JSON.parse(stdout) as { codemux: { events: { path: string; native_path: string; contents: string; counts: Record<string, number>; native_bytes: number } } };
    expect(envelope.codemux.events).toMatchObject({ path, native_path: path + NATIVE_SUFFIX, contents: "full", native_bytes: statSync(CLAUDE_FIXTURE).size });
    expect(Object.values(envelope.codemux.events.counts).reduce((sum, count) => sum + count, 0)).toBe(written.length);
    expect(stderr).toContain(`codemux: events written to ${path} and ${path}${NATIVE_SUFFIX} (full)`);
    for (const file of [path, path + NATIVE_SUFFIX]) expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("droid: a plain run writes both files and prints the answer as before", async () => {
    const path = join(dir, "droid.jsonl");
    const args = ["run", "-a", "droid", "--no-sandbox", "--auto", "high", "--cwd", cwd, "-p", "hello"];
    const plain = await runCli(args, fake.env);
    const recorded = await runCli([...args, "--events-out", path], fake.env);
    expect(recorded.exitCode).toBe(plain.exitCode);
    expect(recorded.stdout).toBe(plain.stdout);
    expect(recorded.stderr).toContain(`codemux: events written to ${path} and ${path}${NATIVE_SUFFIX} (full)`);
    expect(readFileSync(path + NATIVE_SUFFIX).equals(readFileSync(DROID_FIXTURE))).toBe(true);
    expect(types(path).filter((type) => type !== "other")).toEqual(["tool_call", "tool_result", "message", "usage"]);
  });

  test("an existing file is refused before the harness starts, and is left as it was", async () => {
    const path = join(dir, "taken.jsonl");
    writeFileSync(path, "kept");
    const { stderr, exitCode } = await runCli(["run", "-a", "droid", "--no-sandbox", "--auto", "high", "--cwd", cwd, "--events-out", path, "-p", "hello"], fake.env);
    expect(exitCode).toBe(64);
    expect(stderr).toContain(`--events-out: ${path} exists already; name a new file`);
    expect(readFileSync(path, "utf8")).toBe("kept");
    expect(existsSync(path + NATIVE_SUFFIX)).toBe(false);
  });

  test("under the strict sandbox, a path inside the working directory is refused before anything starts", async () => {
    const path = join(cwd, "events.jsonl");
    const { stderr, exitCode } = await runCli(["run", "-a", "droid", "--auto", "medium", "--sandbox-strict", "--cwd", cwd, "--events-out", path, "-p", "hello"], fake.env);
    expect(exitCode).toBe(64);
    expect(stderr).toContain("is inside the working directory, which the sandboxed harness can write; name a path outside it");
    expect(stderr).not.toContain("the fake scode must not launch");
    expect(existsSync(path)).toBe(false);
  });

  test("a missing directory is refused", async () => {
    const { stderr, exitCode } = await runCli(["run", "-a", "droid", "--no-sandbox", "--auto", "high", "--cwd", cwd, "--events-out", join(dir, "missing", "a.jsonl"), "-p", "hello"], fake.env);
    expect(exitCode).toBe(64);
    expect(stderr).toContain("--events-out: the directory");
  });
});
