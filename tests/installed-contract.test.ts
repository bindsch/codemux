import { describe, expect, test } from "bun:test";
import { cursorModelsAnswer, helpAnswer, runOutputProbe } from "../src/output-probe.js";
import { getDefaultConfig } from "../src/config.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const RUN_INSTALLED_CONTRACTS =
  process.env.CODEMUX_RUN_INSTALLED_CONTRACTS === "1";
const CONTRACT_TIMEOUT_MS = 60_000;
const SUITE_TIMEOUT_MS = 15 * 60_000;

// Cursor's desktop `cursor agent` entry is opt-in only
// (CODEMUX_CURSOR_ENTRY=cursor through --pass-env) precisely because the
// desktop wrapper may install or update the agent on first use. A contract
// run is codemux acting on its own initiative, so this suite resolves the
// standalone entries only -- `cursor-agent`, else the `agent` alias --
// never the desktop wrapper, even when the opt-in variable happens to be
// set in the environment running the gate.
function standaloneCursorBinary(): string {
  return Bun.which("cursor-agent", { PATH: process.env.PATH }) ? "cursor-agent" : "agent";
}

async function help(binary: string, args: string[], required: readonly string[] = []): Promise<string> {
  // Copilot extracts its bundled help package even for --help. Keep this
  // test write out of the operator's cache, which may be read-only in CI.
  const cache = binary === "copilot" ? mkdtempSync(join(tmpdir(), "codemux-copilot-contract-")) : undefined;
  try {
    const result = await runOutputProbe([binary, ...args], {
      cwd: process.cwd(),
      env: { ...process.env, ...(cache ? { COPILOT_PKG_CACHE_HOME: cache } : {}) } as Record<string, string>,
      timeoutMs: CONTRACT_TIMEOUT_MS,
    }, args[0] === "models" ? cursorModelsAnswer : helpAnswer(required));
    expect(result.exitCode, result.stderr).toBe(0);
    return `${result.stdout}\n${result.stderr}`;
  } finally {
    if (cache) rmSync(cache, { recursive: true, force: true });
  }
}

// Module scope, not describe scope: the pin-sync test below reads the same
// table the installed probes check, so the two can never drift apart.
// Resolved only when the installed suite runs (see standaloneCursorBinary
// above); the pin-sync test never reads the cursor entry's binary.
const cursorBinary = RUN_INSTALLED_CONTRACTS ? standaloneCursorBinary() : "cursor-agent";
const contracts = [
    {
      binary: "agy",
      args: ["--help"],
      required: [
        "--print",
        "--prompt",
        "--model",
        "--effort",
        "--mode",
        // Carries the envelope --result-json maps to (--output-format=json;
        // the `=` form 1.2.14 requires). Same reason as claude's
        // --output-format: without it in this list an
        // upstream release that dropped the flag would pass while every
        // --result-json agy run broke.
        "--output-format",
        "--dangerously-skip-permissions",
        // Removes the skills the print-mode run would otherwise expand.
        "--disable-slash-commands",
      ],
    },
    {
      binary: "aider",
      args: ["--help"],
      // --map-tokens and --read are deliberately absent: neither rides the
      // plain run or TUI shapes the reachable-pin test below builds.
      // --map-tokens rides only the --hermetic and --tools none branches;
      // --read rides instructionDirs, which only the hermetic check sets on
      // its probe. The prompt rides --message-file (prompt bytes stay out
      // of argv), and every headless spawn passes --no-stream and
      // --analytics-log (src/adapters/aider.ts).
      required: [
        "--message-file",
        "--no-stream",
        "--analytics-log",
        "--dry-run",
        "--yes-always",
        "--reasoning-effort",
        "--config",
        "--env-file",
        "--input-history-file",
        "--chat-history-file",
        "--no-gitignore",
        "--no-auto-commits",
        "--no-dirty-commits",
        "--no-analytics",
        "--no-suggest-shell-commands",
        "--disable-playwright",
        "--model-settings-file",
        "--model-metadata-file",
      ],
    },
    {
      binary: "claude",
      args: ["--help"],
      required: [
        "--print",
        "--permission-mode",
        "--allowedTools",
        "Bash(git *)",
        "--dangerously-skip-permissions",
        "--effort",
        "--setting-sources",
        "--strict-mcp-config",
        "--no-session-persistence",
        "--safe-mode",
        "--tools",
        // Carries the result envelope --result-json exists for. Without it in this list an
        // upstream release that dropped or renamed the flag would pass the contract suite while
        // every --result-json run broke, which is the failure this file exists to catch.
        "--output-format",
        "manual",
        "acceptEdits",
        "plan",
      ],
    },
    {
      binary: "cline",
      args: ["--help"],
      required: ["--plan", "--auto-approve", "--thinking", "--tui"],
    },
    {
      binary: "codex",
      args: ["--help"],
      required: ["--ask-for-approval", "--disable <FEATURE>", "--config <key=value>"],
    },
    {
      binary: "codex",
      args: ["exec", "--help"],
      required: [
        "--skip-git-repo-check",
        "--ephemeral",
        "--ignore-rules",
        "--ignore-user-config",
        "--dangerously-bypass-approvals-and-sandbox",
        "--sandbox",
        "--model",
        // Carries the event stream --result-json parses. Without it in this list an
        // upstream release that dropped or renamed the flag would pass the contract
        // suite while every --result-json codex run broke.
        "--json",
        // Carries the final message codex itself records, which is the only
        // source for a plan-only turn's result (the JSONL mapper drops the
        // item); same reason as --json.
        "--output-last-message",
      ],
    },
    {
      binary: cursorBinary,
      args: ["--help"],
      required: [
        "--print",
        "--force",
        "--output-format",
        "--mode",
        "--auto-review",
        "--sandbox",
        "--trust",
        "--model",
      ],
    },
    {
      binary: "copilot",
      args: ["--help"],
      required: [
        // --available-tools is deliberately absent: codemux never emits it
        // (no argv spelling of an empty allowlist disarms the tools, so the
        // mapping is refused), and a contract pin belongs only on flags
        // codemux sends. Pinning it would fail the gate on an upstream
        // removal codemux is indifferent to.
        "--prompt",
        "--no-auto-update",
        "--no-bash-env",
        "--no-custom-instructions",
        "--no-experimental",
        "--no-remote",
        "--no-remote-export",
        "--disable-builtin-mcps",
        "--reasoning-effort",
      ],
    },
    {
      binary: "droid",
      args: ["exec", "--help"],
      required: ["--auto", "--model", "--reasoning-effort", "--only-tools"],
    },
    {
      binary: "gemini",
      args: ["--help"],
      required: ["--prompt", "--model", "--approval-mode", "--sandbox"],
    },
    { binary: "goose", args: ["run", "--help"], required: ["--text", "--no-profile"] },
    {
      binary: "kimi",
      args: ["--help"],
      required: ["--prompt", "--model", "--plan", "--yolo", "--auto", "--agent-file"],
    },
    {
      binary: "openhands",
      args: ["--help"],
      required: ["--task", "--headless", "--always-approve", "--override-with-envs"],
    },
    {
      binary: "opencode",
      args: ["--pure", "run", "--help"],
      required: [
        "--pure",
        "--model",
        "--agent",
        "--auto",
        "--variant",
        // Carries the JSON run wire every plain opencode run now parses
        // for its reply and usage (plain-unwrap.ts); same reason as
        // claude's --output-format above.
        "--format",
      ],
    },
    {
      binary: "pi",
      args: ["--help"],
      required: ["--print", "--model", "--thinking", "--tools", "--no-tools", "--no-extensions", "--no-approve", "--no-session"],
    },
    {
      binary: "qwen",
      args: ["--help"],
      required: ["--prompt", "--model", "--approval-mode", "--safe-mode"],
    },
  ] as const;

describe("installed harness contracts", () => {
  test.skipIf(!RUN_INSTALLED_CONTRACTS)(
    "installed binaries expose every adapter-required flag",
    async () => {
      const exercised = new Set<string>();
      const missing = new Set<string>();
      for (const contract of contracts) {
        if (Bun.which(contract.binary, { PATH: process.env.PATH }) === null) {
          missing.add(contract.binary);
          continue;
        }
        exercised.add(contract.binary);
        const output = await help(contract.binary, [...contract.args], contract.required);
        for (const flag of contract.required) {
          expect(output, `${contract.binary} is missing ${flag}`).toContain(flag);
        }
      }

      console.log(
        `[contracts] exercised ${exercised.size} installed harness binaries: ${[...exercised].join(", ") || "none"}`
      );
      if (missing.size > 0) {
        console.log(`[contracts] absent locally: ${[...missing].join(", ")}`);
      }

      // Cursor's `models` listing needs a login (2026.08.11 and later answer
      // "Authentication required" otherwise). A machine without one cannot
      // check the alias table, so it is skipped with a note rather than
      // reported as a contract break; the help-surface contract above still
      // ran. The probe goes through the standalone entry resolved above.
      const cursorLoggedIn = async (): Promise<boolean> => {
        const probe = await runOutputProbe(
          [cursorBinary, "models"],
          {
            cwd: process.cwd(),
            env: process.env as Record<string, string>,
            timeoutMs: CONTRACT_TIMEOUT_MS,
          },
          cursorModelsAnswer
        );
        if (probe.exitCode === 0) return true;
        if (/Authentication required/.test(`${probe.stdout}\n${probe.stderr}`)) {
          console.log("[contracts] cursor model aliases skipped: no cursor login on this machine");
          return false;
        }
        expect(probe.exitCode, `${probe.stdout}\n${probe.stderr}`).toBe(0);
        return false;
      };
      if (Bun.which(cursorBinary, { PATH: process.env.PATH }) !== null && (await cursorLoggedIn())) {
        const models = await help(cursorBinary, ["models"]);
        const configured = getDefaultConfig().models;
        const cursorModels = new Set(
          Object.values(configured)
            .map((mapping) => mapping.cursor)
            .filter((model): model is string => model !== undefined)
        );
        for (const model of cursorModels) {
          expect(models, `Cursor does not expose configured model ${model}`)
            .toContain(model);
        }
      }
    },
    SUITE_TIMEOUT_MS
  );
});

describe("version probes run the arguments the contracts actually send", () => {
  test.skipIf(!RUN_INSTALLED_CONTRACTS)(
    "every installed harness's versionArgs parse to a version",
    async () => {
      // A probe that fails returns null, `assertSupportedHarnessVersion` warns and returns, and
      // the harness is ungated again -- the state the contract exists to prevent, differing only
      // by a printed warning. Checking `--help` mentions a flag does not show the probe works:
      // copilot's contract sends `--binary-version`, the only entry in the table that is not a
      // bare `--version`, chosen because `--version` starts the packaged application and needs a
      // writable cache that a restricted filesystem denies. Nothing exercised it end to end.
      const { HARNESS_CONTRACTS, probeHarnessVersion } = await import(
        "../src/harness-compatibility.js"
      );
      const { probeEnvironment } = await import("../src/environment.js");
      const { getAdapter } = await import("../src/adapters/index.js");
      const checked: string[] = [];
      for (const [agent, contract] of Object.entries(HARNESS_CONTRACTS)) {
        if (contract === undefined) continue;
        // The executable is not always the agent id: cursor runs `cursor-agent` first
        // (the bare `agent` name is its fallback alias, round al7), zai runs `claude`.
        // Probing the id would silently skip those two and pass on a smaller set than it claims.
        // Cursor never resolves to the desktop entry here, opt-in environment
        // or not: this suite must not execute the installer-capable wrapper
        // (see standaloneCursorBinary above), so it names the standalone
        // entry the adapter uses by default instead.
        const adapterBinary = getAdapter(agent as never).binaryName;
        const binary =
          agent === "cursor" && adapterBinary === "cursor"
            ? standaloneCursorBinary()
            : adapterBinary;
        if (Bun.which(binary, { PATH: process.env.PATH }) === null) continue;
        // Through `probeHarnessVersion` with `probeEnvironment`, which is what production runs.
        // `help()` spawns with the full inherited environment, and so did the first version of
        // this test: a harness reached through a shim that needs a dropped variable would fail
        // its probe in production while the test stayed green, and that failure is silent by
        // design -- the probe returns null, the gate warns and returns, and the harness runs
        // ungated. Since the environment decision now lives in the caller, a test that does not
        // make the same decision is not testing the production path.
        const version = await probeHarnessVersion(
          binary,
          contract,
          process.cwd(),
          probeEnvironment(process.env as Record<string, string>),
          // `binary` here is the adapter's entry name, which is what the
          // per-entry selector keys on; production additionally resolves
          // it to a canonical path first (the unit suite covers that
          // split -- a symlink can change the basename).
          binary
        );
        // The args the probe actually sent: the cursor contract overrides
        // them per entry name (`cursor agent --version`, since `cursor
        // --version` reports the desktop app's own semver instead).
        const versionArgs = contract.versionArgsFor?.(binary) ?? contract.versionArgs;
        expect(version, `${agent}: \`${binary} ${versionArgs.join(" ")}\` produced no version`)
          .not.toBeNull();
        checked.push(agent);
      }
      // No minimum count. The suite runs on every PR through `make release-checks`, and CI runners
      // carry no harness CLIs at all -- the same fact this repo documents in
      // docs/harnesses.md. A threshold here would turn "nothing installed", the
      // designed and expected CI condition, into a deterministic red gate on every push and tag.
      // What is exercised is reported instead, matching the suite's existing behavior above.
      console.log(
        `[contracts] version probes exercised: ${checked.join(", ") || "none installed"}`
      );
    },
    SUITE_TIMEOUT_MS
  );
});

describe("contract pins match what the adapters send", () => {
  test("every aider pin appears in a command a reachable run builds", async () => {
    // Regression (h6 review): --map-tokens and --read were pinned although
    // no reachable request emits them (--map-tokens rides only the
    // --hermetic branch and aider refuses --hermetic; --read rides
    // instructionDirs, which only check --hermetic sets, on its refused
    // probe) — the pinning rule the copilot --available-tools comment
    // states, violated by the same merge that added it. This test runs on
    // every machine: building commands needs no installed binary, so a pin
    // on a flag no reachable run sends fails here before the gate.
    const { AiderAdapter } = await import("../src/adapters/aider.js");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const home = mkdtempSync(join(tmpdir(), "codemux-aider-pins-"));
    try {
      const adapter = new AiderAdapter({}, home);
      // Every reachable request shape: plain headless runs (the CLI's
      // options at both autonomy extremes, with model and effort on) and
      // the interactive command.
      const commands = [
        adapter.buildRunCommand({
          agent: "aider",
          prompt: "p",
          model: "openai/gpt-5.4",
          autonomy: "read-only",
          effort: "high",
        }),
        adapter.buildRunCommand({
          agent: "aider",
          prompt: "p",
          autonomy: "high",
        }),
        adapter.buildTuiCommand("m", "read-only", "none"),
      ];
      // A `--flag=<value>` form is one token, so a pin matches an exact token
      // or a `pin=` prefix — never a substring (--model would otherwise
      // match --model-settings-file).
      const sent = (pin: string): boolean =>
        commands.some((cmd) =>
          cmd.some((token) => token === pin || token.startsWith(`${pin}=`))
        );
      const pins = contracts
        .filter((contract) => contract.binary === "aider")
        .flatMap((contract) => [...contract.required]);
      for (const pin of pins) {
        expect(sent(pin), `aider pin ${pin} is sent by no reachable run`).toBe(true);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
