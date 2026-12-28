---
read_when: "Routing a harness to a different provider or setting token limits."
---
# Provider overrides

A provider override selects the endpoint and credentials used by one adapter. Set `CODEMUX_<AGENT>_PROVIDER_BASE_URL`, `CODEMUX_<AGENT>_PROVIDER_API_KEY`, and `CODEMUX_<AGENT>_PROVIDER_MODEL`, where AGENT is the uppercase codemux ID. The model can instead come from `--model` on adapters that support it; an effective model is required.

Keep the key in the environment, outside committed files and command arguments. Blank values count as unset. Partial overrides, unsupported adapters, malformed URLs/models, and unsupported limits fail before launch.

Qwen requires `CODEMUX_QWEN_PROVIDER_MODEL` even when `--model` is supplied.
The request model replaces that configured default for the launch; it does not
complete a partial Qwen override.

URLs must be absolute HTTP(S), without user/password credentials, fragments, braces, or embedded control and whitespace characters (URL parsing removes tabs and newlines silently, so a URL carrying one could name a different endpoint than the value supplied). Droid, OpenCode, and Pi reject interpolation braces in model names. Pi additionally refuses `$`, because the `models.json` file codemux writes for it expands `$VAR` and `${VAR}` templates from the environment. Other adapters apply the shared model validation without a brace restriction. Keys must be 1–4096 printable ASCII bytes without whitespace. Avoid secrets in URL queries: the actual endpoint receives the query, although recorded provider identities remove it. Identity is the base URL without its query, so two URLs that differ only in the query are one endpoint: session resume compares them as equal, and a codex session home is shared between them; the query is left out because it can carry a key.

## Delivery and wire formats

| Adapter | Required endpoint/protocol | Delivery | TUI |
| --- | --- | --- | --- |
| Claude | Anthropic Messages; base URL at host root | `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, selected model, and inline model-picker settings | Yes |
| Z.AI | Anthropic Messages; host root or gateway path | `CODEMUX_ZAI_PROVIDER_*` selects the same Claude transport and model-picker settings; replaces the fixed Z.AI gateway | Yes |
| Codex | OpenAI Responses; normally base URL includes `/v1` | Private CODEX_HOME/config.toml with an environment-key reference; no operator auth.json | Yes |
| OpenCode | OpenAI-compatible provider | Run: OPENCODE_CONFIG file; TUI: OPENCODE_CONFIG_CONTENT; both reference the key environment variable | Yes |
| Aider | OpenAI-compatible provider | OPENAI_API_BASE/OPENAI_API_KEY; litellm `openai/` model prefix; TUI output caps are refused | Yes |
| Kimi | Supported Kimi model endpoint | KIMI_MODEL_* environment group | Yes |
| Droid | BYOK provider | Private settings file with customModels entry and environment-key reference; the same settings file carries the TUI launch | Yes |
| Pi | OpenAI-compatible provider | Private PI_CODING_AGENT_DIR/models.json with environment-key reference | Yes |
| Goose | Built-in OpenAI provider | GOOSE_PROVIDER, OPENAI_HOST, OPENAI_BASE_PATH, OPENAI_API_KEY, GOOSE_MODEL | Yes |
| OpenHands | OpenAI-compatible provider | LLM_BASE_URL/LLM_API_KEY/LLM_MODEL through `--override-with-envs`; litellm prefix | Yes |
| Gemini | Gemini-compatible endpoint | GOOGLE_GEMINI_BASE_URL/GEMINI_API_KEY and selected model; output cap in private modelConfigs settings | Yes |
| Copilot | OpenAI-compatible endpoint | COPILOT_PROVIDER_* environment; private providers.json for a context cap | Yes |
| Qwen | OpenAI-compatible provider | OPENAI_BASE_URL/OPENAI_API_KEY/OPENAI_MODEL; the TUI launch injects the same group | Yes |
| Cline | OpenAI-compatible provider | Private `CLINE_PROVIDER_SETTINGS_PATH` file carries endpoint, key, model, maxTokens and contextWindow; required for `--hermetic` | Yes |

Antigravity and Cursor do not support this override group. Without an override, Z.AI uses its fixed gateway.

Cursor 2026.11.05 sends dashboard requests to the selected endpoint using its
saved account token, independently of the override API key. The live H2 probe
observed this on `DashboardService/GetMe`. Run, check, session, and TUI overrides
are refused with exit 64 before launch. `AGENT_CLI_CREDENTIAL_STORE=memory`
prevents saved-token reads, but API-key login still requires Cursor's token
exchange and native ConnectRPC model protocol. `--auth-token` bypasses that
exchange but does not change the model protocol. `--authless` and `--base-url`
require the separate `agent-cli-local` runtime. Storage isolation alone cannot
meet the provider override contract or the unchanged H2 probe.

No override set is not the same thing as the vendor's first-party endpoint. Without an override, codemux changes nothing about where a harness sends its traffic: a harness whose own configuration or ambient variables name another endpoint keeps using it. OpenHands is the recorded example — its credential variables are `LLM_BASE_URL`/`LLM_API_KEY`, environment sanitization keeps them when the operator exported them, and under `--model` codemux passes `--override-with-envs`, which makes OpenHands read that environment. Those variables are then the operator's own OpenHands configuration, not a codemux override; a codemux override, when set, replaces them.

The override survives supported hermetic modes because codemux explicitly supplies it. Session-capable adapters use the same delivery mechanisms for session spawns; Codex session homes persist for resume. TUI supports the listed environment mappings, and **Claude additionally receives inline `--settings` JSON**. It is not environment-only delivery.

## Claude details

Claude Code appends `/v1/messages` to the base URL itself, so codemux strips one trailing `/v1` from `CODEMUX_CLAUDE_PROVIDER_BASE_URL`: the OpenAI-style `http://host:port/v1` form every other override takes and the host root `http://host:port` both work. Any other path, such as a gateway's `/api/anthropic`, is kept as given. The endpoint must serve the Anthropic Messages API; a chat-completions endpoint alone is insufficient. Claude Code asks for 64000 output tokens by default; an endpoint whose context window is smaller (vLLM answers `max_completion_tokens=64000 cannot be greater than max_model_len`) needs `CODEMUX_CLAUDE_PROVIDER_MAX_OUTPUT_TOKENS` set below that window, which codemux passes as `CLAUDE_CODE_MAX_OUTPUT_TOKENS`. Claude Code 2.1.280's default prompt with its full tool set is at least 31,745 input tokens (measured live against vLLM, which then answers `This model's maximum context length is 32768 tokens`), so a 32k endpoint cannot host a full-tools run at any output cap; `--hermetic --tools none` fits (a few thousand tokens), and larger windows host the full set. Claude Code retries such 500s until the run's timeout, so an oversized prompt surfaces as `agent timed out`.

Codemux passes an inline `modelPicker` entry mapping the effective model to `behavesAs: "claude-sonnet-5"`. This supplies client-side catalog behavior without changing the model ID sent to the endpoint. The JSON rides argv and contains model settings, not the provider key. Run, TUI, and session all carry it. Retained Claude 2.1.280 evidence confirms that `--safe-mode` still honors this explicit settings argument. The same picker row rides zai (`-m glm-5.3`, the `clerk`/`worker`/`judge` tiers) whenever the model is not a binary catalog alias (`opus`, `sonnet`, `haiku`, `claude-*`); zai's fixed gateway and custom provider overrides use the same 2.1.280+ client-side catalog mapping.

When the override's MODEL variable is set, codemux pins Claude's haiku, small-fast, sonnet, and opus environment defaults to it. With only `--model`, those background defaults stay Claude's own. No [default model](configuration.md#default-models) applies to an override. Plain runs still load user settings, whose `env` entries can compete with endpoint settings. Hermetic safe mode suppresses operator settings, but managed settings remain.

The endpoint must accept Claude's actual request shape, including system-role messages used by the recorded 2.1.2xx client. The retained vLLM 0.12 shim rejected those messages even though it implemented Messages. API-name compatibility alone does not establish wire compatibility.

The override uses its own token and removes ambient Claude API/OAuth credentials. It neither copies operator credentials nor adds an operator secure-storage binding or native login grants. See [authentication](authentication.md).

## Codex details

The generated config selects `wire_api = "responses"` and an environment-key reference. The key is not written into config or argv. The private home does not load the operator's config, profiles, MCP configuration, or hooks from that config. A hermetic override retains the other hermetic restrictions while reading codemux's generated config.

`CODEMUX_CODEX_PROVIDER_MULTI_AGENT=off` writes `features.multi_agent = false`. This avoids grouped namespace tools on endpoints that cannot accept them and prevents Codex subagents. `on` is the default and writes no setting. Only `on`/`off` are accepted; a nonblank value requires an override.

`CODEMUX_CODEX_PROVIDER_STORE` is refused for any nonblank value. The recorded 0.159.3/0.160.1 clients have no supported storage config knob and already send `store: false`; codemux does not pretend to configure it. These observed wire details are version-specific, not guarantees about every future Codex.

## Token limits

Set positive integer values in `CODEMUX_<AGENT>_PROVIDER_MAX_OUTPUT_TOKENS` and/or `CODEMUX_<AGENT>_PROVIDER_MAX_CONTEXT_TOKENS`. A limit without an override is refused.

After trimming, limits accept decimal digits only and must be safe integers
from 1 through 9007199254740991. Signs, fractions, and exponent notation fail.

| Harness | Output limit | Context limit |
| --- | --- | --- |
| Claude | CLAUDE_CODE_MAX_OUTPUT_TOKENS | CLAUDE_CODE_MAX_CONTEXT_TOKENS for an uncataloged model |
| Z.AI | CLAUDE_CODE_MAX_OUTPUT_TOKENS | CLAUDE_CODE_MAX_CONTEXT_TOKENS for an uncataloged model |
| Codex | Refused | model_context_window |
| OpenCode | limit.output | limit.context; both limits required together |
| Aider | Private model settings `extra_params.max_tokens` on run; TUI refuses | Refused: `max_input_tokens` only asks whether to continue |
| Kimi | KIMI_MODEL_MAX_COMPLETION_TOKENS | KIMI_MODEL_MAX_CONTEXT_SIZE |
| Droid | maxOutputTokens | Refused |
| Pi | maxTokens | contextWindow |
| Goose | GOOSE_MAX_TOKENS | GOOSE_CONTEXT_LIMIT |
| OpenHands | Refused | Refused |
| Cursor | Refused | Refused |
| Qwen | QWEN_CODE_MAX_OUTPUT_TOKENS | Run: model.generationConfig.contextWindowSize in private settings; not applied in TUI |
| Gemini | generateContentConfig.maxOutputTokens in private run/TUI settings | Refused: native tokenLimit(model) table has no numeric override |
| Copilot | COPILOT_PROVIDER_MAX_OUTPUT_TOKENS or maxOutputTokens | Private providers.json maxContextWindowTokens on run and TUI |

These configure the harness's budget or context assumption. They do not guarantee that every endpoint accepts the requested size.

## Credential exposure

Generated files contain key references rather than literal keys for Codex, OpenCode, Droid, and Pi. Files/directories are private to the launch lifecycle, not a security boundary against other processes owned by the same user.

The harness receives the provider key in its environment. Whether tool subprocesses inherit it depends on that harness. OpenHands' recorded terminal implementations inherit `LLM_API_KEY`; codemux warns because a model-run command can read it. Use credentials scoped to the endpoint and revocable after an experiment.

Scode's environment scrub removes credential-shaped ambient names. Codemux exempts its injected names only when scrubbing is enabled through codemux's own options. A scrubbed launch relying on an injected credential requires `--keep-env` support, introduced in scode 0.6.0. See the [conditional requirement table](autonomy-and-sandboxing.md#conditional-scode-requirements).

Sources: [validation](../src/provider-override.ts), [Claude family](../src/claude-family.ts), [Codex config](../src/codex-provider.ts), [OpenCode config](../src/opencode-provider.ts), [Droid config](../src/droid-provider.ts), [Pi config](../src/pi-provider.ts), and the [adapters](../src/adapters/).
