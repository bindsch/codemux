/** The `run --max-budget-usd` flag surface: value parsing, the capability
 * refusal on harnesses without the flag, the printed-argv carry-through,
 * and the tui/session refusals. All synthetic — fake binaries on a fake
 * PATH, no harness is run. */

import { describe, expect, test } from "bun:test";
import { parseBudgetUsdOption } from "../src/cli-runtime/options.js";
import { createFakeBinaryEnv, minimalPath, runCli } from "./helpers/cli.js";

describe("CLI - run --max-budget-usd", () => {
  test("every invalid amount is a usage refusal before anything spawns", async () => {
    // Each row is refused at parse time, ahead of the prompt read, the
    // adapter checks, and every availability gate, so minimalPath (no
    // harness installed) still reaches the refusal with exit 64.
    const malformed = ["abc", "-5", "NaN", "Infinity", "1.234", ".5", "5.", "1e3", ""];
    for (const value of malformed) {
      const { stderr, exitCode } = await runCli(
        ["run", "-a", "claude", "-p", "test", "--max-budget-usd", value],
        { PATH: minimalPath() }
      );
      expect(exitCode, value).toBe(64);
      expect(stderr, value).toContain(
        "--max-budget-usd must be a positive dollar amount written as a decimal with at most ten integer digits and two fraction digits"
      );
    }
    // Zero is well-formed but caps the run at nothing, so it is refused on
    // its value, with its own message.
    for (const value of ["0", "0.00"]) {
      const { stderr, exitCode } = await runCli(
        ["run", "-a", "claude", "-p", "test", "--max-budget-usd", value],
        { PATH: minimalPath() }
      );
      expect(exitCode, value).toBe(64);
      expect(stderr, value).toContain("--max-budget-usd must be greater than zero");
    }
  });

  test("a valid amount rides the printed sandbox argv exactly once", async () => {
    // --print-sandbox prints the scode argv one argument per line and runs
    // nothing, so it shows the flag the launch would carry end to end:
    // parsed to a number, rendered back as its one decimal spelling
    // ("2.50" and "2.5" are the same cap).
    const fake = createFakeBinaryEnv({
      claude: `if [ "$1" = "--version" ]; then printf '2.1.317 (Claude Code)\\n'; exit 0; fi
exit 7`,
      scode: "exit 9",
    });
    try {
      const { stdout, exitCode } = await runCli(
        ["run", "-a", "claude", "-p", "test", "--max-budget-usd", "2.50", "--print-sandbox"],
        fake.env
      );
      expect(exitCode).toBe(0);
      expect(stdout.match(/^--max-budget-usd$/gm)).toHaveLength(1);
      expect(stdout).toContain("--max-budget-usd\n2.5\n");
    } finally {
      fake.cleanup();
    }
  });

  test("harnesses without the flag refuse the request before any spawn", async () => {
    // The adapter validator refuses the request ahead of the
    // availability gates, so minimalPath reaches it: a dropped limit
    // would run uncapped under a caller who set one.
    // Codex keeps the limit through codemux's default-route meter on a run
    // (tests/default-route-meter.test.ts). OpenCode does too, but only with
    // a known provider, which this bare environment does not have. Agy keeps
    // the limit on its own login through the request-record monitor
    // (tests/agy-spend-monitor.test.ts). Cursor keeps it through codemux's
    // monitor of its usage frames (tests/cursor-spend.test.ts).
    // Kimi keeps it on its own login from its session record, and refuses it
    // without a price when the run is prepared (tests/kimi-spend.test.ts).
    for (const agent of ["opencode", "droid", "goose"]) {
      const { stderr, exitCode } = await runCli(
        ["run", "-a", agent, "-p", "test", "--max-budget-usd", "5"],
        { PATH: minimalPath() }
      );
      expect(exitCode, agent).toBe(64);
      expect(stderr, agent).toContain(
        `${agent} has no spend limit flag; --max-budget-usd is unsupported`
      );
    }
  });

  test("tui refuses the flag with 64 where no meter can keep it", async () => {
    // Pi applies the spend limit to a run. The TUI's carrier
    // (src/tui-budget.ts) has no live run yet, so the command still refuses
    // the flag by name. Claude Code's carrier is proven and takes the flag.
    const { stderr, exitCode } = await runCli(
      ["tui", "-a", "pi", "--max-budget-usd", "5"],
      { PATH: minimalPath() }
    );
    expect(exitCode).toBe(64);
    expect(stderr).toContain("--max-budget-usd is not supported on tui for pi");
    expect(stderr).toContain("set CODEMUX_TRY_UNPROVEN=1 to try it");
    const claude = await runCli(["tui", "-a", "claude", "--max-budget-usd", "5", "--print-sandbox"], { PATH: minimalPath() });
    expect(claude.stderr).not.toContain("--max-budget-usd is not supported on tui for claude");
    // A harness the provider meter serves refuses it on its own login only (session-limits lane).
    const own = await runCli(["tui", "-a", "aider", "--max-budget-usd", "5"], { PATH: minimalPath() });
    expect(own.exitCode).toBe(64);
    expect(own.stderr).toContain("--max-budget-usd on tui needs a provider override for aider");
  });

  test("check takes --max-budget-usd only with --tui", async () => {
    const { stderr, exitCode } = await runCli(["check", "-a", "claude", "--max-budget-usd", "5"], { PATH: minimalPath() });
    expect(exitCode).toBe(64);
    expect(stderr).toContain("check --max-budget-usd requires --tui");
  });

  test("a pi session refuses the flag with 64 (claude keeps it: tests/session-budget-carriers.test.ts)", async () => {
    const { stderr, exitCode } = await runCli(
      ["session", "-a", "pi", "--max-budget-usd", "5"],
      { PATH: minimalPath() }
    );
    expect(exitCode).toBe(64);
    expect(stderr).toContain("--max-budget-usd is not supported on a session for pi");
    expect(stderr).toContain("set CODEMUX_TRY_UNPROVEN=1 to try it");
  });

  test("the amount reaches the harness exactly as written: at most ten integer digits (review round 274)", () => {
    // A longer amount would round through the number the request carries
    // and reach the harness as more than the caller wrote.
    expect(String(parseBudgetUsdOption("9999999999.99"))).toBe("9999999999.99");
    expect(String(parseBudgetUsdOption("0.75"))).toBe("0.75");
    expect(() => parseBudgetUsdOption("9999999999999999.99")).toThrow("at most ten integer digits");
    expect(() => parseBudgetUsdOption("12345678901")).toThrow("at most ten integer digits");
  });
});
