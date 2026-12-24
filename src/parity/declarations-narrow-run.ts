import { gap, type FirstNarrowFeature, type NarrowCell } from "./narrow-features.js";
import { EVENTS_TOOL_EVENTS } from "./reasons-run-events.js";

type RunNarrow = Extract<FirstNarrowFeature, `run.${string}` | `check.${string}`>;
const validate = "src/adapters/base-validate.ts";
const meterLaunch = "src/provider-meter/launch.ts";
const route = "src/provider-meter/route.ts";
const SHADOW = "Hiding the project's instruction files between the working directory and the repository root is done with sandbox mounts (src/hermetic-shadow.ts); without --sandbox the run needs a directory that holds none.";

/** Narrow run and check cells. Each gap names what a caller sees on the
 * plain route and where codemux's source says so. */

export const RUN_NARROW: Readonly<Record<RunNarrow, NarrowCell>> = {
  "run.max-budget-usd.own-login": {
    means: "--max-budget-usd is kept on the harness's own login, with no provider override.",
    gaps: [
      gap(["droid"],
        "Refused on a Factory login with a Factory model until a live run on one shows the carrier: the requests go to Factory's service, and codemux has no proven meter in front of it (the binary reads FACTORY_API_BASE_URL; the host has no Factory login). The carrier is written (src/adapters/droid-spend.ts): on a run, codemux reads the settings file of the run's session, where Droid keeps the session's token totals and rewrites them after each model answer, prices what the totals gained at a stated or list price and stops Droid after the request that crosses the limit; CODEMUX_TRY_UNPROVEN=1 lets a launch try it (src/unproven-carriers.ts holds the proof command). Shown on 2026-12-24 with Droid 0.221.0 against a stand-in endpoint, on a custom model without a meter route: within the limit, a two-request run, a stop after the first request, a single request that crosses the limit, and answers without usage (evidence droid-record-within.txt, droid-record-two-requests.txt, droid-record-stop.txt, droid-record-last-crosses.txt, droid-record-no-usage.txt; droid-record-timing.txt shows when the file is written). Unproven: any run on a real Factory login, a --hermetic run, and a subagent's tokens (fixture tests only). A limit of the carrier: the totals are sums, so a request whose answer carries no usage is seen only when the whole run counts no token. Also refused, under the same condition, on a custom model with a key command, extra headers, a Bedrock block or an authentication mode, which codemux does not copy. Works on a model of Droid's own customModels list that names a base URL and an API key: a run or check has the meter in front of that endpoint (src/own-route-droid.ts). Live on 2026-12-24 against a stand-in endpoint, Droid 0.221.0 (evidence droid-own-budget-within.txt, droid-own-budget-stop.txt, droid-own-served.txt, droid-own-check.txt).",
        "has no spend limit flag; --max-budget-usd is unsupported", validate, "has no spend limit flag; --max-budget-usd is unsupported"),
      gap(["cline"],
        "On the harness's own login no provider meter runs, and the flag is refused. Codex and OpenCode put the meter in front of the harness's own endpoint, and agy, Cursor and Kimi keep the limit from the harness's own records; codemux carries neither route for this harness.",
        "has no spend limit flag; --max-budget-usd is unsupported", validate, "has no spend limit flag; --max-budget-usd is unsupported"),
      gap(["copilot"],
        "Refused on a GitHub login until a live run on one shows the carrier. The carrier is written (src/adapters/copilot-spend.ts): codemux prices each assistant.usage event of the observed run at a stated or list price and stops Copilot after the request that crosses the limit; CODEMUX_TRY_UNPROVEN=1 lets a launch try it (src/unproven-carriers.ts holds the proof command). Shown on 2026-12-24 with Copilot 1.0.85 against a stand-in for the GitHub and Copilot APIs with a placeholder token: within the limit, a two-request run, a stop after the first request, and an answer without usage (evidence copilot-record-within.txt, copilot-record-two-requests.txt, copilot-record-stop.txt, copilot-record-no-usage.txt). Unproven: any run on a real GitHub login, and the model id the usage event names when Copilot picks the model itself.",
        "has no spend limit flag; --max-budget-usd is unsupported", validate, "has no spend limit flag; --max-budget-usd is unsupported"),
      gap(["gemini"],
        "Refused on a Google account login, Gemini CLI's default, until a live run on one shows the carrier: the requests go to the Code Assist service with an OAuth token, so codemux has no meter in front of it. The carrier is written (src/adapters/gemini-spend.ts): on a run, codemux reads Gemini's chat record, which gains each model answer with its token counts while the run lives, prices the answers at a stated price and stops Gemini after the request that crosses the limit; a request Gemini makes beside the conversation (its model router, a subagent) is priced from the statistics of the closing event, when the run ends. CODEMUX_TRY_UNPROVEN=1 lets a launch try it (src/unproven-carriers.ts holds the proof command). Shown on 2026-12-24 with Gemini CLI 0.60.0 against a stand-in endpoint, on the Vertex AI login type, which has no meter route either: within the limit, a two-request run, a stop after the first request, a single request that crosses the limit, and an answer without usage (evidence gemini-record-within.txt, gemini-record-two-requests.txt, gemini-record-stop.txt, gemini-record-last-crosses.txt, gemini-record-no-usage.txt; gemini-record-timing-json.txt shows when the record is written). Unproven: any run on a real Google account login, whether the Code Assist service's answers carry usage, and a live run with a request beside the conversation (fixture tests only). The carrier also serves a Vertex AI login, under the same condition. On an API-key login a run has the meter in front of the endpoint the login uses (GOOGLE_GEMINI_BASE_URL, else the Gemini API; src/own-route-gemini.ts), shown live on 2026-12-24 against a stand-in endpoint.",
        "has no spend limit flag; --max-budget-usd is unsupported", validate, "has no spend limit flag; --max-budget-usd is unsupported"),
      gap(["qwen"],
        "Refused on a Qwen OAuth login until a live run on one shows the carrier: the login names no base URL (the endpoint comes with the token), so codemux has no meter in front of it. The carrier is written (src/adapters/qwen-spend.ts): on a run, codemux prices the usage of each assistant message of Qwen's stream-json output at a stated or list price and stops Qwen after the request that crosses the limit; CODEMUX_TRY_UNPROVEN=1 lets a launch try it (src/unproven-carriers.ts holds the proof command). Shown on 2026-12-24 with Qwen Code 0.24.0 against a stand-in endpoint, on an API-key login without a meter route: within the limit, a two-request run, a stop after the first request, and an answer without usage (evidence qwen-stream-within.txt, qwen-stream-two-requests.txt, qwen-stream-stop.txt, qwen-stream-no-usage.txt). Unproven: any run on a real Qwen OAuth login, whether that endpoint's answers carry usage, and a subagent's requests, which the stream carries without counts (the run is stopped as budget-unpriced). Also refused on a login type other than openai (anthropic, gemini, vertex-ai), on an openai login that names no base URL, and where the settings name more than one endpoint. Works on an API-key login (the openai login type with one base URL): a run or check has the meter in front of that endpoint (src/own-route-qwen.ts). Live on 2026-12-24 against a stand-in endpoint, Qwen Code 0.24.0 (evidence qwen-settings-budget-within.txt, qwen-settings-budget-stop.txt, qwen-settings-served.txt, qwen-settings-check.txt).",
        "has no spend limit flag; --max-budget-usd is unsupported", validate, "has no spend limit flag; --max-budget-usd is unsupported"),
    ],
  },
  "run.max-budget-usd.provider-override": {
    means: "--max-budget-usd is kept on a provider-override run.",
    gaps: [
      gap(["pi"], "Pi's own limit needs Pi's model prices, and a provider override has none; codemux's provider meter is not used for Pi.",
        "Pi USD budgets require native model prices; this provider override has no verified USD rates", "src/adapters/pi.ts", "Pi USD budgets require native model prices; this provider override has no verified USD rates"),
      gap(["cursor"], "Cursor has no provider override, so no override run exists to limit.",
        "cursor provider override is unsupported", "src/parity/reasons-run-carriers.ts", "CODEMUX_CURSOR_PROVIDER_MAX_OUTPUT_TOKENS cannot be honored"),
    ],
  },
  "run.max-budget-usd.restricted-network": {
    means: "--max-budget-usd works with --sandbox-no-net, --sandbox-provider-net and --sandbox-trust untrusted.",
    gaps: [gap(["agy", "aider", "cline", "codex", "copilot", "droid", "goose", "gemini", "kimi", "opencode", "openhands", "qwen"],
      "The limit is kept by codemux's provider meter, a loopback HTTP proxy, which a sandbox with a restricted network cannot reach. Copilot's carrier for a GitHub login reads the events of its observed run, which needs a loopback endpoint as well.",
      "and refuses --sandbox-no-net, --sandbox-provider-net and --sandbox-trust untrusted", meterLaunch, "and refuses --sandbox-no-net, --sandbox-provider-net and --sandbox-trust untrusted")],
  },
  "run.max-budget-usd.with-experiment-mcp": {
    means: "--max-budget-usd works on an --experiment-mcp run.",
    gaps: [
      gap(["agy", "aider", "cline", "codex", "copilot", "droid", "goose", "gemini", "kimi", "opencode", "openhands", "qwen"],
        "The limit is kept by codemux's provider meter, and an experiment run does not start it. On Kimi's own login the limit is kept by a watch that the run's stdout sink starts; an experiment run uses that sink, and so does a prompt past the argv bound, which runs over Kimi's ACP server. Copilot's carrier for a GitHub login reads the usage events of its observed run, and an experiment run is not that run. Qwen's carrier for a Qwen OAuth login reads the stream through the run's output sink, which an experiment run replaces; Gemini's carrier for a Google account login and Droid's carrier for a Factory login start their reading from that sink as well.",
        "carries --max-budget-usd through codemux's provider meter, which an --experiment-mcp run does not use", meterLaunch, "which an --experiment-mcp run does not use"),
      gap(["cursor"], "Cursor's limit and its experiment run both read the run's stdout through one sink.",
        "cursor --experiment-mcp cannot be combined with --max-budget-usd", "src/adapters/cursor.ts", "cursor --experiment-mcp cannot be combined with --max-budget-usd"),
    ],
  },
  "run.max-budget-usd.every-model": {
    means: "--max-budget-usd is accepted with every model the harness offers.",
    gaps: [gap(["cursor"], "Cursor's limit is kept at codemux's list prices, and a model without one is refused before launch.",
      "has none; name a model with a list price or drop the limit", "src/adapters/cursor-spend.ts", "name a model with a list price or drop the limit"),
    gap(["kimi"], "On Kimi's own login the limit is counted from Kimi's token records at the operator's stated price or a list price. Kimi Code's subscription models have no list price, so without a stated price the flag is refused before launch.",
      "from Kimi's token records, which need a price", "src/adapters/kimi-spend.ts", "from Kimi's token records, which need a price"),
    gap(["copilot"], "Copilot's carrier for a GitHub login counts the limit from Copilot's usage events at the operator's stated price or a list price. Without a stated price, a run that names no model, or a model without a list price, is refused before launch.",
      "from Copilot's usage events, which need a price", "src/adapters/copilot-spend.ts", "from Copilot's usage events, which need a price"),
    gap(["droid"], "Droid's carrier for a Factory login counts the limit from the token totals of Droid's session at the operator's stated price or a list price. Without a stated price, a run that names no model, or a model without a list price, is refused before launch.",
      "from the token totals of Droid's session, which need a price", "src/adapters/droid-spend.ts", "the token totals of Droid's session"),
    gap(["gemini"], "Gemini's carrier for a Google account login counts the limit from Gemini's chat record at the operator's stated price or a list price of the table the carrier reads (src/complete/prices.ts), which holds no Gemini model. Without a stated price the flag is refused before launch.",
      "from the token counts of Gemini's chat record, which need a price", "src/adapters/gemini-spend.ts", "the token counts of Gemini's chat record"),
    gap(["qwen"], "Qwen's carrier for a Qwen OAuth login counts the limit from the usage of Qwen's stream at the operator's stated price or a list price. The models of a Qwen OAuth login have no list price, so without a stated price the flag is refused before launch.",
      "from the usage of Qwen's stream-json messages, which need a price", "src/adapters/qwen-spend.ts", "the usage of Qwen's stream-json messages")],
  },
  "run.cost.own-login": {
    means: "On the harness's own login the envelope carries a dollar figure: the harness's reported cost, or codemux's labeled estimate from the reported token counts.",
    gaps: [gap(["copilot", "droid", "gemini", "openhands", "qwen"],
      "The harness reports no dollar cost, and codemux's list-price estimate covers codex, agy, cursor and kimi only, so cost_usd and cost_estimate_usd both stay null without a provider override. Qwen Code on an API-key login that names a base URL gets the provider meter's estimate (src/own-route-qwen.ts); on a Qwen OAuth login both stay null.",
      "cost_usd: null", "src/cost-estimate.ts", "new Set<AgentId>([\"codex\", \"agy\", \"cursor\", \"kimi\"])")],
  },
  "run.served-model-evidence.own-login": {
    means: "On the harness's own login the envelope names the model that served the run.",
    gaps: [
      gap(["droid"],
        "Null on a Factory login with a Factory model: Droid's own output names no served model, and codemux has no proven meter in front of Factory's service. Also null on a custom model with a key command, extra headers, a Bedrock block or an authentication mode, which codemux does not copy. Named on a model of Droid's own customModels list that names a base URL and an API key, where the meter reads the model of each response (src/own-route-droid.ts). Live on 2026-12-24 against a stand-in endpoint, Droid 0.221.0 (evidence droid-own-budget-within.txt, droid-own-budget-stop.txt, droid-own-served.txt, droid-own-check.txt).",
        "served_model: null", route, "droid: [\"a Factory login on a Factory model\""),
      gap(["cline"],
        "The harness's own output names no served model, and codemux's provider meter reads it on a provider-override run only (Codex and OpenCode have the meter on their own endpoint as well; Kimi's own session record names the model id of each request).",
        "served_model: null", route, "new Set<AgentId>([\"aider\", \"cline\", \"codex\", \"droid\", \"kimi\", \"opencode\", \"openhands\", \"qwen\"])"),
      gap(["qwen"],
        "Null on a Qwen OAuth login: Qwen's own output names no served model, and no provider meter runs in front of the endpoint that comes with the token. Also null on a login type other than openai (anthropic, gemini, vertex-ai), on an openai login that names no base URL, and where the settings name more than one endpoint. Named on an API-key login (the openai login type with one base URL), where the meter reads the model of each response (src/own-route-qwen.ts). Live on 2026-12-24 against a stand-in endpoint, Qwen Code 0.24.0 (evidence qwen-settings-budget-within.txt, qwen-settings-budget-stop.txt, qwen-settings-served.txt, qwen-settings-check.txt).",
        "served_model: null", route, "qwen: [\"a Qwen OAuth login\""),
    ],
  },
  "run.usage.all-token-fields": {
    means: "The envelope reports input, output, cached and total token counts.",
    gaps: [gap(["aider"], "Aider's analytics report output tokens only. On a provider override the provider meter fills input, cached and total (src/provider-meter/usage-fill.ts); on Aider's own keys no meter runs and they stay null.",
      "input_tokens: null", "src/parity/declarations-run.ts", "input, cache, and total remain null because analytics omit the cache split"),
    gap(["openhands"], "Usage is read from the conversation's saved state after the run; when that file is unreadable every count is null. The live override run of 2026-12-11 recorded every count null; the state reader has fixture coverage and no live record.",
      "usage: null", "src/parity/reasons-run-w2.ts", "When the state file is unreadable every count is null")],
  },
  "run.answer-complete.truncation-signal": {
    means: "A reply cut off at the output limit is reported as truncated.",
    gaps: [
      gap(["cursor"], "Cursor's wire names no stop reason.", "truncated: false", "src/parity/reasons-run-answer.ts", "The wire names no stop reason."),
      gap(["qwen"], "Qwen's stop_reason is only tool_use or null. On a provider override the provider meter reads the stop reason; on Qwen's own login no meter runs.", "truncated: false", "src/parity/reasons-run-answer.ts", "stop_reason is only tool_use or null."),
      gap(["droid"], "Droid's stream carries no stop reason. On a provider override the provider meter reads it; on Droid's own login no meter runs.", "truncated: false", "src/parity/reasons-run-answer.ts", "The stream names no stop reason."),
    ],
  },
  "run.result-json.session-id": {
    means: "The envelope's session_id names the harness's native session of the run.",
    gaps: [
      gap(["aider"], "Aider has no session or conversation id: its output, its analytics log and its history files name none.", "session_id: null", "src/result-envelope/aider.ts", "session_id: null,"),
    ],
  },
  "run.result-json.common-answer-field": {
    means: "The envelope carries the answer in the field named `result`, beside the harness's own field where that has another name.",
    gaps: [],
  },
  "run.result-json.restricted-network": {
    means: "--result-json works with --sandbox-no-net and --sandbox-trust untrusted.",
    gaps: [],
  },
  "run.events-out.tool-events": EVENTS_TOOL_EVENTS,
  "run.hermetic.own-login": {
    means: "--hermetic works on the harness's own login, with no provider override.",
    gaps: [
      gap(["cline"], "Cline's provider settings file holds API keys beside settings, so the private configuration is built from a provider override only.",
        "cline --hermetic requires a provider override for the private configuration", "src/adapters/cline.ts", "cline --hermetic requires a provider override for the private configuration"),
    ],
  },
  "run.hermetic.unsandboxed": {
    means: "--hermetic works without --sandbox.",
    gaps: [gap(["agy"], "Without scode the operator's real agy state stays reachable, so agy's isolation is refused.",
      "agy isolation requires scode (--sandbox) at every autonomy", "src/adapters/agy.ts", "isolation requires scode (--sandbox) at every autonomy")],
  },
  "run.hermetic.without-cwd": {
    means: "--hermetic works without --cwd, in the caller's current directory.",
    gaps: [
      gap(["agy"], "The hermetic launch needs a working directory this run owns.", "agy --hermetic requires an explicit --cwd owned by this run", "src/adapters/agy.ts", "agy --hermetic requires an explicit --cwd owned by this run"),
      gap(["aider"], "The hermetic launch needs a working directory this run owns.", "aider --hermetic requires an explicit --cwd owned by this run", "src/aider-launcher.ts", "aider --hermetic requires an explicit --cwd owned by this run"),
      gap(["cline"], "The hermetic launch needs a working directory this run owns unless the sandbox hides the project files.", "cline --hermetic requires an explicit --cwd owned by this run", "src/adapters/cline.ts", "cline --hermetic requires an explicit --cwd owned by this run"),
      gap(["droid"], "The hermetic launch needs a working directory this run owns.", "droid --hermetic requires an explicit --cwd owned by this run", "src/adapters/droid.ts", "droid --hermetic requires an explicit --cwd owned by this run"),
      gap(["gemini"], "The hermetic launch needs a working directory this run owns.", "gemini isolation requires an explicit --cwd owned by this run", "src/adapters/gemini.ts", "gemini isolation requires an explicit --cwd owned by this run"),
      gap(["openhands"], "The hermetic launch needs a working directory this run owns.", "openhands --hermetic requires an explicit --cwd owned by this run", "src/adapters/openhands.ts", "openhands --hermetic requires an explicit --cwd owned by this run"),
    ],
  },
  "run.tools-none.writable-autonomy.plain": {
    means: "--tools none at medium or high autonomy works without --model and at every sandbox trust level.",
    gaps: [gap(["codex"], "Codex removes its patch tool through a private model catalog, which needs a named model, a catalog file the sandbox can read, and a Codex version that reads model_catalog_json.",
      "codex --tools none at writable autonomy requires an explicit --model", "src/codex-no-tools.ts", "requires an explicit --model")],
  },
  "run.hermetic.any-cwd.unsandboxed": {
    means: "--hermetic works in a directory that holds project instruction files, without --sandbox.",
    gaps: [gap(["agy", "cline", "codex", "droid", "gemini", "kimi", "openhands"], SHADOW,
      "--hermetic cannot read", "src/hermetic-shadow.ts", "so it cannot rule out or hide project instruction files there"),
    gap(["cursor"], "Cursor loads project customization from the working directory and its ancestors, which only the sandbox hides.",
      "cursor --hermetic without the sandbox refuses project customization", "src/cursor-hermetic-rules.ts", "cursor --hermetic without the sandbox refuses project customization")],
  },
  "run.hermetic.keeps-model-preference": {
    means: "A hermetic run keeps the operator's model preference when no --model is given.",
    gaps: [gap(["opencode"], "The hermetic OpenCode run reads no operator configuration, so the operator's model preference is dropped with a warning.",
      "Warning: hermetic opencode run keeps no model preference", "src/opencode-hermetic.ts", "hermetic opencode run keeps no model preference")],
  },
  "run.tools-none.own-login": {
    means: "--tools none works on the harness's own login, with no provider override.",
    gaps: [gap(["cline"], "Cline's tool removal rides a private provider configuration, which is built from a provider override only.",
      "cline --tools none requires an explicit custom provider override", "src/adapters/cline.ts", "cline --tools none requires an explicit custom provider override")],
  },
  "run.playwright-mcp.plain": {
    means: "--enable-playwright-mcp works on a sandboxed run at --auto low, without --hermetic and without a provider override.",
    gaps: [
      gap(["aider"], "Aider has no MCP client; codemux runs the tool calls in a loop that stands in for an OpenAI-compatible endpoint, which needs a provider override.",
        "aider --enable-playwright-mcp requires a provider override", "src/aider-tools.ts", "requires a provider override (CODEMUX_AIDER_PROVIDER_BASE_URL, _API_KEY and _MODEL)"),
      gap(["cursor"], "A headless Cursor run rejects every MCP tool call that needs an approval.",
        "cursor --enable-playwright-mcp requires --auto high", "src/adapters/cursor.ts", "--enable-playwright-mcp requires --auto high"),
      gap(["droid"], "Droid resolves MCP servers only from its brand home and the project, and only a hermetic run owns a private brand home.",
        "droid --enable-playwright-mcp requires --hermetic", "src/adapters/droid.ts", "droid --enable-playwright-mcp requires --hermetic"),
      gap(["openhands"], "OpenHands resolves MCP servers only from its persistence directory, and only a hermetic run owns a private one.",
        "openhands --enable-playwright-mcp requires --hermetic", "src/adapters/openhands.ts", "openhands --enable-playwright-mcp requires --hermetic"),
    ],
  },
  "run.no-web.unsandboxed": {
    means: "--no-web works without --sandbox.",
    gaps: [gap(["agy"], "The agy agent without web tools lives in the private home only a sandboxed launch owns.",
      "agy --no-web requires --sandbox", "src/adapters/agy.ts", "--no-web requires --sandbox")],
  },
  "run.effort.without-model": {
    means: "--effort works without --model.",
    gaps: [gap(["cursor"], "Cursor selects the effort through the model id, so a level needs a model family.",
      "cursor --effort needs --model with a model family", "src/cursor-effort.ts", "--effort needs --model with a model family")],
  },
  "run.effort.none.every-model": {
    means: "--effort none turns thinking off on every model the harness offers.",
    gaps: [
      gap(["gemini"], "Gemini 3 models take a level whose lowest value still thinks; on those `none` cannot turn thinking off.",
        "always thinks", "src/gemini-settings.ts", "always thinks"),
      gap(["agy"], "On agy's own login, and on a model whose lowest level still thinks, `none` is dropped with a warning; only the provider meter on a provider-override run sets a zero thinking budget.",
        "cannot turn thinking off", "src/adapters/agy-effort-none.ts", "cannot turn thinking off for this launch"),
      gap(["claude", "zai"], "`none` applies on a closed model list; elsewhere it is dropped with a warning, because the run can be routed to a model that keeps thinking on.",
        "keeps thinking on", "src/claude-effort.ts", "which can route the run to a model that keeps thinking on"),
      gap(["cursor"], "Cursor selects effort through the model id, and `none` exists only for the model families that publish a `-none` id.",
        "-none", "src/cursor-effort.ts", "-none"),
    ],
  },
  "run.prompt.any-text": {
    means: "Any prompt text is passed to the model, including one that starts with `/` or `!`.",
    gaps: [
      gap(["aider"], "Aider runs a leading `/` or `!` as its own command before any model turn.", "aider prompts must not start with '/' or '!'", "src/adapters/aider.ts", "prompts must not start with '/' or '!'"),
      gap(["kimi"], "Kimi dispatches /goal headlessly as its own flow, and a `!` line as a shell line.", "kimi prompts must not be the /goal command or a '!' shell line", "src/adapters/kimi.ts", "prompts must not be the /goal command or a '!' shell line"),
    ],
  },
  "run.every-installed-binary": {
    means: "Every binary name codemux accepts for the harness supports the harness's declared features.",
    gaps: [gap(["qwen"], "The legacy qwen-coder binary cannot enforce --hermetic or --no-web and has no project settings mode or MCP configuration carrier.",
      "qwen-coder cannot enforce --hermetic or --no-web; install the current qwen CLI", "src/adapters/qwen.ts", "qwen-coder cannot enforce --hermetic or --no-web; install the current qwen CLI")],
  },
  "run.sandbox-provider-net.own-login": {
    means: "--sandbox-provider-net works on the harness's own login, with no provider override.",
    gaps: [
      gap(["agy"], "The harness reaches its provider through googleapis.com hosts, which share Google's front end with other Google services, so the proxy cannot keep the run to the provider.",
        "--sandbox-provider-net needs a provider override for", "src/provider-net.ts", "--sandbox-provider-net needs a provider override for"),
      gap(["gemini"], "On a Google account login, and on an API-key login that uses the Gemini API, the harness reaches its provider through googleapis.com hosts, which share Google's front end with other Google services, so the proxy cannot keep the run to the provider. An API-key login whose GOOGLE_GEMINI_BASE_URL names another https endpoint is kept to that endpoint (src/own-route-gemini.ts), shown live on 2026-12-24 against a stand-in endpoint.",
        "--sandbox-provider-net needs a provider override for", "src/provider-net.ts", "--sandbox-provider-net needs a provider override for"),
      gap(["copilot"], "Copilot reaches its provider through api.github.com, which also serves the content of public repositories.",
        "--sandbox-provider-net needs a provider override for", "src/provider-net.ts", "which also serves the content of public repositories"),
      gap(["cline", "opencode", "pi"], "The harness serves several providers, and codemux does not read which host this run will use from the harness's configuration.",
        "--sandbox-provider-net needs a provider override for", "src/provider-net.ts", "serves several providers and codemux cannot tell which host this run will use"),
    ],
  },
  "run.sandbox-trust-untrusted.own-login": {
    means: "--sandbox-trust untrusted works on the harness's own login.",
    gaps: [gap(["kimi"], "A strict Kimi launch needs the operator's Kimi login, and an untrusted sandbox is granted nothing in the operator's Kimi home.",
      "kimi --sandbox-trust untrusted: the launch needs the operator's Kimi login", "src/kimi-run-policy.ts", "kimi --sandbox-trust untrusted: the launch needs the operator's Kimi login")],
  },
  "run.experiment-mcp.own-login": {
    means: "--experiment-mcp works on the harness's own login, with no provider override.",
    gaps: [
      gap(["droid"], "codemux reads the requests the model receives between Droid and the override endpoint.", "droid --experiment-mcp requires the provider override", "src/droid-experiment-run.ts", "droid --experiment-mcp requires the provider override"),
      gap(["goose"], "codemux reads the requests the model receives between Goose and the override endpoint.", "goose --experiment-mcp requires the provider override", "src/goose-experiment-run.ts", "goose --experiment-mcp requires the provider override"),
      gap(["openhands"], "The experiment run needs the hermetic home, which OpenHands builds from a provider override only.", "openhands --experiment-mcp requires --hermetic and the provider override", "src/adapters/openhands.ts", "openhands --experiment-mcp requires --hermetic and the provider override"),
      gap(["aider"], "Aider has no MCP client; codemux's tool loop stands in for an OpenAI-compatible endpoint, which needs a provider override.", "requires a provider override", "src/aider-tools.ts", "requires a provider override (CODEMUX_AIDER_PROVIDER_BASE_URL, _API_KEY and _MODEL)"),
    ],
  },
  "run.experiment-mcp.unchanged-schema": {
    means: "The experiment's tools reach the model with the schema and the result text the specification gives, with no accept_harness_* entry.",
    gaps: [gap(["agy", "codex", "droid", "gemini", "kimi", "openhands"],
      "The harness changes the tool schema or adds text to tool results, so the specification must accept the change by name.",
      "requires accept_harness_", "src/experiment-mcp.ts", "requires accept_harness_schema")],
  },
  "run.experiment-project-settings.every-autonomy": {
    means: "--experiment-project-settings works at all four autonomy levels.",
    gaps: [
      gap(["cline"], "Only low keeps Cline's native project hooks observable.", "requires --auto low for cline", "src/cline-project-settings.ts", "requires --auto low for cline"),
      gap(["codex"], "Higher levels override Codex's project rules.", "requires --auto low for codex", "src/codex-project-settings.ts", "requires --auto low for codex"),
      gap(["copilot"], "Copilot's native deny rules take precedence over allow flags.", "requires --auto low or high", "src/copilot-project-settings.ts", "requires --auto low or high"),
      gap(["cursor"], "At medium Cursor hands each decision to a server classifier, and at high it allows every call the project does not deny.", "requires --auto low for cursor", "src/cursor-project-settings.ts", "requires --auto low for cursor"),
      gap(["gemini"], "Gemini's project settings mode is carried at low and high only.", "requires --auto low or high for gemini", "src/gemini-project-settings.ts", "requires --auto low or high for gemini"),
      gap(["kimi"], "Headless Kimi has no native autonomy control, so the level is the scode boundary alone.", "requires --auto low for kimi", "src/kimi-project-settings.ts", "requires --auto low for kimi"),
      gap(["openhands"], "Higher levels auto-approve every action in headless mode.", "requires --auto low", "src/openhands-project-settings.ts", "requires --auto low; higher levels auto-approve every action in headless mode"),
    ],
  },
  "run.provider-override.single-token-cap": {
    means: "One provider token cap can be set without the other.",
    gaps: [
      gap(["cursor"], "Cursor has no provider override.", "cannot be honored", "src/parity/reasons-run-carriers.ts", "CODEMUX_CURSOR_PROVIDER_MAX_OUTPUT_TOKENS cannot be honored"),
    ],
  },
  "run.provider-override.max-context-tokens.compacts": {
    means: "At the context cap the harness compacts and the run continues.",
    gaps: [
      gap(["agy", "aider", "droid", "gemini", "openhands"], "The harness has no setting for a context limit; codemux's provider meter enforces the cap by failing the run when a request exceeds it.",
        "context-cap", route, "The token caps the meter enforces because the harness has no carrier."),
      gap(["cursor"], "Cursor has no provider override.", "cannot be honored", "src/parity/reasons-run-carriers.ts", "CODEMUX_CURSOR_PROVIDER_MAX_CONTEXT_TOKENS cannot be honored"),
    ],
  },
  "check.hermetic.with-options": {
    means: "check --hermetic and check --tools none accept --auto, --effort, --cwd, --pass-env and the sandbox options.",
    gaps: [gap(["agy"], "The agy canary checks manage their own scratch directory and HOME and run at read-only in the default sandbox only.",
      "agy canary checks require default read-only scode", "src/check-command.ts", "agy canary checks require default read-only scode and manage their own scratch cwd and HOME")],
  },
  "check.tools-none.print-sandbox": {
    means: "check --tools none accepts --print-sandbox.",
    gaps: [gap(["agy"], "The agy canary checks run several probes, each with its own sandbox command, so one printed command would describe none of them.",
      "--print-sandbox cannot be combined with --tools none for agy", "src/check-command.ts", "--print-sandbox cannot be combined with --tools none for agy")],
  },
  "check.hermetic.session": {
    means: "check --hermetic --session runs the hermetic check through a session.",
    gaps: [gap(["qwen"], "A Qwen session has no QWEN_SYSTEM_MD control, and its safe mode leaves no other instruction channel.",
      "check --hermetic --session cannot run for qwen", "src/check-command.ts", "check --hermetic --session cannot run for qwen")],
  },
};
