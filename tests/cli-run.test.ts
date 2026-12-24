import "./cli-run-provider-policy.js";
import "./cli-run-hermetic.js";
import "./cli-run-signals-effort.js";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  minimalPath,
  runCli,
} from "./helpers/cli.js";
import { createAnswerFakeBinaryEnv as createFakeBinaryEnv } from "./helpers/native-answer-cli.js";

describe("CLI - Run validation", () => {
  test("run without prompt shows error", async () => {
    const { stderr, exitCode } = await runCli(
      ["run"],
      { PATH: minimalPath() }
    );
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("No prompt provided");
  });

  test("run with unknown agent shows error", async () => {
    const { stderr, exitCode } = await runCli(["run", "-a", "unknown", "-p", "test"]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("Unknown agent");
  });

  test("run with unavailable agent shows error", async () => {
    const { stderr, exitCode } = await runCli(
      ["run", "--no-sandbox", "--auto", "high", "-a", "goose", "-p", "test"],
      { PATH: minimalPath() }
    );
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("not installed");
  });

  test("run -a shows valid agents in error", async () => {
    const { stderr } = await runCli(["run", "-a", "invalid", "-p", "test"]);
    expect(stderr).toContain("claude");
    expect(stderr).toContain("droid");
    expect(stderr).toContain("codex");
  });

  test("run with invalid autonomy level shows error", async () => {
    const { stderr, exitCode } = await runCli(["run", "--auto", "banana", "-p", "test"]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("Invalid value 'banana' for --auto");
    expect(stderr).toContain("read-only");
  });

  test("run with invalid effort level shows error", async () => {
    const { stderr, exitCode } = await runCli(["run", "--effort", "extreme", "-p", "test"]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("Invalid value 'extreme' for --effort");
    expect(stderr).toContain("none, minimal, low, medium, high, xhigh, max, ultra");
  });

  test("run with invalid sandbox trust level shows error", async () => {
    const { stderr, exitCode } = await runCli(["run", "--sandbox-trust", "danger", "-p", "test"]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("Invalid value 'danger' for --sandbox-trust");
    expect(stderr).toContain("trusted, standard, untrusted");
  });

  test("Gemini read-only mode requires a durable outer sandbox", async () => {
    // Opting out of the default boundary is what makes read-only unenforceable.
    const { stderr, exitCode } = await runCli(
      ["run", "-a", "gemini", "--no-sandbox", "--auto", "read-only", "-p", "test"],
      { PATH: minimalPath() }
    );
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain(
      "gemini cannot enforce 'read-only' autonomy without --sandbox"
    );
  });

  test("run forwards Goose model selection through its environment", async () => {
    const fake = createFakeBinaryEnv({
      goose: `printf '%s' "\${GOOSE_MODEL-unset}"`,
    });
    try {
      const { stdout, stderr, exitCode } = await runCli(
        ["run", "--no-sandbox", "--auto", "high", "-a", "goose", "-m", "provider/model", "-p", "test"],
        fake.env
      );
      expect(exitCode).toBe(0);
      expect(stdout).toBe("provider/model\n");
      expect(stderr).not.toContain("does not support model selection");
    } finally {
      fake.cleanup();
    }
  });

  test("passes only explicitly granted sensitive variables and blocks loaders", async () => {
    const fake = createFakeBinaryEnv({
      claude: `printf '%s|%s|%s' "\${INTERNAL_TOKEN-unset}" "\${BASH_ENV-unset}" "\${CODEMUX_PASSTHROUGH_ENV-unset}"`,
    });
    try {
      const result = await runCli(
        ["run", "--no-sandbox", "--auto", "high", "-a", "claude", "--pass-env", "INTERNAL_TOKEN", "-p", "test"],
        {
          ...fake.env,
          INTERNAL_TOKEN: "allowed",
          BASH_ENV: "/repo/owned.sh",
          CODEMUX_PASSTHROUGH_ENV: "BASH_ENV",
        }
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("allowed|unset|unset\n");
    } finally {
      fake.cleanup();
    }
  });

  test("legacy environment grants cannot authorize secret passthrough", async () => {
    const fake = createFakeBinaryEnv({
      claude: `printf '%s' "\${INTERNAL_TOKEN-unset}"`,
    });
    try {
      const result = await runCli(
        ["run", "-a", "claude", "--no-sandbox", "--auto", "high", "-p", "test"],
        {
        ...fake.env,
        INTERNAL_TOKEN: "must-not-pass",
        CODEMUX_PASSTHROUGH_ENV: "INTERNAL_TOKEN",
        }
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("unset\n");
    } finally {
      fake.cleanup();
    }
  });

  test("an unsandboxed run drops --sandbox-no-net after its warning instead of refusing at launch (round 341)", async () => {
    // The request build once claimed sandboxNoNet on an unsandboxed run:
    // the launcher's direct branch ignored it (a restricted-looking
    // request running unrestricted), and once it began refusing, the CLI
    // would have failed the run the warning had promised to ignore. The
    // claim now rides only a sandboxed run, so the run completes and the
    // warning stays truthful.
    const fake = createFakeBinaryEnv({
      claude: "printf 'ran\\n'",
    });
    try {
      const result = await runCli(
        ["run", "-a", "claude", "--no-sandbox", "--auto", "high", "--sandbox-no-net", "-p", "test"],
        fake.env
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("ran\n");
      expect(result.stderr).toContain("sandbox policy flags require --sandbox, ignoring");
      expect(result.stderr).not.toContain("cannot honor sandbox policy flags");
    } finally {
      fake.cleanup();
    }
  });

  test("Playwright MCP requires an explicit sandboxed CLI grant", async () => {
    const fake = createFakeBinaryEnv({
      claude: "exit 0",
      scode: "printf '%s\\n' \"$@\"",
      "playwright-mcp": "exit 0",
    });
    try {
      const result = await runCli([
        "run",
        "-a",
        "claude",
        "--sandbox",
        "--enable-playwright-mcp",
        "-p",
        "test",
      ], fake.env);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("--mcp-config");
      // The sandbox is on by default now, so the rejection has to be provoked
      // by opting out explicitly.
      const rejected = await runCli([
        "run",
        "-a",
        "claude",
        "--no-sandbox",
        "--auto",
        "high",
        "--enable-playwright-mcp",
        "-p",
        "test",
      ], fake.env);
      expect(rejected.exitCode).not.toBe(0);
      expect(rejected.stderr).toContain("requires --sandbox");
    } finally {
      fake.cleanup();
    }
  });

  test("run surfaces adapter errors without stack traces", async () => {
    const fake = createFakeBinaryEnv({
      claude: "exit 0",
    });
    const homeDir = mkdtempSync(join(tmpdir(), "codemux-zai-home-"));
    try {
      const { stderr, exitCode } = await runCli(
        ["run", "--no-sandbox", "--auto", "high", "-a", "zai", "-p", "test"],
        {
          ...fake.env,
          HOME: homeDir,
          ZAI_API_KEY: "",
        }
      );
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("Z.AI API key not found.");
      expect(stderr).not.toContain("at getZaiApiKey");
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
      fake.cleanup();
    }
  });

  test("run enforces its configured timeout", async () => {
    const fake = createFakeBinaryEnv({ claude: "sleep 2" });
    try {
      const { stderr, exitCode } = await runCli(
        ["run", "--no-sandbox", "--auto", "high", "-a", "claude", "-p", "test", "--timeout", "0.02"],
        fake.env
      );
      expect(exitCode).toBe(124);
      expect(stderr).toContain("timed out");
    } finally {
      fake.cleanup();
    }
  });

  test("sandbox resolves a relative cwd exactly once", async () => {
    const fake = createFakeBinaryEnv({
      claude: "exit 0",
      scode: "printf '%s\\n' \"$PWD\"; printf '%s\\n' \"$@\"",
    });
    try {
      const { stdout, exitCode } = await runCli(
        ["run", "-a", "claude", "-s", "--cwd", "tests", "-p", "test"],
        fake.env
      );
      const expected = join(import.meta.dir, "..", "tests");
      expect(exitCode).toBe(0);
      expect(stdout).toContain(expected);
      expect(stdout).not.toContain(join(expected, "tests"));
    } finally {
      fake.cleanup();
    }
  });
});

describe("CLI - Run warnings (no actual execution)", () => {
  test("an effort the agent cannot carry fails explicitly", async () => {
    // Cursor carries the effort in the model id (src/cursor-effort.ts):
    // a level outside its ids is refused by name, and a level without a
    // model family is refused because there is no id to carry it.
    const fake = createFakeBinaryEnv({ cursor: "exit 0" });
    try {
      const outside = await runCli(
        ["run", "--no-sandbox", "--auto", "high", "-a", "cursor", "--effort", "minimal", "-p", "test"],
        fake.env
      );
      expect(outside.exitCode).toBe(64);
      expect(outside.stderr).toContain("does not support reasoning effort 'minimal'");
      const noFamily = await runCli(
        ["run", "--no-sandbox", "--auto", "high", "-a", "cursor", "--effort", "high", "-p", "test"],
        fake.env
      );
      expect(noFamily.exitCode).toBe(64);
      expect(noFamily.stderr).toContain("cursor --effort needs --model with a model family");
    } finally {
      fake.cleanup();
    }
  });
});

describe("CLI - File input validation", () => {
  test("run with nonexistent file shows error", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "codemux-missing-file-"));
    try {
      const { stderr, exitCode } = await runCli([
        "run",
        "-f",
        join(tempDir, "missing.txt"),
      ], { PATH: minimalPath() });
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("Could not read file");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("run with file forwards file content as prompt", async () => {
    const fake = createFakeBinaryEnv({
      claude: "cat",
    });
    const tempDir = mkdtempSync(join(tmpdir(), "codemux-file-input-"));
    const promptFile = join(tempDir, "prompt.txt");
    writeFileSync(promptFile, "Prompt from file\n");

    try {
      const { stdout, exitCode } = await runCli(
        ["run", "--no-sandbox", "--auto", "high", "-a", "claude", "-f", promptFile],
        fake.env
      );
      expect(exitCode).toBe(0);
      expect(stdout).toBe("Prompt from file\n");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
      fake.cleanup();
    }
  });

  test("run rejects ambiguous prompt and file input", async () => {
    const fake = createFakeBinaryEnv({ claude: "exit 0" });
    const tempDir = mkdtempSync(join(tmpdir(), "codemux-prompt-conflict-"));
    const promptFile = join(tempDir, "prompt.txt");
    writeFileSync(promptFile, "file prompt");
    try {
      const { stderr, exitCode } = await runCli(
        ["run", "-a", "claude", "-p", "inline", "-f", promptFile],
        fake.env
      );
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("--prompt and --file cannot be used together");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
      fake.cleanup();
    }
  });
});



describe("CLI - Check probe", () => {
  test("accepts an exact OK response", async () => {
    const fake = createFakeBinaryEnv({ claude: "printf 'OK'" });
    try {
      const { stdout, exitCode } = await runCli(["check", "-a", "claude", "--no-sandbox", "--auto", "high"], fake.env);
      expect(exitCode).toBe(0);
      expect(stdout).toBe("OK\n");
    } finally {
      fake.cleanup();
    }
  });

  test("accepts an isolated OK line from verbose harness output", async () => {
    const fake = createFakeBinaryEnv({
      claude: "printf 'status banner\\nOK.\\nusage summary\\n'",
    });
    try {
      const { stdout, exitCode } = await runCli(
        ["check", "--no-sandbox", "--auto", "high", "-a", "claude"],
        fake.env
      );
      expect(exitCode).toBe(0);
      expect(stdout).toBe("OK\n");
    } finally {
      fake.cleanup();
    }
  });

  test("can probe sandbox-required Cursor mode", async () => {
    const fake = createFakeBinaryEnv({
      agent: "cat >/dev/null; printf 'OK\\n'",
      scode: "while [ \"$1\" != \"--\" ]; do shift; done; shift; exec \"$@\"",
    });
    try {
      const { stdout, stderr, exitCode } = await runCli(
        ["check", "-a", "cursor", "--sandbox"],
        fake.env
      );
      expect(exitCode).toBe(0);
      expect(stdout).toBe("OK\n");
      expect(stderr).toContain("sandboxed");
    } finally {
      fake.cleanup();
    }
  });

  test("rejects unrelated exit-zero output", async () => {
    const fake = createFakeBinaryEnv({ claude: "printf 'NOT_OK'" });
    try {
      const { stderr, exitCode } = await runCli(["check", "-a", "claude", "--no-sandbox", "--auto", "high"], fake.env);
      expect(exitCode).toBe(1);
      expect(stderr).toContain("unexpected response");
      expect(stderr).toContain("NOT_OK");
    } finally {
      fake.cleanup();
    }
  });

  test("preserves stdout diagnostics from a failed harness", async () => {
    const fake = createFakeBinaryEnv({
      claude: "printf 'authentication required\\n'; exit 2",
    });
    try {
      const { stderr, exitCode } = await runCli(
        ["check", "--no-sandbox", "--auto", "high", "-a", "claude"],
        fake.env
      );
      expect(exitCode).toBe(2);
      expect(stderr).toContain("authentication required");
    } finally {
      fake.cleanup();
    }
  });

  test("enforces a bounded probe timeout", async () => {
    const fake = createFakeBinaryEnv({
      claude: "sleep 2",
    });
    try {
      const { stderr, exitCode } = await runCli(
        ["check", "--no-sandbox", "--auto", "high", "-a", "claude", "--timeout", "0.02"],
        fake.env
      );
      expect(exitCode).toBe(124);
      expect(stderr).toContain("timed out");
    } finally {
      fake.cleanup();
    }
  });
});


describe("CLI - kimi run-path command refusal (review al11, narrowed al17)", () => {
  test("the /goal command and ! shape refuse with 64; a /-leading path runs", async () => {
    // The binary's own rule (0.31.1): only goal-creates are dispatched
    // before the model turn, so the refusal is the word-bounded /goal
    // name (dispatched as the goal flow with its own exit codes, never
    // a model turn) and the ! shell-escape shape — and nothing else.
    // The al11 rule refused every /- or !-leading prompt; al17's
    // correctness review caught the cost — an ordinary path-like prompt
    // exited 64. Exit 64 (usage), the marker a script can tell apart
    // from a failed run; the path-like prompt launches the harness.
    const fake = createFakeBinaryEnv({
      kimi: `
if [ "$1" = "--version" ]; then printf '0.31.1\\n'; exit 0; fi
printf 'OK\\n'
exit 0
`,
    });
    const cwd = mkdtempSync(join(tmpdir(), "codemux-kimi-slash-"));
    try {
      for (const prompt of ["/goal create ship it", "/goal status", "!rm -rf /"]) {
        const { stderr, exitCode } = await runCli(
          ["run", "--no-sandbox", "--auto", "high", "-a", "kimi", "--cwd", cwd, "-p", prompt],
          fake.env
        );
        expect(exitCode, prompt).toBe(64);
        expect(stderr, prompt).toContain(
          "must not be the /goal command or a '!' shell line"
        );
      }
      // A path-like prompt — the major's own example — is model text in
      // 0.31.1 (verified live post-fix): the run launches and exits 0.
      const { exitCode } = await runCli(
        [
          "run",
          "--no-sandbox",
          "--auto",
          "high",
          "-a",
          "kimi",
          "--cwd",
          cwd,
          "-p",
          "/tmp/notes.md please summarize",
        ],
        fake.env
      );
      expect(exitCode).toBe(0);
    } finally {
      fake.cleanup();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
