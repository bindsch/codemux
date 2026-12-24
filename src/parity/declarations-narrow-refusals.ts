import type { AgentId } from "../types.js";
import { gap, type NarrowCell } from "./narrow-features.js";
import type { RefusalNarrowFeature } from "./narrow-more-features.js";

const ALL: readonly AgentId[] = ["agy", "aider", "claude", "cline", "codex", "copilot", "cursor", "droid", "goose", "gemini", "kimi", "opencode", "openhands", "pi", "qwen", "zai"];
const except = (...agents: AgentId[]): AgentId[] => ALL.filter((agent) => !agents.includes(agent));
const NO_CURSOR_OVERRIDE = gap(["cursor"], "Cursor has no provider override, so no override run exists.",
  "cursor provider override is unsupported", "src/cursor-provider-limitation.ts", "cursor provider override is unsupported");

/** Cells for the harness-bound refusals of src/ that no cell recorded
 * (src/parity/refusal-classes.ts ties each refusal to its cell). A gap
 * quotes the refusal a caller sees. `supported` means the scan of src/
 * finds no refusal bound to that harness for the cell; it is not a live
 * proof. */
export const REFUSAL_NARROW: Readonly<Record<RefusalNarrowFeature, NarrowCell>> = {
  "run.experiment-mcp.print-sandbox": {
    means: "--print-sandbox previews an --experiment-mcp run without starting it.",
    gaps: [gap(except("aider"), "The experiment carrier is prepared in a private home that a print-only preview does not create, so the preview is refused. Aider previews with a placeholder loopback address.",
      "experiment MCP cannot be prepared for a print-only preview", "src/adapters/codex.ts", "Codex experiment MCP cannot be prepared for a print-only preview")],
  },
  "run.experiment-mcp.any-spec": {
    means: "Every valid experiment specification is accepted: any server name, any tool list.",
    gaps: [
      gap(["goose"], "The server name becomes a Goose extension name, and a name Goose cannot use is refused.",
        "gives no usable Goose extension name", "src/goose-experiment-run.ts", "gives no usable Goose extension name"),
      gap(["cline"], "Cline's carrier is a plugin built from the relay's tool list, which must be complete, unique and of object schemas.",
        "Cline experiment requires unique object-schema tools with valid names and optional string descriptions", "src/cline-experiment-plugin.ts", "Cline experiment requires unique object-schema tools with valid names"),
    ],
  },
  "run.experiment-mcp.any-machine-configuration": {
    means: "--experiment-mcp runs whatever harness configuration the machine already holds.",
    gaps: [
      gap(["codex"], "A system-wide Codex configuration file would load into the experiment, so the run stops when one exists.",
        "Codex experiment refuses system config", "src/experiment-codex-config.ts", "Codex experiment refuses system config"),
      gap(["kimi"], "The experiment writes its own MCP configuration and stops when one is already at that path.",
        "Kimi experiment refuses an existing MCP config", "src/experiment-kimi-config.ts", "Kimi experiment refuses an existing MCP config"),
    ],
  },
  "run.max-budget-usd.with-compaction": {
    means: "A run with a spend limit keeps the harness's context compaction and branch summaries.",
    gaps: [gap(["pi"], "Pi's compaction and branch summaries make model requests whose cost the budget extension cannot count, so a limited run stops when Pi starts one.",
      "Pi USD budget refuses native compaction", "src/pi-budget-extension.ts", "Pi USD budget refuses native compaction")],
  },
  "run.experiment-mcp.restricted-network": {
    means: "--experiment-mcp works with --sandbox-no-net, --sandbox-provider-net and --sandbox-trust untrusted.",
    gaps: [gap(except("claude", "zai"), "The experiment server is reached through codemux's loopback HTTP relay, which a sandbox with a restricted network cannot reach. Claude and Z.AI attach the server over stdio.",
      "uses a loopback HTTP relay and refuses --sandbox-no-net and --sandbox-provider-net", "src/experiment-mcp.ts", "request.agent !== \"claude\" && request.agent !== \"zai\"")],
  },
  "run.provider-override.without-model": {
    means: "A provider override with an endpoint and a key runs without a model name: the harness's own default is used.",
    gaps: [
      gap(["aider", "codex", "droid", "gemini", "goose", "kimi", "opencode", "openhands", "pi"], "The override needs a model from --model or the harness's CODEMUX_<AGENT>_PROVIDER_MODEL variable and is refused without one.",
        "needs a model for the provider override; pass --model or set", "src/adapters/goose.ts", "goose needs a model for the provider override"),
      gap(["claude", "zai"], "The override needs a model from --model or the PROVIDER_MODEL variable.",
        "needs a model for the provider override; pass --model or set", "src/claude-provider.ts", "needs a model for the provider override"),
      gap(["copilot"], "Copilot's provider configuration needs an endpoint and a model.",
        "copilot provider configuration requires an endpoint and model", "src/copilot-provider.ts", "copilot provider configuration requires an endpoint and model"),
      gap(["cline"], "Cline's private provider settings need the model name.",
        "provider override is missing CODEMUX_CLINE_PROVIDER_MODEL", "src/cline-config.ts", "requireProviderOverride(\"cline\", override, [\"baseUrl\", \"apiKey\", \"model\"])"),
      gap(["qwen"], "Qwen's override needs the model name.",
        "provider override is missing CODEMUX_QWEN_PROVIDER_MODEL", "src/adapters/qwen.ts", "requireProviderOverride(\"qwen\", override, ["),
      NO_CURSOR_OVERRIDE,
    ],
  },
  "run.provider-override.base-url-with-query": {
    means: "A provider override accepts a base URL that carries a query string.",
    gaps: [gap(["goose"], "Goose takes the endpoint as a host and a base path, which cannot carry a query string.",
      "with a query string cannot map onto goose's OPENAI_HOST/OPENAI_BASE_PATH", "src/adapters/goose.ts", "with a query string cannot map onto goose's OPENAI_HOST/OPENAI_BASE_PATH"), NO_CURSOR_OVERRIDE],
  },
  "run.playwright-mcp.restricted-network": {
    means: "--enable-playwright-mcp works with --sandbox-no-net, --sandbox-provider-net and --sandbox-trust untrusted.",
    gaps: [gap(["aider"], "Aider has no MCP client; codemux runs the browser calls in its own tool loop, a loopback HTTP listener.",
      "and refuses --sandbox-no-net, --sandbox-provider-net and --sandbox-trust untrusted", "src/aider-tools.ts", "and refuses --sandbox-no-net, --sandbox-provider-net and --sandbox-trust untrusted")],
  },
  "run.playwright-mcp.any-project": {
    means: "--enable-playwright-mcp attaches the server whatever MCP configuration the project holds.",
    gaps: [gap(["cursor"], "Cursor reads the project's .cursor/mcp.json, which can name a server that shadows codemux's or make Cursor ignore the run's file, and the launch approves every MCP server.",
      "cursor --enable-playwright-mcp cannot attach its server", "src/cursor-mcp.ts", "cursor --enable-playwright-mcp cannot attach its server")],
  },
  "run.playwright-mcp.any-install-path": {
    means: "--enable-playwright-mcp accepts every path the playwright-mcp binary can be installed at.",
    gaps: [
      gap(["goose"], "The binary path is written into an extension command line that cannot hold a quote or a line break.",
        "the path holds a quote or a line break", "src/goose-playwright.ts", "the path holds a quote or a line break"),
      gap(["opencode"], "OpenCode's configuration substitutes braces in the path.",
        "opencode Playwright MCP binary path cannot contain braces", "src/opencode-launch-config.ts", "opencode Playwright MCP binary path cannot contain braces"),
    ],
  },
  "run.playwright-mcp.every-autonomy": {
    means: "--enable-playwright-mcp lets the model call the browser tools at every autonomy level.",
    gaps: [
      gap(["cursor"], "A headless Cursor run rejects every MCP tool call that needs an approval, so only --auto high works.",
        "cursor --enable-playwright-mcp requires --auto high", "src/adapters/cursor.ts", "cursor --enable-playwright-mcp requires --auto high"),
      gap(["goose"], "A read-only Goose run is in chat mode, which calls no tool.",
        "no tool call at --auto read-only", "src/parity/declarations-run.ts", "A read-only run is in chat mode"),
    ],
  },
  "run.experiment-project-settings.without-hermetic": {
    means: "--experiment-project-settings loads the project's settings on a run that is not hermetic.",
    gaps: [gap(except("claude", "codex", "kimi", "zai"), "The harness can leave the operator's own settings out only in its private hermetic home, so the option needs --hermetic.",
      "requires --hermetic", "src/cwd-project-settings.ts", "refuse(\"requires --hermetic\")")],
  },
  "run.tools-none.unsandboxed": {
    means: "--tools none works on a run without --sandbox.",
    gaps: [gap(["agy"], "agy's tool-free agent lives in a private home that only a sandboxed launch owns.",
      "agy isolation requires scode (--sandbox) at every autonomy", "src/adapters/agy.ts", "agy isolation requires scode (--sandbox) at every autonomy")],
  },
  "run.experiment-project-settings.with-token-caps": {
    means: "--experiment-project-settings works together with the provider override's token caps.",
    gaps: [gap(["gemini"], "Gemini's project settings can override the output cap, so the combination is refused.",
      "gemini project settings can override provider output token caps; omit one of these options", "src/adapters/gemini.ts", "gemini project settings can override provider output token caps")],
  },
  "run.experiment-project-settings.any-directory": {
    means: "--experiment-project-settings runs in any working directory, with or without --cwd, whatever its ancestors hold.",
    gaps: [
      gap(["goose"], "Goose needs an explicit --cwd for the project's files.",
        "goose --experiment-project-settings requires an explicit --cwd owned by this run", "src/adapters/goose.ts", "goose --experiment-project-settings requires an explicit --cwd owned by this run"),
      gap(["opencode"], "OpenCode walks from the working directory to the worktree root and loads what it finds, so a directory with such files above it is refused.",
        "would load as project config or instructions", "src/opencode-project-settings.ts", "would load as project config or instructions"),
      gap(["agy", "droid", "pi", "qwen"], "The harness loads project files from every ancestor directory, so a working directory below one that holds them is refused.",
        "--experiment-project-settings refuses a working directory below", "src/cwd-project-settings.ts", "refuses a working directory below"),
    ],
  },
  "run.hermetic.any-login-store": {
    means: "--hermetic works with the harness's login wherever the harness stores it.",
    gaps: [gap(["cursor"], "A hermetic Cursor run gets its login as a token in the child's environment, which codemux can read from Cursor's file store or CURSOR_API_KEY only; a login kept in the operating system's store is refused.",
      "cursor --hermetic needs a login it can hand to a private home", "src/cursor-hermetic.ts", "cursor --hermetic needs a login it can hand to a private home"),
    gap(["codex"], "A hermetic Codex run links the login file into its private home; a login kept in the operating system's store has no file to link.",
      "codex hermetic runs need a file login", "src/hermetic-home.ts", "codex hermetic runs need a file login")],
  },
  "run.hermetic.with-remote-login-configuration": {
    means: "--hermetic works when the harness's login carries configuration served by the provider.",
    gaps: [gap(["opencode"], "An OpenCode login can carry remote configuration that would load into the hermetic run, so the run is refused.",
      "the login carries remote configuration", "src/adapters/opencode.ts", "hermeticRemoteConfigRefusal(carrier)")],
  },
  "run.hermetic.any-cwd.every-install-form": {
    means: "--hermetic in a directory with project configuration works however the harness was installed.",
    gaps: [gap(["aider"], "Codemux starts aider through its own entry point, which needs aider installed as a Python console script; another install form keeps the clean-directory refusal.",
      "aider --hermetic requires a clean working directory owned by this run", "src/aider-launcher.ts", "the installed aider is not a Python console script whose interpreter codemux can read")],
  },
  "run.effort.any-model-and-level": {
    means: "--effort accepts every level with every spelling of the model name.",
    gaps: [gap(["cursor"], "Cursor selects the effort through the model id: a model id that already names an effort, bracket parameters in --model, and a level Cursor's ids do not have are refused.",
      "cursor --effort cannot be combined with bracket parameters in --model", "src/cursor-effort.ts", "cursor --effort cannot be combined with bracket parameters in --model")],
  },
  "run.tools-none.every-version": {
    means: "--tools none works on every version of the harness that codemux accepts.",
    gaps: [gap(["cline"], "Cline's tool list is turned off by name, and the names are verified for Cline 3.0.74 only.",
      "cline --tools none requires verified Cline 3.0.74 for its native tool inventory", "src/cline-experiment-policy.ts", "cline --tools none requires verified Cline 3.0.74")],
  },
  "run.tools-none.with-operator-channels": {
    means: "--tools none works whatever plugins, agents and configuration variables the operator has set up.",
    gaps: [gap(["cline"], "A Cline plugin or configured-agent channel that codemux does not own could bring tools back, so the run is refused; so are passed-through native configuration variables.",
      "cline --tools none requires no unowned plugin or configured-agent channel", "src/cline-experiment-policy.ts", "cline --tools none requires no unowned plugin or configured-agent channel")],
  },
  "run.tools-none.plain.any-cwd": {
    means: "A plain --tools none run works in any working directory.",
    gaps: [gap(["openhands"], "A project skill attaches the invoke_skill tool, so a tree with project skill directories is refused.",
      "openhands --tools none cannot run from a tree with project skills", "src/openhands-plain-settings.ts", "openhands --tools none cannot run from a tree with project skills")],
  },
  "run.tools-none.plain.with-remote-login-configuration": {
    means: "A plain --tools none run works when the harness's login carries configuration served by the provider.",
    gaps: [gap(["opencode"], "Remote configuration can override the settings the run was asked for, so the launch is refused.",
      "opencode launch configuration is refused while the login carries remote configuration", "src/adapters/opencode.ts", "opencode launch configuration is refused while the login carries remote configuration")],
  },
  "run.tools-none.plain.with-workspace-execution-settings": {
    means: "A plain --tools none run works whatever execution settings the workspace holds.",
    gaps: [gap(["gemini"], "Gemini workspace settings that start programs are refused on a tool-free run.",
      "workspace execution settings are refused", "src/parity/declarations-run.ts", "Workspace execution settings remain refused")],
  },
  "session.tools.change-on-resume": {
    means: "A resumed session may name another --tools value than the session was created with.",
    gaps: [gap(["kimi"], "Kimi's restored session carries its tool policy, and a resume that names another one is refused.",
      "kimi resumed session has", "src/session/kimi-tools.ts", "kimi resumed session has")],
  },
  "session.tools.plain.at-launch": {
    means: "A plain --tools none session that the session validator accepts also starts.",
    gaps: [gap(["opencode"], "The validator accepts the request, and OpenCode's driver then stops it: its tool-free agent lives in the hermetic private home, without project settings.",
      "opencode session --tools none requires --hermetic without --experiment-project-settings", "src/session/opencode-driver.ts", "opencode session --tools none requires --hermetic without --experiment-project-settings")],
  },
  "session.tools.untrusted-sandbox": {
    means: "A --tools none session works under --sandbox-trust untrusted at every autonomy level.",
    gaps: [gap(["codex"], "At writable autonomy Codex needs a model catalog file the sandbox can read, and an untrusted sandbox denies the harness state that holds it.",
      "untrusted sandbox mode denies harness state", "src/session/codex-catalog.ts", "untrusted sandbox mode denies harness state")],
  },
  "session.tools.every-version": {
    means: "A --tools none session works on every version of the harness that codemux accepts.",
    gaps: [gap(["cline"], "Cline's tool list is turned off by name, and the names are verified for Cline 3.0.74 only.",
      "cline --tools none requires verified Cline 3.0.74 for its native tool inventory", "src/cline-experiment-policy.ts", "cline --tools none requires verified Cline 3.0.74")],
  },
  "check.isolation-probe": {
    means: "check has an isolation probe option for the harness (login, hermetic, control, tools).",
    gaps: [gap(except("agy"), "The option exists for agy only (--agy-isolation-probe); the other harnesses have the hermetic and tools-none canaries of check and no probe modes.",
      "no isolation probe option", "src/check-command.ts", "--agy-isolation-probe <mode>")],
  },
  "run.own-login.aws-signed-provider": {
    means: "The metered features of a run on the harness's own configuration (--max-budget-usd, served_model, --sandbox-provider-net) work when the provider signs each request with AWS Signature V4.",
    gaps: [
      gap(["aider", "openhands"], "litellm signs a Bedrock or SageMaker request for the host it is sent to, and every endpoint setting (api_base, AWS_BEDROCK_RUNTIME_ENDPOINT) moves the signed host with it; AWS_ENDPOINT_URL_BEDROCK_RUNTIME is ignored (probed on litellm 1.113.0, 2026-12-24). A request signed for the loopback meter is refused by AWS, so the run gets no meter.",
        "which signs each request for its own host", "src/own-route.ts", "which signs each request for its own host, so a loopback meter cannot stand in front of it"),
      gap(["goose"], "Goose's aws_bedrock and sagemaker_tgi providers sign with the AWS SDK and have no definition codemux can copy with another endpoint.",
        "nor a provider defined in JSON; codemux does not read its endpoint", "src/own-route-goose.ts", "nor a provider defined in JSON; codemux does not read its endpoint"),
    ],
  },
  "run.own-login.credential-beyond-a-key": {
    means: "The metered features of a run on the harness's own configuration (--max-budget-usd, served_model, --sandbox-provider-net) work when the provider's credential is not an API key: cloud credentials, an OAuth login, or a command.",
    gaps: [
      gap(["aider", "openhands"], "Codemux learns a model's endpoint by having the harness's own litellm build a request with a placeholder key. A provider that needs more than a key (vertex_ai with Google cloud credentials, azure without a base URL) builds none, so the endpoint is not known.",
        "litellm builds no request for it from a key alone", "resources/own-route-litellm.py", "litellm builds no request for it from a key alone"),
      gap(["goose"], "Goose's gcp_vertex_ai, databricks, github_copilot, chatgpt_codex and CLI providers sign in without a key setting, and a definition whose credential comes from a command cannot be copied with the key by name.",
        "gets its credential from a command", "src/own-route-goose.ts", "gets its credential from a command"),
    ],
  },
  "run.own-login.aider-extra-params": {
    means: "The metered features of a run on the harness's own configuration (--max-budget-usd, served_model, --sandbox-provider-net) work when the operator's own Aider model settings define aider/extra_params.",
    gaps: [gap(["aider"], "The run's model settings point Aider at the meter with an aider/extra_params entry, and Aider keeps one entry of that name: the run's would replace the operator's. Merging the two would copy the operator's values, which can hold headers with credentials.",
      "define aider/extra_params", "src/own-route.ts", "model settings define aider/extra_params, which the entry that points")],
  },
  "run.own-login.second-provider": {
    means: "The metered features of a run on the harness's own configuration (--max-budget-usd, served_model, --sandbox-provider-net) work when one run uses two providers in every combination.",
    gaps: [
      gap(["goose"], "A lead or planner provider that differs from GOOSE_PROVIDER is a second endpoint, and Goose's host settings carry one meter URL per provider; codemux delivers one.",
        "to a second provider, and one meter stands in front of one endpoint", "src/own-route-goose.ts", "to a second provider, and one meter stands in front of one endpoint"),
      gap(["aider", "openhands"], "Models on different endpoints share one meter, which tells their requests apart by path. A provider that takes its base URL as the whole request URL (Cohere in litellm) leaves no path, so that combination is refused.",
        "takes its base URL as the whole request URL", "src/own-route.ts", "takes its base URL as the whole request URL, which leaves the meter no path to tell the requests apart"),
    ],
  },
  "run.own-login.every-request-path": {
    means: "The metered features of a run on the harness's own configuration (--max-budget-usd, served_model, --sandbox-provider-net) work on every request path the harness can be configured to use.",
    gaps: [
      gap(["goose"], "Goose's OpenAI provider is routed where its path ends in chat/completions; another OPENAI_BASE_PATH or base_path (the Responses API) has no route.",
        "does not end in chat/completions", "src/own-route-goose.ts", "does not end in chat/completions"),
      gap(["aider", "openhands"], "A litellm provider whose requests go to a path of none of the formats the meter reads has no route.",
        "are in a format the meter does not read", "src/own-route.ts", "are in a format the meter does not read"),
    ],
  },
  "run.hermetic.own-login.keyring-only-key": {
    means: "--hermetic works on the harness's own configuration when the provider's key is only in the system keyring.",
    gaps: [gap(["goose"], "A hermetic Goose run carries its key by name from the environment or as the one entry of Goose's secrets.yaml. Codemux never reads the keyring, so a key that is only there is not carried and the run is refused.",
      "goose --hermetic cannot carry the key", "src/own-route-goose.ts", "goose --hermetic cannot carry the key")],
  },
  "run.max-budget-usd.unconfigured-harness": {
    means: "--max-budget-usd is accepted by the validator when the harness has no provider configured at all.",
    gaps: [gap(["aider", "goose", "openhands"], "The limit is kept by a meter in front of the provider the harness's own configuration names (src/own-route.ts). With no model, key or provider configured there is no endpoint, and the flag is refused before launch; the harness could make no model request in that state either. The other harnesses have one fixed endpoint or their own limit, so their validators accept the flag without reading a configuration.",
      "has no spend limit flag; --max-budget-usd is unsupported", "src/adapters/base-validate.ts", "has no spend limit flag; --max-budget-usd is unsupported"),
    gap(["qwen"], "The limit is kept by a meter in front of the endpoint an API-key login of Qwen's own names (the openai login type with a base URL, src/own-route-qwen.ts). With no login there is no endpoint at all, and the flag is refused before launch; Qwen could make no model request in that state either. A Qwen OAuth login is a configured login and is recorded in run.max-budget-usd.own-login.",
      "has no spend limit flag; --max-budget-usd is unsupported", "src/adapters/base-validate.ts", "has no spend limit flag; --max-budget-usd is unsupported")],
  },
  "run.hermetic.unconfigured-harness": {
    means: "--hermetic is accepted by the validator when the harness has no provider configured at all and no provider override is set.",
    gaps: [
      gap(["goose"], "A hermetic run carries the provider that Goose's config.yaml selects into the private home. With none selected and no override the run has no provider, and it is refused before launch.",
        "goose --hermetic requires the provider override or stored settings", "src/adapters/goose.ts", "goose --hermetic requires the provider override or stored settings"),
      gap(["openhands"], "A hermetic run carries the stored llm block into the private home. With none stored and no override the run has no model or key, and it is refused before launch.",
        "openhands --hermetic requires the provider override or stored settings", "src/adapters/openhands.ts", "openhands --hermetic requires the provider override or stored settings"),
    ],
  },
  "run.entry-choice": {
    means: "The operator can choose which installed entry of the harness codemux starts.",
    gaps: [gap(except("cursor"), "The setting exists for Cursor only (CODEMUX_CURSOR_ENTRY); the other harnesses start the one name codemux looks up on PATH.",
      "no entry setting", "src/adapters/cursor.ts", "CODEMUX_CURSOR_ENTRY")],
  },
};
