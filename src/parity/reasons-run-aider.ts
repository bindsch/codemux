import { limitation, supported } from "./features.js";

const AIDER_TEST = "tests/aider-run-parity.test.ts";
const AIDER_ANALYTICS_TEST = "tests/result-envelope-aider.test.ts";

export const AIDER_USAGE_EVIDENCE = "2026-11-09: aider-chat 0.86.2 aider/coders/base_coder.py show_usage_report emits prompt_tokens and completion_tokens without cache fields; calculate_and_show_tokens_and_cost handles provider cache semantics; aider/utils.py format_tokens rounds counts above 999.";

/** Installed aider-chat 0.86.2 source inspection, 2026-11-09. */
export const AIDER_RUN_LIMITATIONS = {
  served: limitation(
    "Aider 0.86.2 does not emit the provider response model; its banner and analytics name the configured model, with custom names redacted.",
    "2026-11-09: aider-chat 0.86.2 aider/analytics.py event sets main_model through _redact_model_name; aider/coders/base_coder.py send consumes content and usage without emitting completion.model.",
    "served_model: null", AIDER_ANALYTICS_TEST),
  budget: limitation(
    "Aider 0.86.2 records cost after each model response but exposes no dollar budget setting or pre-request spend-limit check.",
    "2026-11-09: aider-chat 0.86.2 aider/args.py get_parser has no dollar budget option; aider/coders/base_coder.py calculate_and_show_tokens_and_cost increments total_cost after send_completion.",
    "aider has no spend limit flag; --max-budget-usd is unsupported", AIDER_TEST),
} as const;

const LIVE = "Live on 2026-12-11, Aider 0.86.2 on Linux with scode 0.7.0, through the provider override";
const STANDIN = "a stand-in OpenAI-compatible endpoint";

/** Mechanisms codemux builds because aider 0.86.2 has none of its own.
 * Each note names the live run that proved it: command, exit code and the
 * proving output line. */
export const AIDER_RUN_SUPPORTED = {
  anyCwd: supported("tests/aider-launcher.test.ts",
    "A hermetic run in a directory that holds aider configuration, or without --cwd, starts aider's interpreter on codemux's isolated entry point (src/aider-launcher.ts), which gives aider no configuration file from the home, the git root or the working directory. A clean directory named with --cwd keeps the plain command. Needs aider installed as a Python console script; otherwise the clean-directory refusal stays. " +
    `${LIVE} on ${STANDIN}: \`codemux run -a aider --cwd <dir> --hermetic --sandbox --auto read-only --result-json\` in a directory with \`.aider.conf.yml\` (\`read: CONVENTIONS.md\`) and \`.env\` (\`OPENAI_API_BASE=http://127.0.0.1:1/v1\`) exited 0 with \`"final_message":"MARKER-ABSENT"\` and one request at the override endpoint; the same directory without --hermetic answered \`MARKER-SEEN\`. Also exit 0 and \`MARKER-ABSENT\` without --cwd, without the sandbox, in a git repository at --auto low, and under --sandbox-strict.`),
  project: supported("tests/aider-project-settings.test.ts",
    "Codemux reads the working directory's `.aider.conf.yml` itself and passes only `read`, `lint-cmd`, `test-cmd`, `auto-lint`, `auto-test` and `chat-language` as flags; every other key and the project's `.env` and model files are left out and named on stderr. Aider starts through the isolated entry point, so it loads none of the files itself. Requires --hermetic and scode. " +
    `${LIVE} on ${STANDIN}: \`codemux run -a aider --cwd <dir> --hermetic --experiment-project-settings --sandbox --auto low --result-json\` with \`read: CONVENTIONS.md\`, \`model: planted-model\`, \`openai-api-base: http://127.0.0.1:1/v1\` and a \`.env\` naming the same dead endpoint exited 0 with \`"final_message":"MARKER-SEEN"\`, the request reached the override endpoint with model \`fake-asked\`, and stderr read \`applied read; not applied (outside the allowlist): .env, model, openai-api-base\`. The same run without the flag answered \`MARKER-ABSENT\`.`),
  experimentMcp: supported("tests/aider-experiment-run.test.ts",
    "Aider has no MCP client, so codemux runs the tool calls in a loop that stands in for the provider endpoint (src/tool-loop/chat-loop.ts) and is the MCP client of the shared relay. Every provider request is recorded and checked before it is sent; evidence boundary `captured-provider-request`. Requires a provider override with a chat-completions endpoint. " +
    `${LIVE} on GLM 5.3: \`codemux run -a aider --cwd <dir> --hermetic --tools none --sandbox --auto read-only --experiment-mcp <spec> --result-json\` exited 0 with \`"reply":"CODEMUX-MCP-RESULT-8B73E209"\` and \`"served_model":"glm-5.3"\`; the recording holds one \`model_tool_result\` (output \`CODEMUX-MCP-RESULT-8B73E209\`) and \`{"kind":"result_comparison","equal":true,"harness":"aider"}\`.`),
  experimentCheck: supported("tests/aider-experiment-run.test.ts",
    "The paired check runs the hermetic canary and its control with the experiment server attached through the same tool loop. " +
    `${LIVE} on GLM 5.3: \`codemux check -a aider --hermetic --tools none --experiment-mcp <spec>\` exited 0 with \`HERMETIC aider: OK\` and \`control: planted code word reached the model, as expected\`.`),
  playwrightMcp: supported("tests/aider-playwright.test.ts",
    "Codemux starts the trust-checked playwright-mcp server under scode with the launch's sandbox options and attaches it to the tool loop that stands in for the provider endpoint (src/aider-playwright.ts). Requires a provider override with a chat-completions endpoint. " +
    `${LIVE} on GLM 5.3: \`codemux run -a aider --cwd <dir> --sandbox --auto low --enable-playwright-mcp --result-json\` with a prompt to open https://example.com and reply with the page heading exited 0 with \`"final_message":"Example Domain"\` and \`"served_model":"glm-5.3"\`.`),
} as const;
