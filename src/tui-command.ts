import { withProviderNetTargets } from "./provider-net.js";
import {
  handleUnexpectedError,
  isScodeAvailable,
  parseAutonomyOption,
  parseEffortOption,
  parsePassthroughEnvOption,
  parseSandboxPolicyOverrides,
  resolveAutonomyForAdapter,
  resolveEffortForAdapter,
  assertHarnessSupported,
  parseBudgetUsdOption,
  launchRedirectCheck,
} from "./cli-runtime.js";
import { loginStoreCliOptions, PROVIDER_NET_HELP } from "./cli-runtime/options.js";
import { getAdapter, AGENT_IDS } from "./adapters/index.js";
import { resolveModel } from "./config.js";
import type { Command } from "commander";
import type { AgentId, CodemuxConfig } from "./types.js";
import { resolveSandboxOptionsForAgent } from "./sandbox-policy.js";
import { sandboxRestrictsNetwork, withKeepEnvExemption } from "./sandbox.js";
import { openTuiMeter, type TuiMeter } from "./tui-meter.js";
import { attachPlaywrightSocketDir, finalizePlaywrightSocketDir, usesPlaywrightSandboxDirs } from "./playwright-sandbox.js";
import type { ExecutableCheck } from "./executable-security.js";
import { opencodeRealDataDir, opencodeRealStateDir } from "./adapters/opencode-home.js";
import { prepareStrictTuiLaunch, strictTuiHomeApplies } from "./strict-tui-launch.js";
import { opencodeStrictRuntimeApplies, opencodeStrictRuntimeEnv } from "./opencode-strict-runtime.js";
import { runSandboxed } from "./cli-runtime.js";
import { assertQuotaHeadroomForLaunch, resolveQuotaGate } from "./quota-gate.js";
import { UsageRefusalError, validateWorkingDirectory } from "./validation.js";
import type { GeminiAdapter } from "./adapters/gemini.js";
import { prepareGeminiTuiLaunch } from "./gemini-tui.js";
import { PiAdapter } from "./adapters/pi.js";
import { preparePiTuiLaunch } from "./pi-launch.js";
import type { ClineAdapter } from "./adapters/cline.js";
import { prepareClineTuiLaunch } from "./cline-tui.js";
import { KimiAdapter } from "./adapters/kimi.js";
import { prepareKimiTuiLaunch } from "./kimi-tui-launch.js";
import { DroidAdapter } from "./adapters/droid.js";
import { CodexAdapter } from "./adapters/codex.js";

export function registerTuiCommand(
  program: Command,
  config: CodemuxConfig,
  requireValidConfig: () => void
): void {
  program
    .command("tui")
    .description("Start interactive TUI for an AI coding agent")
    .option("-a, --agent <agent>", "Agent to use", config.defaultAgent)
    .option("-m, --model <model>", "Model to use (supports aliases)")
    .option("-s, --sandbox", "Run in sandbox (default; requires scode)", true)
    .option("--no-sandbox", "Run without the scode boundary (autonomy below high is unavailable)")
    .option(
      "--sandbox-trust <level>",
      "scode trust override: trusted, standard, untrusted"
    )
    .option("--sandbox-no-net", "Pass --no-net to scode when sandboxed").option("--sandbox-provider-net", PROVIDER_NET_HELP)
    .option("--sandbox-no-login-store", "Omit native login-store grants; Keychain login cannot be used", config.sandboxNoLoginStore)
    .option("--sandbox-login-store", "Opt in to native login-store access for sandboxed processes", config.sandboxLoginStore)
    .option("--sandbox-strict", "Pass --strict to scode (deny-default); requires --sandbox")
    .option("--sandbox-scrub-env", "Pass --scrub-env to scode when sandboxed")
    .option(
      "--sandbox-account <file>",
      "Request scode scratch accounting, appending one JSON line per run to FILE"
    )
    .option(
      "--sandbox-account-id <id>",
      "Opaque correlation token recorded in the scode accounting line"
    )
    .option(
      "--sandbox-block <path>",
      "Pass an extra scode --block for this run (repeatable); absolute paths only",
      (value: string, previous: string[]) => [...previous, value],
      []
    )
    .option(
      "--print-sandbox",
      "Print the scode argv this TUI would exec, one argument per line (controls escaped, a newline prints as \\n), and exit 0 without running anything; requires --sandbox"
    )
    .option("--auto <level>", "Autonomy level: read-only, low, medium, high")
    .option("--effort <level>", "Reasoning effort: none, minimal, low, medium, high, xhigh, max, ultra")
    .option(
      "--max-budget-usd <amount>",
      "Spend limit for the whole TUI launch, kept by codemux's provider meter (see docs/cli.md)"
    )
    .option("--pass-env <names>", "Pass comma-separated sensitive environment names")
    .option("--enable-playwright-mcp", "Enable local Playwright MCP inside the sandbox")
    .option("--cwd <path>", "Working directory")
    .option(
      "--quota-ceiling <percent>",
      "Refuse the launch when a bounding usage window is below this percent remaining; overrides the config quota ceiling for this invocation"
    )
    .option("--no-quota-gate", "Skip the pre-launch usagemux quota check for this invocation")
    .action(async (options, command) => {
      let finalizeTui: (() => void) | undefined;
      let tuiMeter: TuiMeter | null = null;
      try {
        requireValidConfig();
        const agentId = options.agent as AgentId;

        if (!AGENT_IDS.includes(agentId)) {
          // One message, two lines: handleUnexpectedError prints it with the
          // "Error:" prefix, so the output matches the old console.error pair.
          throw new UsageRefusalError(
            `Unknown agent '${agentId}'\nAvailable agents: ${AGENT_IDS.join(", ")}`
          );
        }

        const parsedAutonomy = parseAutonomyOption(options.auto);
        const requestedEffort = parseEffortOption(options.effort);
        const passthroughEnv = parsePassthroughEnvOption(options.passEnv);
        const enablePlaywrightMcp = Boolean(options.enablePlaywrightMcp);
        if (enablePlaywrightMcp && !options.sandbox) {
          throw new UsageRefusalError("--enable-playwright-mcp requires --sandbox");
        }
        // Kept by codemux's provider meter for the whole launch (tui-meter.ts).
        const maxBudgetUsd = parseBudgetUsdOption(options.maxBudgetUsd);
        const sandboxPolicyOverrides = parseSandboxPolicyOverrides({
          sandbox: Boolean(options.sandbox),
          sandboxTrust: options.sandboxTrust,
          sandboxStrict: options.sandboxStrict,
          sandboxNoNet: Boolean(options.sandboxNoNet), sandboxProviderNet: Boolean(options.sandboxProviderNet),
          ...loginStoreCliOptions(options, command),
          sandboxScrubEnv: Boolean(options.sandboxScrubEnv),
          sandboxAccount: options.sandboxAccount,
          sandboxAccountId: options.sandboxAccountId,
          sandboxBlock: options.sandboxBlock,
        });
        // The same refusal run carries: a print of the scode argv is a
        // property of the sandboxed spawn, and the print below must not
        // fall through to an unsandboxed interactive launch.
        if (options.printSandbox && !options.sandbox) {
          throw new UsageRefusalError("--print-sandbox requires --sandbox: it prints the scode argv of a sandboxed session");
        }

        const adapter = getAdapter(agentId);
        adapter.interactiveCommand = true;

        const caps = adapter.capabilities();
        // Presence is `!== undefined` so an explicit `--model ""` reaches
        // resolveModel and its validateModelName refusal instead of reading
        // as "no model" (review round 159).
        const model = options.model !== undefined
          ? resolveModel(options.model, agentId, config)
          : undefined;
        if (model !== undefined && !adapter.supportsTuiModel()) {
          throw new UsageRefusalError(`${agentId} does not support model selection in TUI mode`);
        }

        const requestedAutonomy = parsedAutonomy ?? "read-only";
        const sandboxAutonomy = requestedAutonomy;
        const autonomy = resolveAutonomyForAdapter(agentId, caps, requestedAutonomy);
        if (adapter.requiresSandboxForTuiAutonomy(autonomy) && !options.sandbox) {
          throw new UsageRefusalError(
            `${agentId} cannot enforce '${autonomy}' autonomy without --sandbox`
          );
        }
        // The same resolution as run: a value outside the adapter's effort
        // set is a usage refusal (exit 64), never a dropped flag. Droid
        // accepts effort on run but has no TUI carrier for it, so
        // a materialized level on their TUI refuses by name. `none` is the
        // no-flag spelling everywhere: on a no-TUI-effort adapter it maps
        // to undefined here, or the adapter's own validateTuiRequest would
        // refuse what launches with no flag at all.
        const resolvedEffort = resolveEffortForAdapter(agentId, caps, requestedEffort, { adapter, model, passthroughEnv, cwd: options.cwd, launch: "tui" });
        if (
          requestedEffort !== undefined &&
          requestedEffort !== "none" &&
          !adapter.supportsTuiEffort()
        ) {
          throw new UsageRefusalError(
            `${agentId} does not carry --effort in TUI mode; omit it or use run`
          );
        }
        const effort =
          resolvedEffort === "none" && !adapter.supportsTuiEffort()
            ? undefined
            : resolvedEffort;
        const sandboxOptions = options.sandbox
          ? withProviderNetTargets(resolveSandboxOptionsForAgent(agentId, sandboxAutonomy, { ...sandboxPolicyOverrides, playwrightMcp: enablePlaywrightMcp }, adapter.providerOverride() !== null), adapter.providerOverride()?.baseUrl ?? (options.sandboxProviderNet ? adapter.ownEndpoint({ agent: agentId, prompt: "", model, passthroughEnv, cwd: options.cwd }) ?? undefined : undefined))
          : undefined;

        // Before validation: the adapter then validates and builds the
        // launch as a metered one (tui-meter.ts). Null on every launch
        // without a meter-kept cap or a spend limit.
        tuiMeter = openTuiMeter(adapter, {
          model, maxBudgetUsd, passthroughEnv, cwd: options.cwd, printOnly: Boolean(options.printSandbox),
          networkRestricted: sandboxOptions !== undefined && (Boolean(options.sandboxNoNet) || sandboxOptions.trust === "untrusted" || sandboxRestrictsNetwork(sandboxOptions)),
        });

        // The whole request validates before any availability check, the
        // order the run path holds (its comment near the prompt gates):
        // a malformed request — a padded model, a missing --cwd, an
        // adapter that refuses this request (cursor's desktop entry
        // without the --pass-env opt-in among them) — is the caller's
        // mistake, and an "is not installed" line would misdirect them
        // (review round 159). Only checks that need the harness binary
        // or scode (the version gate, the spawn) stay behind the
        // availability blocks below.
        const workdir = validateWorkingDirectory(options.cwd) ?? process.cwd();
        const validateTui = adapter.id === "gemini" && enablePlaywrightMcp
          ? (adapter as GeminiAdapter).validateTuiSettingsRequest.bind(adapter)
          : adapter.validateTuiRequest.bind(adapter);
        validateTui(
          model,
          workdir,
          autonomy,
          effort,
          passthroughEnv,
          enablePlaywrightMcp,
          { printOnly: Boolean(options.printSandbox) }
        );

        // The quota options are request checks too: their values are
        // judged before the availability checks, and the gate itself runs
        // after them.
        const quotaPolicy = resolveQuotaGate({
          config: config.quota,
          ceiling: options.quotaCeiling,
          disabled: options.quotaGate === false,
        });

        if (!adapter.isAvailable()) {
          console.error(`Error: ${agentId} is not installed`);
          console.error(`Please install '${adapter.binaryName}' and try again`);
          process.exit(1);
        }

        if (options.sandbox && !isScodeAvailable()) {
          console.error("Error: scode is not installed (required for --sandbox)");
          console.error("Install scode and ensure its executable is on PATH");
          process.exit(1);
        }

        // The quota gate: an interactive session spends from the same
        // windows a run does, so it passes the same check — after every
        // request check, before anything spawns. A provider override in
        // force skips the native gate (assertQuotaHeadroomForLaunch).
        // A print-only launch spends nothing (review round 56).
        if (quotaPolicy !== null && !options.printSandbox) await assertQuotaHeadroomForLaunch(adapter, quotaPolicy);

        // The environment the gate probes in is the one the launch will
        // use, built from the adapter's own view (review round 338, item
        // 14, as on the run path): a redirect an adapter injects through
        // getEnv is otherwise trust-pinned by the launch but never
        // version-gated. getTuiEnv is absent on purpose: it may need the
        // sandbox preparation that follows the gate.
        const gateEnv = adapter.buildExecutionEnv({}, passthroughEnv, { printOnly: Boolean(options.printSandbox) });
        const harnessVersion = await assertHarnessSupported(
          agentId,
          adapter.binaryName,
          options.cwd,
          gateEnv,
          autonomy,
          Boolean(options.sandbox),
          passthroughEnv
        );
        // Codex's TUI flags follow the installed version (src/codex-tui-daemon.ts),
        // on both launch arms below and in the --print-sandbox preview.
        if (adapter instanceof CodexAdapter) adapter.tuiHarnessVersion = harnessVersion;

        // `sandboxOptions` resolves exactly when `options.sandbox` is set;
        // the compound guard lets the type system see that too.
        if (options.sandbox && sandboxOptions !== undefined) {
          if (!options.printSandbox) adapter.beforeLaunch();
          // Match run's print-only preparation boundary: previews must
          // not mutate harness state.
          if (!options.printSandbox) {
            adapter.prepareSandbox({ sandboxTrust: sandboxOptions?.trust, passthroughEnv });
          }
          // The environment codemux itself chose for this child: the
          // adapter's standing variables plus the tui-specific ones — the
          // two maps buildExecutionEnv merges — captured here for their
          // names, exactly as the run launcher does (launch.ts). Under
          // --sandbox-scrub-env those names ride scode's --keep-env
          // exemption; a provider override makes that exemption mandatory —
          // its key is the launch's only credential, the operator's own
          // having been omitted on purpose — so a scode without the flag
          // refuses the launch rather than run it stripped. The same rule
          // the run and session spawns apply (withKeepEnvExemption).
          const geminiLaunch = adapter.id === "gemini" && enablePlaywrightMcp
            ? prepareGeminiTuiLaunch(adapter as GeminiAdapter, { model, cwd: workdir, autonomy, effort, passthroughEnv,
              enablePlaywrightMcp, sandboxed: true, printOnly: Boolean(options.printSandbox) }, sandboxOptions)
            : undefined;
          const piLaunch = adapter instanceof PiAdapter && enablePlaywrightMcp
            ? preparePiTuiLaunch(adapter, { model, cwd: workdir, autonomy, effort, passthroughEnv, enablePlaywrightMcp, sandboxed: true, printOnly: Boolean(options.printSandbox) })
            : undefined;
          const clineLaunch = adapter.id === "cline" && enablePlaywrightMcp
            ? prepareClineTuiLaunch(adapter as ClineAdapter, { model, cwd: workdir, autonomy, effort, passthroughEnv,
              enablePlaywrightMcp, sandboxed: true, printOnly: Boolean(options.printSandbox) }, sandboxOptions) : undefined;
          const kimiLaunch = adapter instanceof KimiAdapter && enablePlaywrightMcp
            ? prepareKimiTuiLaunch(adapter, { model, cwd: workdir, autonomy, effort, passthroughEnv,
              enablePlaywrightMcp, sandboxed: true, printOnly: Boolean(options.printSandbox) }, sandboxOptions)
            : undefined;
          // A strict Gemini, Qwen, or Kimi TUI runs from the private home
          // its strict run uses (src/strict-tui-launch.ts).
          const strictLaunch = !kimiLaunch && !geminiLaunch && strictTuiHomeApplies(agentId, sandboxOptions)
            ? prepareStrictTuiLaunch(adapter, sandboxOptions, { model, cwd: workdir, autonomy, effort, passthroughEnv, printOnly: Boolean(options.printSandbox) })
            : undefined;
          const preparedTui = strictLaunch ? { env: strictLaunch.env, finalize: strictLaunch.cleanup }
            : kimiLaunch ? { env: kimiLaunch.env, finalize: kimiLaunch.cleanup }
            : clineLaunch ? { env: clineLaunch.env, finalize: clineLaunch.cleanup } : piLaunch
            ? { env: piLaunch.env, finalize: piLaunch.cleanup }
            : geminiLaunch
              ? { env: geminiLaunch.env, finalize: geminiLaunch.cleanup }
              : adapter.prepareTuiEnvironment(model, autonomy, effort, true, passthroughEnv, Boolean(options.printSandbox));
          // The Claude family's browser socket directory: named for the
          // command and the scode argv, created only for a real launch,
          // removed with the rest of the launch's state.
          const playwrightSockets = enablePlaywrightMcp && usesPlaywrightSandboxDirs(agentId)
            ? attachPlaywrightSocketDir(sandboxOptions) : null;
          finalizeTui = () => { try { preparedTui.finalize(); } finally { finalizePlaywrightSocketDir(playwrightSockets); } };
          if (!options.printSandbox) playwrightSockets?.create();
          const injectedEnv = {
            ...adapter.getEnv({ printOnly: Boolean(options.printSandbox) }),
            ...preparedTui.env, ...adapter.ownRouteEnv(preparedTui.env),
          };
          const adapterEnv = adapter.buildExecutionEnv(injectedEnv, passthroughEnv, { printOnly: Boolean(options.printSandbox) });
          // The Playwright binary the command embeds is trust-checked
          // inside buildTuiCommand, but its path sits in the --mcp-config
          // JSON argument the command re-check never parses (review round
          // 110). The build hands back the check it captured in that same
          // resolution (review round 111: never a second resolution, which
          // would trust whatever replaced the binary in between), and the
          // spawn's re-stat compares against it.
          const nestedChecks: ExecutableCheck[] = [];
          if (kimiLaunch?.playwrightCheck) nestedChecks.push(kimiLaunch.playwrightCheck);
          if (clineLaunch?.playwrightCheck) nestedChecks.push(clineLaunch.playwrightCheck);
          if (piLaunch?.playwrightCheck) nestedChecks.push(piLaunch.playwrightCheck);
          if (geminiLaunch?.playwrightCheck) nestedChecks.push(geminiLaunch.playwrightCheck);
          const droidCommand = adapter instanceof DroidAdapter
            ? adapter.prepareTuiCommand(model, autonomy, effort, Boolean(options.printSandbox)) : undefined;
          const command = droidCommand ?? strictLaunch?.command ?? kimiLaunch?.command ?? clineLaunch?.command ?? piLaunch?.command ?? geminiLaunch?.command ?? adapter.buildTuiCommand(
            model,
            autonomy,
            effort,
            true,
            enablePlaywrightMcp,
            workdir,
            nestedChecks,
            Boolean(options.printSandbox),
            playwrightSockets?.path
          );
          // A strict OpenCode TUI on the operator's home takes the strict
          // cache and state, as a strict run does (opencode-strict-runtime.ts).
          const strictRuntime = agentId === "opencode" && opencodeStrictRuntimeApplies(sandboxOptions)
            ? opencodeStrictRuntimeEnv(opencodeRealDataDir(process.env), opencodeRealStateDir(process.env), Boolean(options.printSandbox)) : null;
          const native = command.indexOf("opencode");
          // The spend-limit carrier's own arguments follow the TUI command's (src/tui-budget.ts).
          const launchCommand = strictRuntime === null || native === -1 ? [...command, ...adapter.tuiExtraArgs]
            : native === 0 ? ["env", ...strictRuntime, ...command] : [...command.slice(0, native), ...strictRuntime, ...command.slice(native)];
          const exitCode = await runSandboxed(
            launchCommand,
            workdir,
            adapterEnv,
            true,
            sandboxAutonomy,
            withKeepEnvExemption(
              clineLaunch?.sandboxOptions ?? sandboxOptions,
              injectedEnv,
              adapter.providerOverrideActive()
            ),
            adapter.getEnvOmissions(),
            Boolean(options.printSandbox),
            nestedChecks[0] ?? null,
            // The redirect target's identity (review round 331, item 5):
            // the gate above resolved and probed it; the spawn re-stats
            // it like the run paths do, read from the child's own
            // environment (review round 338, item 13).
            launchRedirectCheck(agentId, adapterEnv, workdir)
          );
          process.exitCode = exitCode;
        } else {
          const exitCode = await adapter.runInteractive(
            model,
            workdir,
            autonomy,
            effort,
            false,
            passthroughEnv,
            enablePlaywrightMcp
          );
          process.exitCode = exitCode;
        }
      } catch (error) {
        handleUnexpectedError(error);
      } finally {
        try { for (const line of await tuiMeter?.end() ?? []) console.error(line); }
        finally { finalizeTui?.(); }
      }
    });
}
