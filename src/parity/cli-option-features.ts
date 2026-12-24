import type { ParityFeature } from "./features.js";

/** A command-line option's parity scope: the cell that records how it
 * differs by harness, or the reason it cannot differ. */
export type OptionScope = ParityFeature | { same: string } | { open: string };
const same = (reason: string): OptionScope => ({ same: reason });
// An `open` scope names an item of PARITY-UNCLASSIFIED.json, where it blocks. No option has one now.

const AGENT = same("selects the harness");
const LABEL = same("a label on codemux's own call record");
const TIMEOUT = same("codemux's own timer around the child process");
const CWD = same("the child's working directory, set by codemux");
const PASS_ENV = same("codemux's environment filter, before any harness code");
const SANDBOX = same("routes the launch through scode; every harness needs it below high autonomy");
const BLOCK = same("a path rule handed to scode");
const ACCOUNT = same("scode's accounting stream; refused for sessions on every harness");
const QUOTA: OptionScope = "run.quota-gate";
const SCRUB: OptionScope = "run.sandbox-scrub-env.every-credential-route";

/** Every option of `run`, `tui`, `session` and `check`, by its long flag.
 * tests/parity-options.test.ts reads the commands and requires an entry
 * for each. */
export const CLI_OPTION_FEATURE: Readonly<Record<"run" | "tui" | "session" | "check", Readonly<Record<string, OptionScope>>>> = {
  run: {
    "--agent": AGENT, "--model": "run.model", "--prompt": "run.prompt.any-text", "--label": LABEL, "--file": "run.prompt-stdin",
    "--timeout": TIMEOUT, "--pass-env": PASS_ENV, "--enable-playwright-mcp": "run.playwright-mcp.plain", "--hermetic": "run.hermetic.own-login",
    "--tools": "run.tools-none.own-login", "--no-web": "run.no-web.unsandboxed",
    "--experiment-project-settings": "run.experiment-project-settings.every-autonomy", "--experiment-mcp": "run.experiment-mcp.own-login",
    "--result-json": "run.result-json", "--events-out": "run.events-out", "--max-budget-usd": "run.max-budget-usd.own-login", "--sandbox": SANDBOX, "--no-sandbox": SANDBOX,
    "--sandbox-trust": "run.sandbox-trust-untrusted.own-login", "--sandbox-no-net": "run.result-json.restricted-network",
    "--sandbox-provider-net": "run.sandbox-provider-net.own-login", "--sandbox-no-login-store": "run.sandbox-no-login-store",
    "--sandbox-login-store": "run.sandbox-login-store", "--sandbox-strict": "run.sandbox-strict", "--sandbox-scrub-env": SCRUB,
    "--sandbox-account": ACCOUNT, "--sandbox-account-id": ACCOUNT, "--sandbox-block": BLOCK,
    "--print-sandbox": same("prints the scode command instead of running it"), "--auto": "run.autonomy.all-four",
    "--effort": "run.effort.without-model", "--cwd": "run.hermetic.without-cwd", "--quota-ceiling": QUOTA, "--no-quota-gate": QUOTA,
  },
  tui: {
    "--agent": AGENT, "--model": "tui.model", "--sandbox": SANDBOX, "--no-sandbox": SANDBOX,
    "--sandbox-trust": same("a trust level handed to scode; the TUI starts no provider meter"), "--sandbox-no-net": same("a network rule handed to scode"),
    "--sandbox-provider-net": "run.sandbox-provider-net.own-login", "--sandbox-no-login-store": "tui.sandbox-no-login-store",
    "--sandbox-login-store": "tui.sandbox-login-store", "--sandbox-strict": "tui.sandbox-strict", "--sandbox-scrub-env": SCRUB,
    "--sandbox-account": ACCOUNT, "--sandbox-account-id": ACCOUNT, "--sandbox-block": BLOCK,
    "--print-sandbox": same("prints the scode command instead of running it"), "--auto": "run.autonomy.all-four",
    "--effort": "tui.effort.without-model", "--max-budget-usd": "tui.max-budget-usd", "--pass-env": PASS_ENV,
    "--enable-playwright-mcp": "tui.playwright-mcp", "--cwd": CWD, "--quota-ceiling": QUOTA, "--no-quota-gate": QUOTA,
  },
  session: {
    "--agent": "session.driver", "--model": "run.model", "--resume": "session.resume.repeated", "--rebind-cwd": "session.rebind-cwd.keeps-native-id",
    "--harness-home": "session.harness-home.own-login", "--auto": "run.autonomy.all-four", "--effort": "session.effort",
    "--cwd": "session.hermetic.any-cwd", "--timeout": TIMEOUT, "--turn-timeout": "session.interrupt.keeps-work",
    "--permission-timeout": "session.permission-channel", "--shutdown-grace": same("codemux's own timer at the end of the session"),
    "--no-author-prefix": same("codemux's own text in front of a turn"), "--tools": "session.tools.plain",
    "--enable-playwright-mcp": "session.playwright-mcp.plain", "--pass-env": PASS_ENV, "--hermetic": "session.hermetic.own-login",
    "--experiment-project-settings": "session.experiment-project-settings", "--final": "session.final.removes-home",
    "--permission-policy": "session.permission-policy-deny.plain", "--sandbox": SANDBOX, "--no-sandbox": SANDBOX,
    "--sandbox-trust": same("a trust level handed to scode"), "--sandbox-no-net": same("a network rule handed to scode"),
    "--sandbox-provider-net": "session.sandbox-provider-net.own-login", "--sandbox-no-login-store": "session.sandbox-no-login-store",
    "--sandbox-login-store": "session.sandbox-login-store", "--sandbox-strict": "session.sandbox-strict", "--sandbox-scrub-env": SCRUB,
    "--sandbox-block": BLOCK, "--print-sandbox": "session.print-sandbox", "--sandbox-account": ACCOUNT, "--sandbox-account-id": ACCOUNT,
    "--max-budget-usd": "session.max-budget-usd", "--quota-ceiling": QUOTA, "--no-quota-gate": QUOTA,
  },
  check: {
    "--agent": AGENT, "--model": "run.model", "--auto": "check.hermetic.with-options", "--effort": "check.hermetic.with-options",
    "--hermetic": "check.hermetic", "--session": "check.hermetic.session", "--tui": "check.tui.startup-dialogs", "--max-budget-usd": "tui.max-budget-usd", "--tools": "check.hermetic.with-options",
    "--experiment-mcp": "check.experiment-mcp", "--agy-isolation-probe": "check.isolation-probe", "--sandbox": SANDBOX, "--no-sandbox": SANDBOX,
    "--sandbox-trust": "check.hermetic.with-options", "--sandbox-no-net": "check.hermetic.with-options",
    "--sandbox-provider-net": "run.sandbox-provider-net.own-login", "--sandbox-no-login-store": "check.sandbox-no-login-store",
    "--sandbox-login-store": "check.sandbox-login-store", "--sandbox-strict": "check.sandbox-strict", "--sandbox-scrub-env": SCRUB,
    "--sandbox-block": BLOCK, "--print-sandbox": "check.tools-none.print-sandbox", "--pass-env": "check.hermetic.with-options",
    "--timeout": TIMEOUT, "--cwd": "check.hermetic.with-options", "--quota-ceiling": QUOTA, "--no-quota-gate": QUOTA, "--label": LABEL,
  },
};
