import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunFakeBinaryEnv as createFakeBinaryEnv, runCli } from "./helpers/cli.js";

// End-to-end `-f -`: the prompt arrives on codemux's stdin, never in argv,
// with the same emptiness and bound rules as a prompt file.

const claudeVersionPreamble =
  'if [ "$1" = --version ]; then printf "2.1.280\\n"; exit 0; fi\n';

describe("CLI - stdin prompt", () => {
  test("a piped prompt reaches the harness's stdin", async () => {
    // The fake claude echoes its stdin, which is where the prompt rides.
    const fake = createFakeBinaryEnv({
      claude: `${claudeVersionPreamble}cat | '${process.execPath}' -e 'console.log(JSON.stringify({type:"result", subtype:"success", result:await Bun.stdin.text()}))'`,
    });
    try {
      const { stdout, exitCode } = await runCli(
        ["run", "-a", "claude", "--no-sandbox", "--auto", "high", "-f", "-"],
        fake.env,
        { stdin: "hello from stdin" }
      );
      expect(exitCode).toBe(0);
      expect(stdout).toBe("hello from stdin\n");
    } finally {
      fake.cleanup();
    }
  });

  test("empty stdin is refused", async () => {
    const fake = createFakeBinaryEnv({ claude: "exit 0" });
    try {
      const { stderr, exitCode } = await runCli(
        ["run", "-a", "claude", "--no-sandbox", "--auto", "high", "-f", "-"],
        fake.env,
        { stdin: "" }
      );
      expect(exitCode).toBe(64);
      expect(stderr).toContain("-f - read an empty prompt from stdin");
    } finally {
      fake.cleanup();
    }
  });

  test("malformed UTF-8 on stdin is refused, not silently replaced", async () => {
    // A prompt file rejects invalid UTF-8 with a fatal decoder; -f - used
    // to decode leniently, so the same bytes became replacement characters
    // and the two "equivalent" paths submitted different prompt text.
    const fake = createFakeBinaryEnv({ claude: "exit 0" });
    try {
      const { stderr, exitCode } = await runCli(
        ["run", "-a", "claude", "--no-sandbox", "--auto", "high", "-f", "-"],
        fake.env,
        // "a", a lone continuation byte, "b": invalid UTF-8.
        { stdin: new Uint8Array([0x61, 0xff, 0x62]) }
      );
      expect(exitCode).toBe(64);
      expect(stderr).toContain("-f - prompt must contain valid UTF-8");
    } finally {
      fake.cleanup();
    }
  });

  test("whitespace-only stdin is refused too", async () => {
    const fake = createFakeBinaryEnv({ claude: "exit 0" });
    try {
      const { stderr, exitCode } = await runCli(
        ["run", "-a", "claude", "--no-sandbox", "--auto", "high", "-f", "-"],
        fake.env,
        { stdin: "  \n\t\n" }
      );
      expect(exitCode).toBe(64);
      expect(stderr).toContain("empty prompt from stdin");
    } finally {
      fake.cleanup();
    }
  });

  test("-p and -f - stay mutually exclusive", async () => {
    const fake = createFakeBinaryEnv({ claude: "exit 0" });
    try {
      const { stderr, exitCode } = await runCli(
        ["run", "-a", "claude", "--no-sandbox", "--auto", "high", "-p", "x", "-f", "-"],
        fake.env,
        { stdin: "from stdin" }
      );
      expect(exitCode).toBe(64);
      expect(stderr).toContain("--prompt and --file cannot be used together");
    } finally {
      fake.cleanup();
    }
  });

  // `script` gives the child a pty, so stdin is a TTY; codemux must refuse
  // instead of blocking until the run's timeout. Skipped where no script
  // binary exists (macOS ships it at /usr/bin/script).
  test.skipIf(!existsSync("/usr/bin/script"))("a terminal stdin is refused rather than read", async () => {
    const fake = createFakeBinaryEnv({ claude: "exit 0" });
    const home = mkdtempSync(join(tmpdir(), "codemux-tty-home-"));
    try {
      const repoRoot = join(import.meta.dir, "..");
      const codemuxCommand = [
        join(repoRoot, "bin", "codemux"),
        "run", "-a", "claude", "--no-sandbox", "--auto", "high", "-f", "-",
      ];
      // `script` gives the child a pty. BSD script (macOS) takes the command
      // after the typescript file and exits with its status; util-linux
      // script (Linux) takes it as one -c shell string and, with -e, exits
      // with the command's status too. Each part is single-quoted for the
      // shell, with embedded quotes escaped, so a checkout path with a
      // quote or spaces still parses.
      const shellQuote = (part: string): string => `'${part.replaceAll("'", `'\\''`)}'`;
      const command = process.platform === "linux"
        ? ["/usr/bin/script", "-q", "-e", "-c", codemuxCommand.map(shellQuote).join(" "), "/dev/null"]
        : ["/usr/bin/script", "-q", "/dev/null", ...codemuxCommand];
      const proc = Bun.spawn(
        command,
        {
          cwd: repoRoot,
          stdout: "pipe",
          stderr: "pipe",
          env: {
            ...process.env,
            HOME: home,
            ...fake.env,
          } as Record<string, string>,
        }
      );
      const [output, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        proc.exited,
      ]);
      expect(exitCode).toBe(64);
      expect(output).toContain("stdin is a terminal");
    } finally {
      rmSync(home, { recursive: true, force: true });
      fake.cleanup();
    }
  });

  test("stdin above the prompt-file bound is refused", async () => {
    const fake = createFakeBinaryEnv({ claude: "exit 0" });
    try {
      const { stderr, exitCode } = await runCli(
        ["run", "-a", "claude", "--no-sandbox", "--auto", "high", "-f", "-"],
        fake.env,
        { stdin: "a".repeat(16 * 1024 * 1024 + 1) }
      );
      expect(exitCode).toBe(64);
      expect(stderr).toContain("exceeds the 16777216-byte limit");
    } finally {
      fake.cleanup();
    }
  });

  test("a kimi stdin prompt past the argv bound starts kimi acp and stays out of argv", async () => {
    // Kimi's print mode takes the prompt only in argv, so a prompt past
    // the 32 KiB bound rides `kimi acp` on stdin (src/kimi-acp-run.ts).
    // This fake speaks no ACP and exits at once. Its comment keeps the
    // helper from adding a stdin drain, which would wait for the carrier.
    const home = mkdtempSync(join(tmpdir(), "codemux-kimi-stdin-"));
    const fake = createFakeBinaryEnv({ kimi: '# does not read stdin\nprintf "%s\\n" "$@" > "$HOME/argv"; exit 0' });
    try {
      const { stderr, exitCode } = await runCli(
        ["run", "-a", "kimi", "--no-sandbox", "--auto", "high", "-f", "-"],
        { ...fake.env, HOME: home },
        { stdin: `/a ${"a".repeat(33 * 1024)}` }
      );
      expect(stderr).not.toContain("passes prompts in argv");
      expect(readFileSync(join(home, "argv"), "utf8")).toBe("acp\n");
      // The run fails as a run, not as a usage refusal: the fake never answered.
      expect(exitCode).toBe(1);
      expect(stderr).toContain("kimi acp ended during initialize before the turn completed");
    } finally {
      fake.cleanup();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("an aider prompt that would run a slash command is refused as usage, before the harness runs (review D10, security)", async () => {
    // Aider dispatches a message whose first non-whitespace character is
    // `/` or `!` as its own command BEFORE any model turn — the `!` alias
    // of /run executes the shell immediately, ungated by --dry-run — so
    // even a read-only run would execute the line. The refusal is usage
    // (exit 64, the UsageRefusalError class), not a run failure (exit 1):
    // a request only the caller can fix.
    const markerDir = mkdtempSync(join(tmpdir(), "codemux-d10-aider-"));
    const marker = join(markerDir, "ran");
    const fake = createFakeBinaryEnv({
      aider: `: > ${marker}\nexit 0`,
    });
    try {
      const { stderr, exitCode } = await runCli(
        ["run", "-a", "aider", "--no-sandbox", "--auto", "high", "-p", "!touch /tmp/codemux-d10-pwned"],
        fake.env
      );
      expect(exitCode).toBe(64);
      expect(stderr).toContain("aider prompts must not start with '/' or '!'");
      expect(stderr).toContain("ungated by --dry-run");
      // The harness never ran: preflight validation precedes even the
      // version probe, so the marker a successful spawn would leave is
      // absent.
      expect(existsSync(marker)).toBe(false);
    } finally {
      fake.cleanup();
      rmSync(markerDir, { recursive: true, force: true });
    }
  });

  // The finding's reproduction: readSync blocked forever on a pipe that
  // stayed open, so `--timeout 1` never fired and the process needed
  // SIGTERM. The read is bounded by the same timeout the run honors, so a
  // stalled producer fails the run instead of hanging the caller. The
  // explicit timeout keeps a regression (a true hang) failing this test at
  // 10s rather than tripping bun's default 5s on a merely slow machine.
  test("a stdin producer that never closes fails at the run timeout", async () => {
    const fake = createFakeBinaryEnv({ claude: "exit 0" });
    const home = mkdtempSync(join(tmpdir(), "codemux-stall-home-"));
    const repoRoot = join(import.meta.dir, "..");
    let proc: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const startedAt = Date.now();
      proc = Bun.spawn(
        [
          join(repoRoot, "bin", "codemux"),
          "run", "-a", "claude", "--no-sandbox", "--auto", "high",
          "-f", "-", "--timeout", "1",
        ],
        {
          cwd: repoRoot,
          stdout: "pipe",
          stderr: "pipe",
          // stdin stays a pipe and is never written to nor closed: the
          // producer stalls with the pipe open.
          stdin: "pipe",
          env: {
            ...process.env,
            HOME: home,
            ...fake.env,
          } as Record<string, string>,
        }
      );
      const [stderr, exitCode] = await Promise.all([
        new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
        proc.exited,
      ]);
      const elapsed = Date.now() - startedAt;
      expect(exitCode).toBe(1);
      expect(stderr).toContain("before --timeout elapsed");
      // It failed at the timeout, not after it: well short of the budget
      // the pre-fix process exceeded (it hung past SIGTERM).
      expect(elapsed).toBeLessThan(8_000);
    } finally {
      // Release the held-open pipe so the test file does not leak it.
      const stdinSink = proc?.stdin;
      if (stdinSink !== undefined && typeof stdinSink !== "number") {
        await stdinSink.end();
      }
      rmSync(home, { recursive: true, force: true });
      fake.cleanup();
    }
  }, 10_000);

  // Round10: `-f -` consumed stdin before adapter validation, so an
  // unsupported combination (-a cline --hermetic -f -) waited on the
  // read -- up to the full timeout for a producer that never closes the
  // pipe -- instead of rejecting the flags at once. Validation now runs
  // before anything consumes stdin. cline is the harness with no
  // verified hermetic mode (droid gained one in the 2.0.0 parity pass).
  test("an unsupported flag combination is rejected before stdin is consumed", async () => {
    const fake = createFakeBinaryEnv({ cline: "exit 0" });
    const home = mkdtempSync(join(tmpdir(), "codemux-order-home-"));
    const repoRoot = join(import.meta.dir, "..");
    let proc: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const startedAt = Date.now();
      proc = Bun.spawn(
        [
          join(repoRoot, "bin", "codemux"),
          "run", "-a", "cline", "--no-sandbox", "--auto", "high",
          "--hermetic", "-f", "-", "--timeout", "30",
        ],
        {
          cwd: repoRoot,
          stdout: "pipe",
          stderr: "pipe",
          // stdin stays a pipe and is never written to nor closed: with
          // the bug, the process blocked on the read for the whole 30s.
          stdin: "pipe",
          env: {
            ...process.env,
            HOME: home,
            ...fake.env,
          } as Record<string, string>,
        }
      );
      const [stderr, exitCode] = await Promise.all([
        new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
        proc.exited,
      ]);
      const elapsed = Date.now() - startedAt;
      expect(exitCode).toBe(64);
      // Any pre-launch refusal shows the order; cline's hermetic run needs
      // an explicit --cwd it owns.
      expect(stderr).toContain("cline --hermetic requires an explicit --cwd owned by this run");
      // It never reached the stdin read, so no timeout fired.
      expect(stderr).not.toContain("before --timeout elapsed");
      expect(elapsed).toBeLessThan(8_000);
    } finally {
      // Release the held-open pipe so the test file does not leak it.
      const stdinSink = proc?.stdin;
      if (stdinSink !== undefined && typeof stdinSink !== "number") {
        await stdinSink.end();
      }
      rmSync(home, { recursive: true, force: true });
      fake.cleanup();
    }
  }, 10_000);
});
