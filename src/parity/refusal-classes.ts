import type { ParityFeature } from "./features.js";

/** Classes for the refusals of src/ that are bound to one harness and that
 * the refusal inventory (probe-features.ts) does not tie to a cell.
 *
 * A row matches a refusal when the refusal's text contains `message` (or
 * equals it, with `exact`) and, if the row names a file, sits in that file.
 * A row is one of two things:
 *
 * - `cell`: the refusal is a limitation of the harness, and the named cell
 *   must be a gap for that harness. The scan treats the refusal as
 *   unclassified when the cell is supported.
 * - `rule`: the refusal is input validation that holds for every harness.
 *   Each rule kind has a check that tests/parity-classes.test.ts runs
 *   against the code; `why` is the row's one-line justification.
 *
 * A row that matches no refusal fails the test, so the list cannot keep
 * stale entries. */
export type UniformRule =
  /** The harness restates a rule that harness-independent code enforces for
   * every harness. `pin` is that code's text. */
  | { kind: "shared"; file: string; text: string }
  /** --pass-env names a variable codemux sets itself for that harness. Every
   * harness refuses its own variables; the text must say so. */
  | { kind: "owned-variable" }
  /** A file or directory the launch must read is missing, malformed or of
   * the wrong type. The text must name such a state. */
  | { kind: "state" }
  /** An internal precondition between two parts of codemux. No command line
   * reaches it; the text must name no option. */
  | { kind: "contract" }
  /** The harness has no usable login or stored settings. Every harness
   * needs one; the text must name the login or the settings. */
  | { kind: "needs-login" }
  /** A plain `throw new Error`, not a usage refusal: an internal
   * precondition between two parts of codemux, a harness whose output
   * breaks its protocol after the launch, or a state file that is missing
   * or malformed. It ends the run with an internal error, never with exit
   * code 64, and no request reaches it by its options alone: the site must
   * be a plain Error and its text must name no option. */
  | { kind: "fault" }
  /** Validation of a setting that one harness has. The named cell records
   * the setting itself and must be a gap for every other harness. */
  | { kind: "own-option"; cell: ParityFeature };

export interface RefusalClass {
  message: string;
  exact?: true;
  file?: string;
  cell?: ParityFeature;
  rule?: UniformRule;
  why?: string;
  /** A fault whose text names an option of the command line codemux built,
   * not one the caller passed. Set exactly when the text names an option. */
  namesOwnArgv?: true;
}

const cell = (cellName: ParityFeature, message: string, file?: string): RefusalClass => ({ message, cell: cellName, ...(file === undefined ? {} : { file }) });
const rule = (uniform: UniformRule, message: string, why: string, file?: string): RefusalClass => ({ message, rule: uniform, why, ...(file === undefined ? {} : { file }) });

const EXPERIMENT_RULE: UniformRule = { kind: "shared", file: "src/experiment-mcp.ts", text: "--experiment-mcp requires --hermetic --tools none --auto read-only with scode, and no Playwright MCP" };
const experimentRule = (message: string): RefusalClass => rule(EXPERIMENT_RULE, message, "Restates the experiment rule that src/experiment-mcp.ts enforces for every harness: hermetic, no tools, sandboxed.");
const owned = (message: string): RefusalClass => rule({ kind: "owned-variable" }, message, "--pass-env may not name a variable codemux sets for the launch; each harness refuses its own.");
const state = (message: string, why: string): RefusalClass => rule({ kind: "state" }, message, why);
const contract = (message: string, why: string): RefusalClass => rule({ kind: "contract" }, message, why);

export const REFUSAL_CLASSES: readonly RefusalClass[] = [
  // Limitations: each refusal is recorded by a gap cell.
  cell("tui.playwright-mcp", "--enable-playwright-mcp is not available in the"),
  cell("tui.playwright-mcp", "--enable-playwright-mcp is available on run and session only"),
  cell("run.hermetic.any-cwd.unsandboxed", "--hermetic requires a clean working directory owned by this run; offending path: *", "src/adapters/agy.ts"),
  cell("run.hermetic.any-cwd.unsandboxed", "--hermetic requires a clean working directory owned by this run", "src/openhands-skills.ts"),
  cell("run.hermetic.any-cwd.unsandboxed", "cursor --hermetic requires the sandbox (-s), or an explicit --cwd owned by this run"),
  cell("run.hermetic.any-cwd.unsandboxed", "cursor --hermetic without the sandbox refuses project customization"),
  cell("run.hermetic.any-cwd.unsandboxed", "kimi hermetic runs refuse project customization"),
  cell("run.hermetic.any-cwd.every-install-form", "aider --hermetic requires a clean working directory owned by this run", "src/aider-launcher.ts"),
  cell("run.no-web.unsandboxed", "agy --no-web requires --sandbox"),
  cell("run.hermetic.unsandboxed", "agy isolation requires scode (--sandbox) at every autonomy"),
  cell("run.max-budget-usd.with-experiment-mcp", "agy keeps --max-budget-usd on its own login through its run's stdout sink"),
  cell("run.max-budget-usd.with-experiment-mcp", "cursor --experiment-mcp cannot be combined with --max-budget-usd"),
  cell("run.max-budget-usd.every-model", "cursor keeps --max-budget-usd at codemux's list prices"),
  cell("run.max-budget-usd.every-model", "kimi keeps --max-budget-usd on its own login from Kimi's token records, which need a price"),
  cell("run.max-budget-usd.with-experiment-mcp", "kimi keeps --max-budget-usd on its own login through its run's stdout sink"),
  cell("run.max-budget-usd.every-model", "copilot keeps --max-budget-usd on its own login from Copilot's usage events, which need a price"),
  cell("run.max-budget-usd.with-experiment-mcp", "copilot keeps --max-budget-usd on its own login from the usage events of its observed run, which an --experiment-mcp run does not use"),
  cell("run.max-budget-usd.restricted-network", "copilot keeps --max-budget-usd on its own login from the usage events of its observed run, which needs a loopback endpoint"),
  cell("run.max-budget-usd.provider-override", "Pi USD budgets require native model prices"),
  cell("run.prompt.any-text", "aider prompts must not start with"),
  cell("run.prompt.any-text", "kimi prompts must not be the /goal command"),
  cell("run.hermetic.own-login", "--hermetic requires a provider override for the private configuration"),
  cell("run.hermetic.own-login", "cline private provider settings require a provider override"),
  cell("session.hermetic.own-login", "--hermetic requires the provider override", "src/session/turn-driver-homes.ts"),
  cell("session.hermetic.own-login", "--hermetic requires the provider override", "src/session/openhands-home.ts"),
  cell("run.hermetic.own-login.keyring-only-key", "goose --hermetic cannot carry the key"),
  cell("run.own-login.credential-beyond-a-key", "goose --hermetic cannot carry the provider of Goose's own configuration"),
  cell("run.hermetic.without-cwd", "--hermetic requires an explicit --cwd owned by this run", "src/adapters/cline.ts"),
  cell("run.hermetic.without-cwd", "--hermetic requires an explicit --cwd owned by this run", "src/aider-launcher.ts"),
  cell("run.hermetic.any-login-store", "cursor --hermetic needs a login it can hand to a private home"),
  { message: "*", exact: true, file: "src/adapters/opencode.ts", cell: "run.hermetic.with-remote-login-configuration" },
  cell("run.tools-none.own-login", "cline --tools none requires an explicit custom provider override"),
  cell("run.tools-none.with-operator-channels", "cline --tools none cannot combine with native configuration passthrough overrides"),
  cell("run.tools-none.with-operator-channels", "cline --tools none requires no unowned plugin or configured-agent channel"),
  cell("run.tools-none.every-version", "cline --tools none requires verified Cline 3.0.74"),
  cell("run.tools-none.plain.any-cwd", "openhands --tools none cannot run from a tree with project skills"),
  cell("run.tools-none.plain.with-remote-login-configuration", "opencode launch configuration is refused while the login carries remote configuration"),
  cell("run.tools-none.writable-autonomy.plain", "codex session --tools none at writable autonomy requires a prepared native model catalog"),
  cell("run.playwright-mcp.every-autonomy", "cursor --enable-playwright-mcp requires --auto high"),
  cell("run.playwright-mcp.plain", "--enable-playwright-mcp requires --hermetic"),
  cell("run.playwright-mcp.plain", "requires a provider override (CODEMUX_AIDER_PROVIDER_BASE_URL", "src/aider-tools.ts"),
  cell("run.playwright-mcp.restricted-network", "aider --enable-playwright-mcp runs the browser calls in codemux's tool loop"),
  cell("run.playwright-mcp.any-project", "cursor --enable-playwright-mcp cannot attach its server"),
  cell("run.playwright-mcp.any-install-path", "goose --enable-playwright-mcp cannot name"),
  cell("run.playwright-mcp.any-install-path", "opencode Playwright MCP binary path cannot contain braces"),
  cell("session.playwright-mcp.plain", "cline Playwright session requires a verified MCP executable"),
  cell("run.provider-override", "cursor provider override is unsupported"),
  cell("run.provider-override.without-model", "needs a model for the provider override"),
  cell("run.provider-override.without-model", "provider override needs a model"),
  cell("run.provider-override.without-model", "copilot provider configuration requires an endpoint and model"),
  cell("run.provider-override.without-model", "opencode provider override requires a base URL, API key, and model"),
  cell("run.provider-override.without-model", "gemini output token cap requires a model"),
  cell("run.provider-override.base-url-with-query", "with a query string cannot map onto goose's"),
  cell("run.experiment-mcp.print-sandbox", "experiment MCP cannot be prepared for a print-only preview"),
  cell("run.experiment-mcp.own-login", "--experiment-mcp requires the provider override"),
  cell("run.experiment-mcp.own-login", "openhands --experiment-mcp requires --hermetic and the provider override"),
  cell("run.experiment-mcp.any-spec", "gives no usable Goose extension name"),
  cell("run.experiment-mcp.any-spec", "Cline experiment requires unique object-schema tools"),
  cell("run.experiment-mcp.any-spec", "Cline experiment requires the relay's complete nonempty inventory"),
  cell("run.every-installed-binary", "qwen-coder cannot enforce --hermetic or --no-web"),
  cell("run.every-installed-binary", "qwen-coder has no explicit MCP configuration carrier"),
  cell("run.every-installed-binary", "qwen-coder has no project settings mode"),
  cell("run.experiment-project-settings.every-autonomy", "requires --auto low for cline"),
  cell("run.experiment-project-settings.every-autonomy", "requires --auto low for codex"),
  cell("run.experiment-project-settings.every-autonomy", "requires --auto low or high for codex sessions"),
  cell("run.experiment-project-settings.every-autonomy", "--experiment-project-settings for copilot *"),
  cell("run.experiment-project-settings.every-autonomy", "requires --auto low for cursor"),
  cell("run.experiment-project-settings.every-autonomy", "requires --auto low or high for gemini"),
  cell("run.experiment-project-settings.every-autonomy", "requires --auto low for kimi"),
  cell("run.experiment-project-settings.without-hermetic", "--experiment-project-settings requires --hermetic", "src/adapters/opencode.ts"),
  cell("run.experiment-project-settings.with-token-caps", "gemini project settings can override provider output token caps"),
  cell("run.experiment-project-settings.any-directory", "goose --experiment-project-settings requires an explicit --cwd owned by this run"),
  cell("run.experiment-project-settings.any-directory", "would load as project config or instructions"),
  cell("run.effort.any-model-and-level", "cursor --effort * conflicts with --model"),
  cell("run.effort.any-model-and-level", "cursor --effort cannot be combined with bracket parameters in --model"),
  cell("run.effort.any-model-and-level", "cursor does not support reasoning effort"),
  cell("run.effort.without-model", "cursor --effort needs --model with a model family"),
  cell("run.effort.none.every-model", "gemini --effort none requires a model that can turn thinking off"),
  cell("tui.effort.without-model", "opencode TUI effort requires an explicit provider/model selector"),
  cell("run.sandbox-trust-untrusted.own-login", "kimi --sandbox-trust untrusted: the launch needs the operator's Kimi login"),
  cell("session.permission-policy-deny.plain", "agy --permission-policy deny requires --hermetic and its private home"),
  cell("session.permission-policy-deny.plain", "opencode --permission-policy deny requires --hermetic without --experiment-project-settings"),
  cell("session.tools.untrusted-sandbox", "untrusted sandbox mode denies harness state"),
  cell("session.tools.change-on-resume", "kimi resumed session has"),
  cell("session.tools.plain.at-launch", "opencode session --tools none requires --hermetic without --experiment-project-settings"),
  cell("session.permission-policy-deny.plain", "kimi --permission-policy deny requires a hermetic private home"),
  cell("session.permission-policy-deny.plain", "opencode --permission-policy deny requires --hermetic without --experiment-project-settings", "src/session/opencode-command.ts"),
  cell("run.every-installed-binary", "qwen-coder cannot enforce autonomy levels"),
  cell("run.every-installed-binary", "qwen-coder does not support model selection"),
  cell("run.max-budget-usd.with-experiment-mcp", "cursor keeps --max-budget-usd through its run's stdout sink, which this run already uses"),
  cell("run.hermetic.any-login-store", "codex hermetic runs need a file login"),
  cell("run.experiment-mcp.any-machine-configuration", "Codex experiment refuses system config"),
  cell("run.experiment-mcp.any-machine-configuration", "Kimi experiment refuses an existing MCP config"),
  cell("run.max-budget-usd.with-compaction", "Pi USD budget refuses native compaction"),
  cell("run.max-budget-usd.with-compaction", "Pi USD budget refuses unaccounted branch summaries"),

  // Input validation: the same rule on every harness.
  experimentRule("cline --experiment-mcp requires --hermetic, --tools none, and the scode sandbox"),
  experimentRule("experiment requires a private hermetic home"),
  experimentRule("goose experiments require the private hermetic home"),
  experimentRule("droid --experiment-mcp requires --hermetic"),
  rule({ kind: "shared", file: "src/run-command.ts", text: "--enable-playwright-mcp requires --sandbox" }, "--enable-playwright-mcp requires --sandbox",
    "Restates the rule the run command enforces for every harness: the Playwright server is attached to a sandboxed launch only.", "src/adapters/agy.ts"),
  rule({ kind: "shared", file: "src/provider-override.ts", text: "must be a positive integer number of tokens" }, "the goose provider override token caps must be positive integers",
    "Restates the cap validation of src/provider-override.ts, which refuses a cap that is not a positive integer for every harness."),
  owned("copilot --hermetic owns COPILOT_HOME; remove --pass-env"),
  owned("droid --hermetic redirects the home itself; remove --pass-env"),
  owned("gemini isolation owns GEMINI_CLI_HOME; remove --pass-env"),
  owned("kimi --hermetic owns KIMI_CODE_HOME; remove --pass-env"),
  owned("qwen --effort owns the system settings layer; remove --pass-env"),
  owned("cursor --hermetic owns *; remove --pass-env"),
  owned("passed-through * must be an absolute path"),
  owned("passed-through * must not contain a NUL byte"),
  owned("pi --hermetic cannot combine with a passed-through"),
  state("aider --experiment-project-settings cannot start aider", "The installed aider cannot be started through codemux's entry point; a harness that cannot start is refused on every harness."),
  state("cline --tools none requires valid disabledTools and tools settings", "A malformed settings file is refused."),
  state("gemini settings.json must contain an object", "A malformed settings file is refused."),
  state("kimi cannot inspect oversized Git pointer", "A project file codemux must read is unreadable."),
  state("kimi cannot inspect project configuration", "A project file codemux must read is unreadable."),
  state("is not a directory of its own inside the Kimi home", "A path the launch grants must be a real directory."),
  state("openhands --hermetic cannot list", "A directory codemux must read is unreadable."),
  state("qwen strict session home: * is not a directory this user owns", "A path the launch grants must be a real directory of this user."),
  state("gemini session settings directory must be a real private directory", "A path the launch writes must be a real private directory."),
  state("kimi cannot verify --tools none for the resumed session", "The session's saved record is unreadable."),
  state("kimi cannot verify the resumed tool policy: invalid native wire record", "The session's saved record is malformed."),
  state("kimi cannot verify the resumed tool policy: malformed native wire log", "The session's saved record is malformed."),
  state("codex session model catalog changed before launch", "A file codemux wrote changed before the launch read it."),
  state("codex session model catalog has already been removed", "A file codemux wrote was removed before the launch read it."),
  contract("copilot project settings require prepared sandbox options", "The run command prepares the sandbox options before this code; a caller that skipped it is refused."),
  contract("copilot project sessions require a private home and sandbox", "The session command prepares both before this code."),
  contract("gemini Playwright MCP requires a run settings context", "The TUI command validates through the settings-context method; this branch is for a caller without one."),
  contract("gemini Playwright session settings require an executable check", "The session command checks the executable before this code."),
  contract("cline hermetic preview needs disposable private settings", "The preview path prepares the settings before this code."),
  contract("codex session catalog preview cannot launch a thread", "A preview context is never launched."),
  contract("codex session tool-free catalog requires its version-probed executable pin", "The session command pins the executable before this code."),
  rule({ kind: "needs-login" }, "--hermetic requires the provider override or stored settings", "A hermetic run carries the provider of the harness's stored settings; with none stored and no override there is nothing to run on, as on every harness.", "src/adapters/goose.ts"),
  rule({ kind: "needs-login" }, "--hermetic requires the provider override or stored settings", "A hermetic run carries the stored llm block; with none stored and no override there is nothing to run on, as on every harness.", "src/adapters/openhands.ts"),
  rule({ kind: "needs-login" }, "--hermetic requires the provider override or stored settings", "A hermetic session carries the provider of the harness's stored settings on every turn; with none stored and no override there is nothing to run on, as on every harness.", "src/session/turn-driver-homes.ts"),
  rule({ kind: "needs-login" }, "--hermetic requires the provider override or stored settings", "A hermetic session plants the stored llm block on every turn; with none stored and no override there is nothing to run on, as on every harness.", "src/session/openhands-home.ts"),
  rule({ kind: "needs-login" }, "need stored settings or a provider override", "OpenHands has no settings to run on; a harness without a login or settings is refused on every harness."),
  rule({ kind: "needs-login" }, "needs stored settings or a provider override", "OpenHands has no settings to run on; a harness without a login or settings is refused on every harness."),
  rule({ kind: "needs-login" }, "the OAuth login at", "A login file that is unusable is refused; the operator signs in again."),
  state("hermetic runs need a file login: * is not a regular file", "The login file the private home links must be a regular file."),
  state("hermetic sessions need a file login: * is not a regular file", "The login file the private home links must be a regular file."),
  state("goose --no-web: * exists and is not the configuration layer codemux writes", "A file in the way of one codemux writes is not overwritten."),
  state("Gemini CLI no longer has the history of session", "The harness deleted the session's history; a resume has nothing to continue."),
  { message: "copilot check requires exactly one --no-custom-instructions flag", rule: { kind: "fault" }, namesOwnArgv: true,
    why: "An assertion on the command line codemux built itself; the option named is codemux's own argument, not the caller's." },
  rule({ kind: "needs-login" }, "the saved Cursor login has ended", "An expired login is refused; the operator signs in again."),
  rule({ kind: "needs-login" }, "needs a nonempty dedicated credential store for", "--harness-home needs a login in the home it is given, on every harness."),
  rule({ kind: "own-option", cell: "check.isolation-probe" }, "agy isolation probes require an explicit --cwd", "Validation of --agy-isolation-probe, which the cell records as missing on the other fifteen harnesses."),
  rule({ kind: "own-option", cell: "run.entry-choice" }, "CODEMUX_CURSOR_ENTRY=cursor selects Cursor's desktop entry", "Validation of CODEMUX_CURSOR_ENTRY, which the cell records as missing on the other fifteen harnesses."),
];

/** Files whose plain errors were read on 2026-12-23 and are faults (see the
 * `fault` rule): preconditions, protocol violations of a started harness,
 * and unreadable or malformed state. A usage refusal in one of these files
 * is not covered, and neither is an error whose text names an option. */
export const FAULT_FILES: readonly string[] = [
  "src/adapters/agy-homes.ts", "src/adapters/agy-probe-home.ts", "src/adapters/agy-provider.ts", "src/adapters/agy.ts", "src/adapters/aider.ts",
  "src/adapters/cline.ts", "src/adapters/codex-policy.ts", "src/adapters/copilot.ts", "src/adapters/cursor.ts", "src/adapters/droid.ts",
  "src/adapters/gemini.ts", "src/adapters/kimi-home.ts", "src/adapters/kimi.ts", "src/adapters/opencode-home.ts", "src/adapters/opencode.ts",
  "src/adapters/pi.ts", "src/adapters/qwen.ts", "src/adapters/zai.ts", "src/agy-experiment-run.ts", "src/aider-run-files.ts",
  "src/claude-credential-mirror.ts", "src/claude-family-run.ts", "src/cline-config.ts", "src/cline-experiment-plugin.ts", "src/cline-tui.ts",
  "src/codex-native-cost.ts", "src/copilot-experiment-run.ts", "src/copilot-experiment-websocket.ts", "src/copilot-model-evidence.ts",
  "src/copilot-model-run.ts", "src/copilot-usage.ts", "src/experiment-bridge.ts", "src/experiment-claude-usage.ts", "src/experiment-codex-config.ts",
  "src/experiment-codex-rollout.ts", "src/experiment-codex-run.ts", "src/experiment-kimi-config.ts", "src/gemini-tui.ts", "src/hermetic-home.ts",
  "src/kimi-hermetic.ts", "src/kimi-run-policy.ts", "src/kimi-wire-log.ts", "src/launch.ts", "src/pi-budget-extension.ts", "src/pi-budget.ts",
  "src/pi-launch.ts", "src/pi-mcp-extension.ts", "src/pi-mcp-http.ts", "src/pi-mcp-launch.ts", "src/pi-mcp-stdio.ts", "src/qwen-strict-home.ts",
  "src/qwen-tools.ts", "src/result-envelope/kimi.ts", "src/session/agy-run-home.ts", "src/session/aider-analytics.ts", "src/session/aider-cancel.ts",
  "src/session/aider-driver.ts", "src/session/aider-model-settings.ts", "src/session/aider-preview.ts", "src/session/aider-prompt-file.ts",
  "src/session/cline-driver.ts", "src/session/codex-home.ts", "src/session/copilot-profile.ts", "src/session/copilot-rpc-config.ts",
  "src/session/copilot-rpc-control.ts", "src/session/copilot-rpc-driver.ts", "src/session/copilot-rpc-framing.ts",
  "src/session/gemini-acp-driver.ts", "src/session/gemini-acp.ts", "src/session/kimi-driver-io.ts", "src/session/opencode-driver.ts",
  "src/session/opencode-home.ts", "src/session/opencode-session.ts", "src/session/pi-preview-argv.ts", "src/session/pi-rebind.ts",
  "src/session/pi-rpc-driver.ts", "src/session/qwen-playwright.ts", "src/session/qwen-session.ts",
];
export const FAULT_CLASSES: readonly RefusalClass[] = FAULT_FILES.map((file) => ({ message: "", file, rule: { kind: "fault" },
  why: "A plain error of this file: an internal precondition, a protocol fault of the started harness, or unreadable state." }));

/** The text each rule kind's refusals must carry. */
export const RULE_TEXT: Readonly<Record<"owned-variable" | "state" | "needs-login", RegExp>> = {
  "owned-variable": /remove --pass-env|passed-through/,
  state: /cannot (inspect|list|start|verify)|must (contain|be a real)|is not a (directory|regular file)|requires valid|changed before launch|already been removed|exists and is not|no longer has/,
  "needs-login": /stored settings|login has ended|credential store|OAuth login at/,
};
