// Cline 3.0.77 reads its prompt from stdin only when fstat(0) is a FIFO or
// a regular file. Bun gives a child a socket for a piped stdin, so every
// headless Cline run executed codemux's blank placeholder argument and
// exited 1 with "prompt cannot be empty" (live gate 2026-12-25). These
// tests pin the file carrier (src/process-stdin-file.ts): the prompt rides
// a regular file that has no name by the time the child runs, never argv,
// on the direct and the sandboxed path, with --result-json, a provider
// override and a hermetic run, and for a protocol sink (the experiment
// run). A 3.0.74-style cline, which reads any stdin, keeps working.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { closeSync, fstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClineAdapter } from "../src/adapters/cline.js";
import { BaseAdapter } from "../src/adapters/base.js";
import { openUnnamedInputFile, withSpawnStdin } from "../src/process-stdin-file.js";
import { runCapturedCommand, type StdoutSink } from "../src/process-runner.js";
import { createFakeBinaryEnv, runCli } from "./helpers/cli.js";
import { registerNoLeakedSignals } from "./helpers/signal-listeners.js";

registerNoLeakedSignals();

const PROVIDER = {
  CODEMUX_CLINE_PROVIDER_BASE_URL: "https://gateway.example/v1",
  CODEMUX_CLINE_PROVIDER_API_KEY: "fixture-key",
  CODEMUX_CLINE_PROVIDER_MODEL: "fixture-model",
};
const PROMPT = "say-ok-7731";
/** The shell form of Cline 3.0.77's rule: stdin is a FIFO or a regular file. */
const STDIN_IS_FILE_OR_FIFO = "[ -p /dev/stdin ] || [ -f /dev/stdin ]";
// A scode that execs what it wraps.
const SCODE = 'while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\n[ "$#" -gt 0 ] || exit 99\nshift\nexec "$@"';

let root: string;
beforeAll(() => { root = mkdtempSync(join(tmpdir(), "codemux-cline-stdin-")); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A fake cline. `3.0.77` applies the fstat rule before it reads stdin;
 * `3.0.74` reads any stdin. Both run the argv placeholder plus what they
 * read, and refuse a blank prompt with Cline's own message. */
function fakeCline(version: "3.0.74" | "3.0.77", argvFile: string): string {
  return [
    `if [ "$1" = "--version" ]; then printf '${version}\\n'; exit 0; fi`,
    `printf '%s\\n' "$*" > ${JSON.stringify(argvFile)}`,
    'prompt=""',
    version === "3.0.77" ? `if ${STDIN_IS_FILE_OR_FIFO}; then prompt=$(cat); fi` : "prompt=$(cat)",
    'for argument in "$@"; do last="$argument"; done',
    `if [ -z "$(printf '%s' "$last$prompt" | tr -d ' \\n')" ]; then`,
    `  printf '{"type":"error","message":"prompt cannot be empty"}\\n' >&2`,
    "  exit 1",
    "fi",
    'case "$prompt" in *hang*) exec sleep 600;; esac',
    `printf '{"type":"run_start","sessionId":"stdin"}\\n'`,
    `printf '{"type":"run_result","finishReason":"completed","text":"got:%s"}\\n' "$prompt"`,
  ].join("\n");
}

async function run(version: "3.0.74" | "3.0.77", args: readonly string[], env: Record<string, string> = {}, prompt = PROMPT) {
  const dir = mkdtempSync(join(root, "run-"));
  const argvFile = join(dir, "argv");
  const temp = join(dir, "tmp");
  const cwd = join(dir, "work");
  mkdirSync(temp);
  mkdirSync(cwd);
  const fake = createFakeBinaryEnv({ cline: fakeCline(version, argvFile), scode: SCODE });
  try {
    const result = await runCli(["run", "-a", "cline", "--cwd", cwd, ...args, "-p", prompt], { ...fake.env, ...env, TMPDIR: temp });
    return {
      ...result,
      argv: readFileSync(argvFile, "utf8"),
      // Nothing of the carrier stays behind in codemux's temporary directory.
      leftovers: readdirSync(temp).filter((name) => name.startsWith("codemux-stdin-")),
    };
  } finally { fake.cleanup(); }
}

describe("the unnamed input file", () => {
  test("is a regular file with the input and no name left on disk", () => {
    const parent = mkdtempSync(join(root, "unit-"));
    const descriptor = openUnnamedInputFile("line one\nline two é\n", parent);
    try {
      const stat = fstatSync(descriptor);
      expect(stat.isFile()).toBe(true);
      expect(stat.nlink).toBe(0);
      expect(stat.mode & 0o777).toBe(0o600);
      expect(readFileSync(descriptor, "utf8")).toBe("line one\nline two é\n");
      expect(readdirSync(parent)).toEqual([]);
    } finally { closeSync(descriptor); }
  });

  test("only a file-carrier request with input opens a file; the others keep the pipe rules", () => {
    const seen = (options: Parameters<typeof withSpawnStdin>[0]) => withSpawnStdin(options, (stdin) => stdin);
    expect(seen({})).toBe("ignore");
    expect(seen({ stdinInput: "x" })).toBe("pipe");
    expect(seen({ stdinFile: true })).toBe("ignore");
    expect(seen({ stdinFile: true, stdoutSink: { start: () => {} } })).toBe("pipe");
    expect(typeof seen({ stdinFile: true, stdinInput: "x" })).toBe("number");
    expect(() => seen({ stdinFile: true, stdinInput: "x", stdinRepeats: true })).toThrow("cannot ride the file carrier");
    expect(() => seen({ stdinFile: true, stdinInput: "x", stdoutSink: { start: () => {} } })).toThrow("needs the protocol sink's check");
  });

  test("a protocol sink that withholds the input ends the launch before a file or a child exists", () => {
    let spawned = false;
    expect(() => withSpawnStdin({ stdinFile: true, stdinInput: "x", stdoutSink: {
      start: () => {}, beforeFileInput: () => { throw new Error("relay failed"); } } }, () => { spawned = true; })).toThrow("relay failed");
    expect(spawned).toBe(false);
  });

  test("the descriptor is closed when the spawn returns and when it throws", () => {
    let held = -1;
    withSpawnStdin({ stdinFile: true, stdinInput: "x" }, (stdin) => { held = stdin as number; });
    expect(() => fstatSync(held)).toThrow();
    expect(() => withSpawnStdin({ stdinFile: true, stdinInput: "x" }, (stdin) => {
      held = stdin as number;
      throw new Error("spawn refused");
    })).toThrow("spawn refused");
    expect(() => fstatSync(held)).toThrow();
  });
});

describe("the runner's file carrier", () => {
  const CHILD = `if ${STDIN_IS_FILE_OR_FIFO}; then printf 'file:'; else printf 'other:'; fi; cat`;

  test("the child's stdin is a regular file that holds the input", async () => {
    const result = await runCapturedCommand(["/bin/sh", "-c", CHILD], {
      cwd: root, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 60_000, stdinInput: "the prompt\n", stdinFile: true,
    });
    expect(result).toEqual({ stdout: "file:the prompt\n", stderr: "", exitCode: 0, success: true });
  });

  test("a protocol sink whose write is the same input is served by the file", async () => {
    // The Cline experiment run's shape: start() writes the prompt and ends.
    let pushed = "";
    const calls: string[] = [];
    const sink: StdoutSink = {
      beforeFileInput: () => { calls.push("check"); },
      start: (write, end) => { calls.push("start"); write("the prompt\n"); end(); },
      push: (chunk) => { pushed += chunk; },
      finish: () => pushed,
      keptBytes: () => pushed.length,
    };
    const result = await runCapturedCommand(["/bin/sh", "-c", CHILD], {
      cwd: root, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 60_000, stdinInput: "the prompt\n", stdinFile: true,
      stdoutSink: sink,
    });
    expect(calls).toEqual(["check", "start"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe("file:the prompt\n");
  });

  test("only Cline asks for the file carrier", () => {
    const request = { agent: "cline" as const, prompt: PROMPT };
    expect(new ClineAdapter({}).stdinFromFile(request)).toBe(true);
    expect(new ClineAdapter({}).getStdinInput(request)).toBe(PROMPT);
    expect(BaseAdapter.prototype.stdinFromFile.call(null, request)).toBe(false);
  });
});

describe("codemux run -a cline delivers the prompt to a 3.0.77-style cline", () => {
  test.each([
    ["direct", ["--no-sandbox", "--auto", "high"], {}],
    ["sandboxed", ["--sandbox", "--auto", "read-only"], {}],
    ["--result-json", ["--no-sandbox", "--auto", "high", "--result-json"], {}],
    ["sandboxed --result-json", ["--sandbox", "--auto", "read-only", "--result-json"], {}],
    ["provider override", ["--no-sandbox", "--auto", "high"], PROVIDER],
    ["hermetic with a provider override", ["--sandbox", "--auto", "read-only", "--hermetic"], PROVIDER],
  ] as [string, string[], Record<string, string>][])("%s", async (_name, args, env) => {
    const result = await run("3.0.77", args, env);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("prompt cannot be empty");
    if (args.includes("--result-json")) expect(JSON.stringify(JSON.parse(result.stdout))).toContain(`got:${PROMPT}`);
    else expect(result.stdout.trimEnd()).toBe(`got:${PROMPT}`);
    // The prompt never rides argv; the blank placeholder still does.
    expect(result.argv).not.toContain(PROMPT);
    expect(result.argv).toContain("--json");
    expect(result.leftovers).toEqual([]);
  }, 120_000);

  test("a 3.0.74-style cline, which reads any stdin, still gets the prompt", async () => {
    for (const args of [["--no-sandbox", "--auto", "high"], ["--sandbox", "--auto", "read-only"]]) {
      const result = await run("3.0.74", args);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout.trimEnd()).toBe(`got:${PROMPT}`);
      expect(result.argv).not.toContain(PROMPT);
    }
  }, 120_000);

  test("a run that times out leaves no prompt file behind", async () => {
    const result = await run("3.0.77", ["--no-sandbox", "--auto", "high", "--timeout", "3"], {}, "hang-7731");
    expect(result.exitCode).toBe(124);
    expect(result.stderr).toContain("timed out");
    expect(result.leftovers).toEqual([]);
  }, 120_000);
});
