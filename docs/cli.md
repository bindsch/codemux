---
read_when: "Checking a command, option, exit code, or output schema."
---
# CLI reference

Native login-store access is off by default. On macOS, opt in for sandboxed Claude or agy with `--sandbox-login-store` or user/global config `sandboxLoginStore: true`. With this grant, every process inside the sandbox can read Keychain items whose access list trusts `/usr/bin/security` without a dialog. This includes the harness's own login and refresh token, and tokens other tools stored through `security`, for example a GitHub CLI token. Every process can read and copy `login.keychain-db`, which is encrypted with the account login password, and attack it offline. It can also create, modify, or delete files in `Library/Keychains`. The optional `Library/Preferences/com.apple.security.plist` is read-only when it exists, so the sandbox cannot change the default keychain or search list through that preference file. This is not per-item Keychain isolation.

`--sandbox-no-login-store` or `sandboxNoLoginStore: true` overrides any opt-in. Without the grant, codemux omits native login-store access and Claude's plaintext credential, staged-file, and refresh-lock grants. A Keychain login cannot then be used inside this sandbox; native file login or refresh that needs these grants also stops working. A supported API key or provider override can supply authentication instead. `--sandbox-trust untrusted`, provider overrides, and Z.AI never receive native login-store grants, even with opt-in. Untrusted also disables networking and is refused for persistent sessions. With the grant, the harness can use and refresh its existing login in place: codemux does not read, copy, or change the macOS login and never runs `security`.

Every command accepts `-h, --help`. Root `-V, --version` reads the package
version. Options below are parsed by codemux; unknown options and missing
option arguments are parser errors (exit 1, or 64 for a missing `--label` or `--by`
argument). An option given on the command line with an empty value —
`--model ""`, typically an unset shell variable — is present, not absent:
it is refused with exit 64 instead of silently falling back to the option's
default. Environment variables and config files keep their own convention,
where a blank value means unset. On run, tui, check, and session every
request check runs before the harness and scode are looked up, so a usage
error exits 64 even when the harness is not installed. A passed-through
executable redirect (`OPENCODE_BIN_PATH`) whose value is not one trusted
absolute executable — existing, owned by the user or root, not group- or
world-writable, outside the working directory — is refused with exit 64,
because the OpenCode launcher execs exactly that value. There is no generic pass-through
for arbitrary harness flags.

## Shared launch options

`run`, `tui`, `check`, and `session` accept these options unless a row
says otherwise. Harness capabilities can impose additional restrictions;
see [harnesses](harnesses.md) and [session capabilities](sessions.md).

| Option | Default and meaning |
|---|---|
| `-a, --agent <agent>` | Configured default, initially `claude`; resume must select the recorded agent |
| `-m, --model <model>` | Unset; resolves aliases, otherwise adapter/harness default |
| `--auto <level>` | `read-only`; also `low`, `medium`, `high`. What each level allows on the web differs by harness: see [web fetch and search per level](autonomy-and-sandboxing.md#web-fetch-and-search-per-level) |
| `--effort <level>` | Unset; `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`; mapped only where supported. `none` uses the harness's native value where supported (for example, Codex `none` and Pi `off`); otherwise codemux omits effort configuration. Claude, Z.AI, and Gemini turn thinking off only on models where that is verified; on the rest they send no effort setting and print one warning line ([harnesses](harnesses.md)). This resolution applies to run, tui, check, and session |
| `-s, --sandbox` | Enabled; requires compatible scode |
| `--no-sandbox` | Disable scode; requires `--auto high` |
| `--sandbox-trust <level>` | Policy default; `trusted`, `standard`, `untrusted`; sandboxed sessions refuse `untrusted` |
| `--sandbox-strict` | Off; pass scode `--strict` on run, session, tui, and plain check. Requires sandboxing (exit 64 otherwise). Explicit strict overrides trusted's strict-off preset; untrusted still disables automatic harness grants and implies read-only, no network, and environment scrubbing. Sessions record strict and refuse a mismatch on resume; repeat the flag to resume a strict session. |
| `--sandbox-no-net` | Off; deny networking through scode |
| `--sandbox-provider-net` | Off; deny networking except the model provider, through codemux's filtering proxy. Requires `--sandbox` and scode 0.7.0+; cannot be combined with `--sandbox-no-net`. Accepted on run, session, tui, and check. See [provider-only network](autonomy-and-sandboxing.md#provider-only-network) |
| `--sandbox-login-store` | Off by default; user/global config `sandboxLoginStore: true` opts in. Accepted on run, session, tui, and check for every harness, including check canaries; no grant changes where the harness has no native login grant. Grants native login access only for eligible Claude/agy launches. The deny flag/config, untrusted trust, provider overrides, and Z.AI take precedence. Scode 0.6.8+ receives `--login-store` only when the grant is effective; otherwise `--no-login-store`. Older scode receives neither flag. An existing security preference file requires scode 0.6.7+ for read-only access; older versions refuse the opted-in launch. On session resume the recorded grant applies: a configured default never refuses, and resume cannot enable a grant absent from the original session (a typed flag on such a Claude or agy session is refused). Records written before 2.0.4 take the configured default or the typed flag. |
| `--sandbox-no-login-store` | Off as a flag; native login access is already denied by default. Accepted on run, session, tui, and check for every harness, including check canaries; no grant changes where the harness has no native login grant. This flag or `sandboxNoLoginStore: true` overrides any opt-in and omits native login-store and Claude staged/lock grants. Passes `--no-login-store` to scode 0.6.8+; older scode receives no such flag. A Claude or agy session recorded with it cannot drop the restriction on resume; for every other agent it changes no grant and a resume without it is accepted. |
| `--sandbox-scrub-env` | Off; request scode environment scrubbing |
| `--pass-env <names>` | Empty; comma-separated environment variable names, at most 64 |
| `--cwd <path>` | Current directory; must resolve to an accessible directory; check canaries manage their own directory |
| `--quota-ceiling <percent>` | Config `quota.minRemainingPercent`, initially 10; refuse the launch when a bounding usage window is below this percent remaining; 0–100 |
| `--no-quota-gate` | Skip the pre-launch usagemux quota check for this invocation |

Before anything spawns, `run`, `tui`, `check`, and `session` pass the
[quota gate](quota.md#quota-gate): one usagemux query about the
client the selected agent spends from (its own account, or the client named
by `quota.spendsFrom`), refusing at exit 64 when the primary usage window —
or a week-long tier window — is below the ceiling. An absent, untrusted,
slow, or stale usagemux warns and proceeds. A
validated provider override in force for the agent (with a base URL, on a
harness that carries overrides) routes the spend off the native account, so
the gate skips it and prints one stderr line instead.

`--sandbox-account <file>` and `--sandbox-account-id <id>` are available on
`run` and `tui`, not `session` or `check`. They append scode scratch-accounting
JSON with an optional correlation token. The file must be absolute. The ID
requires the file option and matches `[A-Za-z0-9._:-]{1,128}`.
`--sandbox-block <path>` (repeatable, absolute paths only) is available on
`run`, `tui`, `check`, and `session`; it passes extra scode `--block` paths
through to the sandbox, an operator-side extra on top of the blocks codemux
attaches itself under `--experiment-project-settings`. On `check` it
applies to the plain probe only. Block paths are canonicalized once
when the flags are parsed (symlinks dereferenced where they resolve, the
missing tail kept literal, then deduplicated and sorted), and that
canonical spelling is what every sandboxed child enforces and what a session
records, so a symlink retargeted later cannot change which tree a block
names. `--print-sandbox` is available on
`run`, `tui`, `check`, and `session`: it runs the version preflights (not
the quota gate: a print spends nothing), then prints the scode argv the
launch would exec and
exits 0 without starting the harness run or recording anything. On `session`,
`--print-sandbox` prints the long-lived child command or a representative
per-turn command for Aider, Cline, OpenCode, OpenHands, Copilot, Cursor, Droid, Gemini, Goose, Kimi, Pi, and Qwen. On `check`
it supports the plain probe only (hermetic, Agy isolation, and tools
canaries run several probes with no single scode argv); the version preflight is the harness's
`--version`; for the opted-in Cursor desktop entry (`CODEMUX_CURSOR_ENTRY=cursor`,
which the operator must pass through on purpose) that probe is `cursor agent
--version`, which can install or update `cursor-agent`, as its opt-in
documents. Each argument prints on its own line with
control characters escaped (a newline inside an argument, such as a
multi-line `-p` prompt, prints as `\n`), so one argument can never read as
several. Fresh private homes and generated files use representative paths
that need not exist. Preview preparation creates no directories or files,
changes no existing state, runs no stale-directory sweep, and registers no
cleanup hook. No credential is read or written, and no native login links are created. It
requires `--sandbox` and is refused (exit 64) together with
`--experiment-mcp`: the MCP relay is minted at start, so its argv cannot be
shown without starting it. The credential sandbox preparation
(`prepareSandbox`) is skipped, as is the per-run credential copy. Preview finalizers are no-ops;
resumed previews validate existing private homes and their parents, including Codex provider homes, without modifying them.
Preview and credential-preflight grants never enter a later real launch's policy. Generated
paths stand in for launch-time names; the remaining argv follows the real
launch's flags and output mode, including effort settings in `--keep-env`.
After validation, sandbox policy/accounting options with `--no-sandbox` are
warned about and ignored. See
[policy details](autonomy-and-sandboxing.md).

`--enable-playwright-mcp` is available on `run`, `tui`, and `session`.
On `run` it requires Agy, Aider, Claude, Cline, Codex, Copilot, Cursor, Droid, Gemini, Goose, Kimi, OpenCode, OpenHands, Pi, Qwen, or Z.AI and sandboxing. Sessions support the same sixteen agents. Aider has no MCP client: codemux starts the server itself under scode, runs the model's browser calls in a [tool loop](provider-overrides.md#tool-loop-for-aider), and needs a provider override. The Aider TUI starts no tool loop and refuses the option. Copilot, Cline and Droid sessions require `--auto medium` or `high`, and so do Cline and Droid runs; a Goose run refuses `--auto low`; Cursor runs and sessions require `--auto high`, OpenCode sessions accept any level, and every other session requires `--auto low`.
It is incompatible with `--hermetic` and `--tools none`; a session refuses it
under `--hermetic`, with or without `--experiment-project-settings`, the same
way. OpenHands and Droid are the exceptions: each requires `--hermetic` on `run` and `session`. OpenHands reads MCP servers only from its persistence directory, Droid only from its brand home and the project, and only a hermetic launch owns a private one. Droid gets the server as `mcp.json` in the private brand home and its tools through `--add-tools MCP:playwright`; Droid's own impact table sets the autonomy each browser tool needs (`browser_navigate` needs `--auto medium`). Agy carries the server in the launch's private home: a private `mcp_config.json` holds it beside the operator's own servers, and a private `settings.json` adds the rule `mcp(playwright/*)` to the operator's rules, with deny rules for the code-execution tools below `medium` (next paragraph). Cursor has no server flag: the launch writes the server into a private file under `~/.cursor/.codemux`, names it with `CURSOR_PRIVATE_INFERENCE_CONFIG`, and passes `--approve-mcps`; the file is removed when the run or the session turn ends, and the account's `mcp.json` is not written. Below `--auto high` a headless Cursor launch rejects the tool call itself, so the option is refused there. It is also refused when a machine-wide `private-inference.toml` exists (Cursor then ignores the variable) or when the operator's or the project's `mcp.json` already defines a server named `playwright`. `--approve-mcps` approves every MCP server of the process, not only this one, so the option is also refused while the operator's `~/.cursor/mcp.json` or the project's `.cursor/mcp.json` defines any server, or cannot be read: move that file aside for the launch. The project's file is checked in the working directory and in the nearest directory above it that holds `.git`, which is where Cursor reads it. The Agy, Cursor, Droid, and OpenHands TUIs refuse the option. The locally installed
`playwright-mcp`, resolved through the adapter-built child environment's PATH
(the same source every other launch binary resolves by), must pass executable trust checks, revalidated immediately
before the spawn; codemux cannot control the moment Claude starts the server
after that, so a swap in the later window is the sandbox's to contain. Codemux does not download
it or execute an unpinned package. See [authentication and integrations](authentication.md).

On Claude and Z.AI the browser is usable under the sandbox. A headless `run` allows the server's tools (the `mcp__playwright` rule) at every `--auto` level, with one exception: `read-only` and `low`, which grant no shell, deny the tools that run caller-supplied code in the server's own process (every tool named `browser_run_code*`; the rule is by name prefix and is stated for every agent below). `medium` and `high` grant Bash and allow them. On these two agents `--no-web` cannot be combined with the option on `run` (exit 64; the other agents that take `--no-web` still accept the pair): the browser fetches the pages `--no-web` is there to deny. A TUI asks the person and a session asks the caller about the tools the server offers at the launch's level. The server starts with `--isolated`, so the browser profile is kept in memory and discarded when the server exits, and with `--no-sandbox`, because Chromium's own sandbox cannot nest inside scode's; scode stays the boundary. `run` and `session` add `--headless`; `tui` keeps the browser window. The sandbox additionally allows two directories. The first is a private socket directory, `/tmp/cmx-pw-<random>` with mode 0700, which codemux creates for the launch, passes to the server as `PWTEST_SOCKETS_DIR`, and removes when the launch ends; the server's registry of running browsers, by default `ms-playwright/b` in the platform cache directory, is moved into it (`PWTEST_SERVER_REGISTRY`). The second is the Playwright browser install directory, read-only at every trust level, when it exists. It holds the browser executables that Playwright runs outside the sandbox at other times, so the sandbox never gets write access to it; this needs scode 0.6.7 or newer, and an older scode refuses the launch. The directory is `PLAYWRIGHT_BROWSERS_PATH` when the child environment carries a value (`--pass-env PLAYWRIGHT_BROWSERS_PATH`), which must be an absolute path (a relative value, Playwright's `0` included, is refused with exit 64, and so is a relative `XDG_CACHE_HOME` on Linux when `PLAYWRIGHT_BROWSERS_PATH` is unset), else `~/Library/Caches/ms-playwright` on macOS and `$XDG_CACHE_HOME/ms-playwright` or `~/.cache/ms-playwright` on Linux. Whatever its source, the browser directory is judged by where it really points, links resolved: it is refused with exit 64 when it contains the home directory, when it overlaps one of scode's default-blocked paths such as `~/.ssh` (the standard cache location above is the one exception, although `~/Library` is blocked by default), or when it overlaps a path this launch blocks itself. A `--sandbox-block` that overlaps either directory is refused with exit 64. `--print-sandbox` names the socket directory and creates nothing. Codemux does not install browsers. The other agents attach the server without these arguments and grants.

One rule for the code-execution tools holds on every agent and on `run`, `tui` and `session`. The server's `browser_run_code*` tools run caller-supplied code in the server's own process, which is a shell by another name, and `read-only` and `low` grant no shell. At `read-only` and `low` the server is attached without those tools; at `medium` and `high` it is attached with them. A launch that states no level counts as `read-only`. No agent refuses the option for the lack of a per-tool setting.

Below `medium` the server command codemux hands the harness is codemux's own MCP tool filter with the Playwright server as its child. The filter is a stdio MCP server that forwards every message both ways, with two exceptions: it removes every tool named `browser_run_code*` from each `tools/list` page, and it answers a `tools/call` of such a tool with a JSON-RPC error (`-32602`, "Unknown tool") without forwarding it. It matches the name prefix and the two exact names `browser_run_code_unsafe` and `browser_run_code`, so a code-execution tool that a later Playwright release names differently under that prefix is covered on every agent. Every message is parsed and written again from the parsed value, so the server reads what the filter judged. A client line that is not JSON gets a parse error and is not forwarded. A server line that is not JSON, or a message above 32 MiB, ends the filter with exit 1, and the harness then has no Playwright server. The filter runs under the runtime codemux runs under, by absolute path, with no `.env` file and the package's own empty `bunfig`, so the working directory cannot add a preload. The harness starts it inside its sandbox, and the server keeps the sandbox, environment and working directory it had. Where the sandbox hides the filter's five files (the runtime's executable, the empty `bunfig`, and three source files of the codemux package), which is under `--sandbox-strict` and, on Linux, for an install outside HOME, the project and the system roots, the scode argv grants exactly those files read-only. That needs scode 0.6.7 or newer; with an older scode, or under `--sandbox-trust untrusted`, the filter cannot start there and the launch has no browser.

The agents that have a per-tool control of their own keep it below `medium` as a second layer:

| Agent | Second layer at `read-only` and `low` |
| --- | --- |
| Claude, Z.AI | `--disallowedTools` (or the settings deny) for `mcp__playwright__browser_run_code*` |
| Aider | codemux's tool loop does not offer the tools |
| Agy | deny rules `mcp(playwright/browser_run_code*)` and the two exact names, beside the allow rule |
| Pi | the generated extension does not register the tools |
| Codex | `-c mcp_servers.playwright.disabled_tools=[...]` |
| Gemini, Qwen | `excludeTools` on the server entry |
| Copilot | `--deny-tool playwright(<tool>)` for each name |
| Kimi | `disabledTools` on the server entry of the private `mcp.json` |
| OpenCode | the permission rule `playwright_browser_run_code*: deny` |
| OpenHands | `tools: {<tool>: {enabled: false}}` on the server entry of the private `mcp.json` |
| Cline, Cursor, Droid, Goose | none: the filter is the only layer |

An OpenCode operator rule for a single agent that matches the tool is applied after codemux's permission rule and wins, as for `--tools none`; the filter still removes the tool. Other rules decide which levels a launch accepts at all, and they are not about the code-execution tools: a Cursor run or session needs `--auto high` (a headless Cursor launch rejects every MCP tool call that needs an approval), a session accepts only the levels listed in [sessions](sessions.md), and a harness may itself withhold or refuse browser tools at a level (headless Gemini offers no MCP tool below its auto-approve modes, Goose calls no tool at `read-only`, and Droid's impact table refuses a browser call at `low`). The Qwen TUI accepts the option and attaches no server. For Aider, the server's inventory must hold `browser_navigate`: a server that answers `tools/list` with a malformed result, or without that tool, fails the run instead of running it without a browser.

## run

```sh
codemux run -a claude -p "Reply with OK."
codemux run -a codex -f prompt.md --result-json
printf 'Reply with OK.\n' | codemux run -a claude -f -
```

| Option | Default and meaning |
|---|---|
| `-p, --prompt <prompt>` | Inline prompt; exactly one of prompt/file is required |
| `-f, --file <path>` | UTF-8 file; `-` reads piped stdin, never a terminal |
| `--timeout <seconds>` | 1800; each of stdin collection and subprocess execution gets a separate budget; time spent waiting for a [run slot](configuration.md#run-slots) counts against the execution budget |
| `--hermetic` | Off; suppress supported automatic customization loading |
| `--tools <selection>` | `default`; `none` has harness-specific residual capabilities |
| `--experiment-project-settings` | Off; run `claude`/`zai` in a private per-run Claude config directory with `--setting-sources project,local`, `opencode` without `OPENCODE_DISABLE_PROJECT_CONFIG` and `--pure`, `copilot` under a private `COPILOT_HOME` that reads only the repository's `.github/copilot` settings, or `gemini` under a private `GEMINI_CLI_HOME` that reads only workspace settings, or `openhands` under a private persistence dir whose run keeps the working directory's own `.openhands` hooks, or `codex` under a private per-run CODEX_HOME whose config.toml marks the project root trusted so the repository's own `.codex` config layers, skills, and `AGENTS.md` load, or `kimi` in a hermetic run that keeps the repository's own `.kimi-code` instructions, skills, agents, and MCP servers, or `cline` in a hermetic run whose private HOME and config leave native project discovery (rules, skills, hooks) on, with `--cwd` at the fixture repository root, so a fixture repository's own permission rules and plugins apply without the operator's user-level customizations. Requires `--hermetic` and scode; `--auto low` on `claude`/`zai`, `--auto low` or `high` on `opencode`, `copilot`, and `gemini`; `--auto low` on `openhands`, `codex`, `kimi`, and `cline`. Refused when any ancestor of the working directory carries a project memory file (`claude`/`zai`: `CLAUDE.md`, `CLAUDE.local.md`, `.claude/CLAUDE.md`, `.claude/rules`; `opencode`: `opencode.json`, `opencode.jsonc`, `.opencode`, `AGENTS.md`, `CLAUDE.md`, `CONTEXT.md`; `copilot`: `.github`, `.claude`, `.mcp.json`, `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`; `gemini`: `GEMINI.md`, `.gemini`, `.agents/skills`) — a home directory normally does. See [isolation](isolation.md) Also `droid`, `goose`, `agy`, `pi`, and `qwen` in their hermetic private home with the clean-directory rule lifted for the working directory itself (Pi with `--approve` and without `--no-context-files`; Qwen without `--safe-mode`, from a private Qwen home that takes no operator settings); these refuse a working directory below any directory that carries their project names. On `cursor`, with `--auto low` and `--cwd` at the Cursor project root (below no directory that holds `.cursor`, `AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md`, `.cursorrules`, `.claude`, `.codex`, `.grok`, `.agents`, or `.mcp.json`), the private HOME keeps the operator's files out and the project's own files load, so the `permissions.allow` and `permissions.deny` lists of the project's `.cursor/cli.json` decide each tool call; the project's hooks, servers, agents, and plugins stay refused. On `aider`, codemux reads the working directory's `.aider.conf.yml` itself and passes only `read`, `lint-cmd`, `test-cmd`, `auto-lint`, `auto-test`, and `chat-language` as flags; every other key, the project's `.env`, and its model files are left out and named on stderr. On every harness, when the launch carries a provider key (a provider override's key, or a key or token variable codemux passes through; always on `zai` and `aider`), project settings that run commands the repository chooses (hooks, MCP servers, plugins, extensions, Aider's `lint-cmd` and `test-cmd`) are accepted only on a provider-override `run` or `check` that can reach 127.0.0.1, where the provider meter holds the key and the harness gets a stand-in; any other such launch (a session, a key variable without an override, a sandbox without network) refuses them with exit 64, naming the file and its keys, and refuses `.gemini/.env` on `agy` and `gemini`. A harness on its own login with no key variable set loads its project hooks and commands as it natively does, on runs and sessions. [Isolation](isolation.md#experiment-project-settings) lists the files and keys per harness. |
| `--no-web` | Off; Claude-family runs deny `WebSearch` and `WebFetch` at every autonomy level. Aider disables URL discovery with `--no-detect-urls`; slash-command prompts are refused before launch. OpenCode selects a fresh agent that denies webfetch, websearch, and delegation. Copilot excludes web_fetch/web_search and denies the GitHub MCP web_search tool. Gemini denies google_web_search/web_fetch through a private policy. Pi accepts the flag because its built-in registry has no web tools. Kimi denies WebSearch and FetchURL in a private config while preserving existing restrictions and customization. Cline disables fetch_web_content and web_search in private settings. Codex passes `-c web_search="disabled"`. Cursor passes `--exclude-tools web_search_tool_call,web_fetch_tool_call`, Droid `--remove-tools WebSearch,FetchUrl`, and Qwen `--exclude-tools web_search,web_fetch`. OpenHands accepts the flag because its CLI mode has no web tools, and Goose because its default extensions declare none. Goose's skills extension lists a bundled web-search skill in the system prompt, and Goose has no switch for one skill, so `--no-web` turns the whole skills extension off: the run has no `load_skill` tool and no skill list, the operator's own skills included. The carrier is a configuration layer, `.codemux/no-skills.yaml` in the Goose configuration directory, named in `GOOSE_ADDITIONAL_CONFIG_FILES` after any layers the operator set. A `--hermetic` run names only codemux's layer: the operator's layers can add extensions. Shell networking is governed by the sandbox network options. Agy requires `--sandbox` and starts a custom main agent, planted in the private home, whose tool list leaves out `search_web`; the subagent tools and `swarm` are left out with it, because a subagent declares `search_web` itself. |
| `--experiment-mcp <spec.json>` | Unset; experiment MCP server for `claude`, `zai`, `codex`, `kimi`, `opencode`, `copilot`, `gemini`, `goose`, `pi`, `qwen`, `cline`, `agy`, `droid`, `openhands`, `aider`, or `cursor`; requires hermetic mode, tools none, and read-only scode; `aider`, `droid`, `goose`, and `openhands` also require a provider override; `codex`, `kimi`, `gemini`, `agy`, `droid`, and `openhands` require explicit spec opt-ins for their model-bound result headers and schema additions |
| `--label <KEY=VALUE>` | Repeatable; metadata stored with the run; otherwise read `CODEMUX_LABELS` |
| `--result-json` | Off; structured result with harness-specific normalization |
| `--events-out <path>` | Off; saves the run's event stream while it goes: normalized events to `<path>`, the harness's own lines to `<path>.native`; under the sandbox it requires `--sandbox-strict` or `--sandbox-trust untrusted` ([events-out.md](events-out.md)) |
| `--max-budget-usd <amount>` | Unset; a spend threshold for the run, a positive decimal with at most ten integer digits and two fraction digits (`2.5`, `0.75`), so the amount reaches the harness exactly as written. Claude, Z.AI, Pi, Codex, OpenCode, Antigravity, Cursor, Aider, Cline, Copilot, Droid, Goose, Gemini, Kimi, OpenHands, and Qwen only. Codex and OpenCode keep it through codemux's provider meter on `run` and `check`, on their own login ([provider meter](provider-overrides.md#provider-meter)). Antigravity, Aider, Cline, Copilot, Droid, Goose, Gemini, Kimi, OpenHands, and Qwen keep it through the same meter on a provider-override `run` or `check`. Without an override Aider, Cline, Copilot, Droid, Goose, Gemini, OpenHands, and Qwen refuse the flag before launch (Kimi keeps it there from its own session record, at a stated or list price, and refuses it without a price), with one exception: Aider, Goose, and OpenHands keep it without an override where their own configuration names an endpoint the meter can read, and the meter then runs in front of that endpoint. Gemini keeps it on an API-key login too, on run, with the meter in front of the endpoint that login uses; on a Google account login it refuses the flag ([results and usage](results-and-usage.md)). Droid keeps it on a model of its own `customModels` list too, on `run` and `check`, with the meter in front of the endpoint the entry names; on a Factory model it refuses the flag ([results and usage](results-and-usage.md)). Antigravity keeps it on its own login too, on `run` and `check`: codemux prices Antigravity's own record of each model request at list prices during the run and stops the run once the sum reaches the limit, between model requests ([results and usage](results-and-usage.md#the-spend-limit-on-antigravitys-own-login)). Codex and OpenCode refuse it too when their own configuration selects a route codemux cannot read. Claude and Z.AI use Claude Code's own `--max-budget-usd` flag, which upstream applies to headless runs. The threshold is soft: Claude Code compares its own client-side estimate of the spend against it and stops the run once the estimate passes it, so the final cost can exceed the amount, and the estimate uses Anthropic's prices, which for a Z.AI run or a provider override are not the provider's billing. Pi enforces a soft cap on its verified native USD estimates through a private extension ([harnesses](harnesses.md)). The meter charges each model response and refuses requests past the limit. Cursor keeps the flag on `run` and `check` without a meter: codemux reads the token count Cursor's chat record holds for each model request during the run, prices it at list prices and stops the run once the estimate reaches the limit, between model requests; a model without a list price is refused ([results and usage](results-and-usage.md#the-spend-limit-on-cursor)) |

Claude and Z.AI headless `--auto medium` runs use `--permission-mode acceptEdits`
with `--allowedTools Edit(//<launch dir>/**) Bash WebSearch WebFetch`. Shell
commands run inside the required scode sandbox. Persistent sessions retain
their per-tool ceiling callback and receive no medium `Bash` grant. Gemini
medium uses `--approval-mode yolo`. Qwen medium keeps `--approval-mode auto`,
which can approve shell commands headless after classifier review. Every
harness requires scode at medium. See
[medium shell execution](autonomy-and-sandboxing.md#medium-shell-execution)
for native mappings.

Timeouts must be finite and greater than zero, at most 86400 seconds.
Fractional seconds are accepted and rounded up to milliseconds. The timeout
is not an end-to-end wall-clock cap: input collection, execution, setup, and
shutdown are distinct phases.

The answer is every assistant message after the prompt, in order, not only
the final one; `--result-json` adds `codemux.final_message` and
`codemux.truncated` (see [complete answer](results-and-usage.md#complete-answer)).

Every agent must return a non-whitespace answer. A zero-exit run with an
empty or whitespace-only normalized answer exits 1 and reports
`Error: <agent> exited 0 with an empty answer` on stderr. With
`--result-json`, its envelope records `codemux.empty_answer: true` and
`codemux.finish: "empty-answer"`. The call ledger records
`finish: "empty-answer"` too. There is no opt-out.

When a budgeted run passes its spend threshold, Claude Code stops on its
own error result and the result-envelope path fails the run on it; see
[results](results-and-usage.md#run-results). The threshold is an estimate
compared on the client, not a billing limit: a run can cost more than the
amount before it stops.

See [isolation](isolation.md), [experiment MCP](experiment-mcp.md), and
[results](results-and-usage.md) for these contracts.

Kimi supports both `--hermetic` and `--result-json`. A sandboxed hermetic run hides project instruction and configuration paths from Kimi; without the sandbox the run rejects them. Both reject `--pass-env KIMI_CODE_HOME`. Result-json returns assistant text, parsed stream events, the native session ID, and wire-log usage. See [isolation](isolation.md) and [results](results-and-usage.md).

### Labels

Use labels to identify a workflow or step in the call ledger and
`--result-json` output:

```sh
codemux run -a codex -f prompt.md --label wf=review --label step=scan
```

Each key must match `^[a-z][a-z0-9_.-]{0,63}$`. A value may be empty or
contain `=`, but must fit in 256 UTF-8 bytes and contain no characters in
U+0000–U+001F or U+007F–U+009F. Missing `=`, empty keys, duplicate keys, and other
invalid labels fail with exit 64.

With no `--label` flags, `run` reads comma-separated pairs from
`CODEMUX_LABELS`, such as `CODEMUX_LABELS='wf=review,step=scan'`. Any
`--label` flag ignores that variable entirely. A wrapper can set the variable
to label nested `codemux run` calls. Use flags for values containing commas.
`check` accepts repeatable `--label` flags and records them on every probe's ledger record. `session` and `tui` do not accept labels.

Labels are stored as plain text under the state directory or the configured
ledger path. Never put prompt text, secrets, or anything the ledger should
not retain in a label. See [the ledger fields](results-and-usage.md#call-ledger).

### Prompt input

Prompts must be nonblank, contain no NUL, and have at most 16 MiB of UTF-8.
File/stdin decoding rejects invalid UTF-8. Two carriers put the prompt in argv,
including when codemux reads the input from a file or stdin. The legacy Qwen
binary imposes a 32 KiB limit there. Kimi sends a prompt read from a file or
stdin over `kimi acp` on stdin at any size, uses argv for a `-p` prompt of at
most 32 KiB, and sends a larger one over `kimi acp` on stdin, so a Kimi run has no
32 KiB limit, experiment runs (`--experiment-mcp`,
`--experiment-project-settings`) included. An argv prompt is visible to process
inspection. This applies to an inline `-p` prompt of at most 32 KiB on Kimi, and the legacy
`qwen-coder` fallback. Agy, Aider, Claude, Z.AI, Cline, Codex, Copilot, Cursor, Droid,
Gemini, Goose, Kimi (for a prompt from a file or stdin), OpenCode, OpenHands, Pi, and current Qwen use stdin or private files for prompt text.
Aider uses a private `--message-file`; its stdin remains a stream of negative confirmation answers. OpenHands uses a private task file.
When an adapter needs no stdin input, the child starts with closed stdin (`/dev/null`). This includes Kimi's argv prompt carrier (a `-p` prompt of at most 32 KiB, and an experiment run's prompt). Adapters that consume a prompt stream, exchange protocol messages, or answer confirmations retain their stdin pipe.
An inline `-p` always exposes the prompt in
codemux's own process arguments.

Agy sends stream-json prompt frames on stdin; file/stdin input keeps the prompt out of the harness's argv. Aider rejects prompts that invoke its command
language. Kimi refuses the word-bounded `/goal` command name and `!` shell-line
shapes as codemux policy. Other slash-leading paths remain model text.
Upstream Kimi 0.31.1 does not execute `!` as a headless shell command.
Use the [session reference](session-protocol.md) for session-specific input bounds.

## tui

`codemux tui -a claude` inherits the terminal and defaults to `read-only`.
Its full option set is the shared launch table, accounting options, and
Playwright option above. It has no prompt/file, timeout, result-JSON, hermetic,
tool-selection, or experiment-MCP option.

`--max-budget-usd` on `tui` is a spend limit for the whole TUI launch, kept by
codemux's [provider meter](provider-overrides.md#provider-meter), which stays
open until the TUI exits. Codex and OpenCode take it on their own login and on
a provider override. Antigravity, Aider, Cline, Copilot, Droid, Goose, Gemini,
Kimi, OpenHands, and Qwen take it on a provider override whose model has
a price (stated, or in codemux's table); on their own login `codemux tui`
refuses it (exit 64), except Aider, Goose, and OpenHands where their own
configuration names the endpoint, as on a run
([provider overrides](provider-overrides.md#provider-meter)). Claude, Z.AI,
Pi, and Cursor, whose own limit belongs to a headless run, have a carrier
each. Claude Code on its own login is kept from its conversation records:
codemux prices each recorded request at its list price and stops the TUI once
the sum reaches the limit (exit 143). The request that crosses the limit is
already paid, and the figure is a list-price estimate, not the provider's
bill. Claude Code on a provider override, and Z.AI, are kept by the meter, in
front of the override's endpoint or of Z.AI's own. A Z.AI launch on its own
key needs the model's price (`CODEMUX_ZAI_PROVIDER_INPUT_USD_PER_MTOK` and
`CODEMUX_ZAI_PROVIDER_OUTPUT_USD_PER_MTOK`). Cursor is kept from its chat
records, as Claude Code is from its conversation records: codemux prices the
requests recorded for chats started in the launch's directory, at the list
price of the model the Cursor id names, and stops the TUI at the limit (exit
143); name a model with a list price. Pi's budget extension has no live
proof yet, so `tui` refuses the flag there (exit 64) unless codemux's
environment sets `CODEMUX_TRY_UNPROVEN=1`. The same variable lets a Droid TUI
launch keep a provider-override context limit. With the meter the
rule at the limit is the same on every harness. The meter charges each model
response when it ends. The response that takes the total to the limit is
delivered in full, so the total can pass the limit by that one response. No
model request is sent after it: the meter answers each with an error, which
the TUI shows in its own way, and the launch has to be restarted with a new
limit to go on. A model request that ends without readable usage, for example
one interrupted in the TUI, cannot be priced; the limit cannot be kept past
it, so the meter stops the same way. When the TUI exits codemux prints one
line on stderr with the number of model requests and the spend, and the reason
for a stop. `codemux check --tui --max-budget-usd <amount>` probes such a
launch.

OpenCode effort requires an explicit provider/model selector or a provider override model. Its private variant state is removed after the TUI exits; print-only mode creates no state.

Signals end a tui run the way the exit-code table promises. After SIGTERM or
SIGHUP the exit is 143 whatever the child itself exited with, so a harness
that answers the forwarded SIGTERM with 0 still reads as terminated, not as
success. SIGINT is never forwarded: a terminal Ctrl-C reaches the foreground
child through the shared process group on its own, and a second interrupt
makes several harnesses quit. A SIGINT sent to codemux alone (`kill -INT` on
its pid) therefore does not stop the child; stop a tui from outside with
SIGTERM or SIGHUP. Three SIGINTs within a second still force the child's
SIGTERM-then-SIGKILL termination. Interactive children are tracked without
their own process group, so termination remembers their descendants through
a read of the process table; when the table cannot be read (`ps` missing or
timing out), the degraded mode reaches only the immediate child, and a
descendant may survive the signal. A launch with `--max-budget-usd` kept from
the harness's records does not rely on that read: codemux samples the child's
tree every 2 s while the launch lives, and the stop at the limit signals the
child and its process group at once. A descendant of the last sample that is
outside that group is signaled only after a read of that one process shows
the start time the sample recorded, so a process id reused since the sample
gets no signal. A descendant started since that sample, and one whose start
time could not be read in time, is found by one read of the whole table made
after the signal.

Cursor runs, sessions, and the TUI carry the level in the model id: Cursor lists one id per
tier, so `--model grok-4.7 --effort low` passes `grok-4.7-low`. The levels are
`none`, `low`, `medium`, `high`, `xhigh`, and `max`. `none` passes the id ending in `-none`
on the families that list one (`gpt-6-sol`, `gpt-5.6-sol`, `gpt-5.5`); on every other
model codemux sends no effort setting and prints one warning line. Any other level needs `--model` with a
model family: no model, `auto`, an id that already names a tier, and bracket
parameters are refused (exit 64). A tier the account does not list for that
family ends the run with Cursor's own list of model ids. Gemini and
OpenHands carry a level in a private settings file that lives until the TUI exits, the carrier their runs use. On every harness
tui resolves effort exactly as run does, so a value outside the
adapter's set refuses with exit 64 instead of a warning. Provider overrides can
use both environment and argv configuration: Claude also receives inline
`--settings` for its model picker. See [provider overrides](provider-overrides.md).

## check

`check` makes real model requests, uses credentials, and consumes quota.
The default prompt asks for OK. A failed check can still consume quota.
Hermetic checks compare planted customization channels with a positive control;
they do not prove that every possible customization channel is absent.

| Option | Default and meaning |
|---|---|
| `--timeout <seconds>` | 60 per probe; same positive/86400 bound and rounding as run |
| `--hermetic` | Off; paired checks plant the harness's own instruction channel in managed scratch space and require a positive control, with the same working directory and tool selection. Copilot's control drops only `--no-custom-instructions`; Qwen keeps `--safe-mode` on both requests, and its control names the planted `QWEN.md` in `QWEN_SYSTEM_MD`; with `--session` it refuses with exit 64. Incompatible with `--cwd`; see [verification](isolation.md#verification) |
| `--session` | Off; with `--hermetic`, runs the session canary: hermetic start, plain control, and hermetic resume with `--final`. Every session agent also runs caller-home start and resume with `--harness-home`, for five sessions total. The check passes the quota gate once, and its sessions run without it; Cline, Copilot, Goose, and OpenHands need their `CODEMUX_<AGENT>_PROVIDER_*` override for that arm. Cline's operator rules are planted in a scratch HOME (`.agents/AGENTS.md`), because its hermetic launch refuses instruction files in the cwd. Claude and Z.AI sessions load the user setting source only, so their code word also sits in a scratch operator `CLAUDE_CONFIG_DIR` (its `CLAUDE.md`) that the hermetic start, control, and hermetic resume receive through `--pass-env CLAUDE_CONFIG_DIR`: the control reads it, and the hermetic sessions must swap it for their private home. A `--pass-env` name the canary itself sets or clears in any of its sessions is refused with exit 64, because the check would replace it: `HOME` and every config redirect and inline config variable the caller-home arm clears (such as `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `KIMI_CODE_HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_CONTENT`, and `CLINE_*_SETTINGS_PATH`) for every agent, `ZAI_API_KEY` for zai, and every name `session --harness-home` refuses for the agent (see below). Hermetic turns exclude the operator marker; the control reveals it. Caller-home turns load a planted private skill, exclude operator instructions, retain the same home, and preserve it after `--final`. Agents with a session driver and hermetic support only; spends real quota |
| `--tools <selection>` | `default` or `none`, subject to harness restrictions |
| `--experiment-mcp <spec.json>` | Extend the `claude`, `zai`, `codex`, `kimi`, `opencode`, `copilot`, `gemini`, `goose`, `pi`, `qwen`, `cline`, `agy`, `droid`, `openhands`, `aider`, or `cursor` hermetic canary with an experiment MCP server; Qwen's control explicitly loads the planted instruction file while retaining safe mode; `agy` adds an `EXPERIMENT` pair to its own canary checks; paired checks are unsupported on every other agent |
| `--agy-isolation-probe <mode>` | Diagnostic mode: `login`, `hermetic`, `control`, `tools`, `tools-control` |
| `--tui` | Off; probes the interactive launch instead of a headless run. See [the TUI probe](#the-tui-probe). Cannot be combined with `--hermetic`, `--session`, `--tools`, `--experiment-mcp`, `--agy-isolation-probe`, `--print-sandbox`, or `--label` (exit 64). |

Shared launch options apply, except accounting and Playwright. Paired or
multiple probes each receive the requested timeout, so aggregate runtime can
exceed it. Controls can fail or be inconclusive; see [testing](TESTING.md).

`check --hermetic --session` starts each of its sessions as a `codemux session`
child and stops a child that is still running after `--timeout`, plus the
probes that child runs before its own `--timeout` starts, plus a 30 s grace.
The probes are:

- the harness version probe with its one retry (30 s, then 90 s; 5 s and 15 s
  on Cursor; none on Gemini, Goose, Pi and Qwen, which have no version
  contract);
- the scode probes of a sandboxed launch, 420 s: three `scode --version`
  probes (30 s, and 90 s more when the first try timed out) and two
  `scode --help` probes of 30 s;
- the usage query of the quota gate, 68 s: `quota.timeoutSeconds` (60 s by
  default; a longer configured value counts instead), 5 s of grace and 3 s to
  stop usagemux. On macOS the stop can take 18 s more, 86 s in all;
- on Aider and OpenHands, the litellm helper that names the endpoint, 60 s.

With the default `--timeout` of 60 and the default quota timeout that is 698 s
per session (716 s on macOS), 598 s (616 s) on Cursor, 578 s (596 s) on Gemini,
Goose, Pi and Qwen, and 758 s (776 s) on Aider and OpenHands. At background
priority the probes and the grace are four times as long. A child stopped at
this deadline is a failed check (exit 1); a child that exits 75 within it,
because its version probe timed out twice, makes the check exit 75.

### The TUI probe

`codemux check --tui` starts `codemux tui` with the same agent, model, autonomy, effort, sandbox, `--pass-env`, `--cwd`, and quota options on a pseudo-terminal of 120 by 40 characters, so the sandbox and the harness command are the ones an operator's own `codemux tui` gets. No one types into the harness by hand, and codemux reads no harness file.

The probe waits until an interface has taken over the terminal and then stayed quiet for 2.5 seconds (or for a third of the timeout, at most 45 seconds, when it never goes quiet), types one prompt, and presses Enter. The prompt asks for a random lowercase word converted to uppercase. The terminal echoes the prompt as typed, in lowercase, so only the model's reply can contain the uppercase word. Enter is pressed again, at most twice, when no answer has come after 20 seconds. On a pass the check prints `TUI <agent>: OK` and exits 0. Otherwise it prints the reason and the last 30 lines of the screen, with escape sequences removed, and exits 1, or with the TUI command's own exit code when that command ended by itself with a failure (a refused request exits 64).

`--timeout` bounds the whole probe, startup included; the default of 60 seconds is short for a harness that starts slowly, so pass a larger value on a loaded machine. The probe then ends the TUI: Ctrl-C twice, Ctrl-D, a hangup of the terminal, then SIGTERM and SIGKILL.

A harness can ask whether the working directory is trusted before it accepts a prompt, and the probe answers yes. Some harnesses store that answer for good (Claude Code and Gemini do). Without `--cwd` the probe therefore runs in a new empty directory of its own, which it removes afterwards, so the stored trust names a directory nothing will run in. With `--cwd` the caller names the directory, and the probe does not answer the trust question for it: it stops and says so. Trust the directory in the harness first, or run the probe without `--cwd`. No answer the probe gives changes a sandbox or autonomy setting.

```sh
codemux check --tui -a opencode --timeout 300
```

On macOS a TUI under `--sandbox-strict` (or `--sandbox-trust untrusted`) requires scode 0.7.1 or newer. Through 0.7.0 scode's strict profile refused terminal control requests, so no interface could switch the terminal to raw mode; with an older scode codemux refuses the launch with exit 64 before anything starts. A strict Gemini, Qwen, or Kimi TUI runs from the private home its strict run uses, removed when the TUI exits. See [harness limitations](harnesses.md#harness-limitations).

The probe answers the terminal queries a TUI sends at startup (cursor position, device attributes, keyboard protocol, mode states, size, colors) as a plain terminal without optional features, and reads the answer from the rows of the screen as they stand, so a reply redrawn cell by cell is still found. It answers these startup screens and no others: Claude Code and Z.AI (theme, security notes, folder trust), Antigravity (folder trust, the agent mode notice), Copilot and Gemini (folder trust, for this folder and this session where the harness offers that), Aider (it declines the offer to create a git repository), Cline (it closes the announcement without opening it), and Codex (it skips the update notice with Escape, which updates nothing and stores no choice). Codex 0.172.0 draws an input line and takes keys before its session exists, so for Codex the probe also waits for a line of the session's own screen (the permissions row, the agents hint, the command list, or the title box of older releases) before it types; when none shows, it types at the forced time. It stops at once, without typing, when the harness asks for a login or a provider setup (Goose, Droid, Gemini): only the operator can give those.

Set `CODEMUX_CHECK_TUI_TRANSCRIPT` to an absolute path to keep the probe's raw terminal output in that file (mode 0600), for reading a startup screen the probe does not handle. A second file, `<path>.events.json` (mode 0600), lists each piece of output and each key the probe sent with its time in milliseconds since the probe began, so the order of the two can be read. Both files can hold whatever the TUI drew, including account names.

An accepted Agy diagnostic command is:

```sh
codemux check -a agy --agy-isolation-probe login --timeout 60
```

Agy diagnostics require default read-only scode and manage cwd and HOME.
They reject `--hermetic`, `--tools none`, `--experiment-mcp`, `--no-sandbox`,
non-read-only autonomy, `--cwd`, nonempty `--pass-env`, `--sandbox-trust`,
`--sandbox-no-net`, `--sandbox-provider-net`, `--sandbox-scrub-env`, and `--effort`.
Agy hermetic/tools canaries have the same default policy restrictions,
without the diagnostic-mode option. Model and timeout selection remain available.
`--sandbox-login-store` and `--sandbox-no-login-store` remain available on all check canaries, including session and Agy isolation checks. Their effective user/global config defaults and denial precedence carry into each child launch. Other sandbox policy overrides remain restricted as described above.

## session

`session` shares launch options and the Playwright option, but not accounting.
Its additional options and resume restrictions are defined once in the
[session guide](sessions.md#options).
`--harness-home <dir>` selects a persistent caller-owned config and runtime home for every session agent (Cline, Copilot, Goose, and OpenHands require a provider override). It requires an absolute directory outside the working directory and real harness stores, rejects symlinks and `--hermetic`, and preserves caller settings and skills. Reuse the same path on `--resume`. A `--pass-env` name the caller home sets or clears (`HOME`, `USERPROFILE`, the XDG roots, and the agent's own redirects and flags, such as `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, or `GOOSE_DISABLE_KEYRING`) is refused with exit 64, because the home would replace it. Codemux links the login; callers seed trusted content and own cleanup. `--final` leaves this directory intact. [Layouts and duties](sessions.md#caller-owned-session-homes).
The [protocol reference](session-protocol.md) defines JSONL input and output.
It supports Agy, Aider, Claude, Cline, Codex, Copilot, Cursor, Droid,
Gemini, Goose, Kimi, OpenCode, OpenHands, Pi, Qwen, and Z.AI.
Tool selection across turns and resume is described in the
[session guide](sessions.md#options); OpenCode requires hermetic mode for
`none`. `--max-budget-usd` is a spend limit for the whole session, kept across resumes ([sessions](sessions.md#spend-limit-and-provider-token-limits)). `--hermetic` gives
a session the run path's isolation on every session agent; cline, goose, and
openhands require a provider override. None of the operator's
instructions, skills, hooks, MCP servers, or permission rules load. On
every hermetic session agent except qwen the harness's state lives in a
per-session private home removed by `--final` or the stale sweep;
opencode keeps native data/state across turns and refreshes executable
configuration each turn. Qwen keeps no session-keyed home for `--hermetic` alone;
under `--sandbox-strict` or `--experiment-project-settings` its sandboxed
session runs from a `strict-sessions/<session id>` home that `--final` removes. See
[isolation](isolation.md) and
[hermetic sessions](sessions.md#hermetic-sessions).
`--hermetic --experiment-project-settings` (Claude/Z.AI) additionally runs
the session in a private per-session Claude config directory with the
repository's own settings — see
[hermetic project-settings sessions](sessions.md#hermetic-project-settings-sessions).
Sessions also take `--permission-policy <policy>` (`default`, or `deny` to
answer every permission request with an immediate deny) and `--final`
(requires `--hermetic` or `--harness-home`; removes a disposable hermetic home
when the session ends, but preserves a caller-owned `--harness-home`).

## calls

| Option | Default and meaning |
|---|---|
| `-n, --limit <count>` | 20; integer 1–100000; bounds the listing only, never the totals |
| `-a, --agent <id>` | All agents |
| `--kind <kind>` | All kinds; `run`, `check`, `session_turn`, `session`, or `complete`; anything else exits 64 |
| `--since <when>` | No cutoff; an integer duration with a unit (s/m/h/d/w) or an ISO date. A date-only value (`2026-11-08`) cuts at UTC midnight; durations are relative to the local now. A bare number is refused as a usage error: it is neither a duration nor a date, and engines read it differently |
| `--label <KEY=VALUE>` | Repeatable; retain records matching every supplied key and value |
| `--json` | Stored JSONL instead of a table; DEL and C1 characters are escaped |
| `--sum` | Append human-readable totals over every matching record in the whole ledger; with `--json`, output is mixed |
| `--by <KEY>` | Group totals by this label's value; requires `--sum`; missing labels use `Totals for records without label KEY` |

Use ISO timestamps with a timezone for portable date interpretation.
Records appear in reverse ledger append order, not start-timestamp order.
The command streams the whole ledger: filters, the `--since` window, and
the `--sum` totals see every record. Retained memory is proportional to
`-n` and to the number of distinct sessions, never to the ledger's
length: a ring of `-n` records for the listing (raw lines only under
`--json`), one closing record per session for the totals, and — under
`--since` — one session key per session with an in-window turn. A session
is keyed by its agent and session id together (review round 127), so
records of two agents never share a session however their ids collide; an
empty session id keys nothing, so a recent empty-id turn selects no old
closings.
A token total that would leave the safe-integer range prints `unknown`;
so does a cost total that would leave the finite range, on the totals line
and on the harness-estimate line.
Label
filters use the [label syntax](#labels) above;
`calls` does not read
`CODEMUX_LABELS`. Invalid filters or grouping keys fail with exit 64.
The [results and usage reference](results-and-usage.md#ledger-selection-and-totals)
defines filtering, summary selection, and interval limitations.

## complete

Brokered raw chat completions from a paid API key, for measurement harnesses
that run their own agent loop. The full contract is in
[complete](complete.md). `serve` prints one JSON line on stdout (`base_url`,
`token`, `pid`, `provider`, `upstream_host`, `budget_usd`, `max_requests`,
`prices_as_of`), then serves `POST /v1/chat/completions` on 127.0.0.1 until
SIGTERM, SIGINT, SIGHUP, or a cap. A cap exits 0; a signal exits 143, as
the exit-code table below gives for a handled termination signal.
`once` with `-f <file>` forwards one request (no streaming) and prints the answer;
an upstream error or refusal exits 1.

| Option | Default and meaning |
|---|---|
| `--provider <name>` | Required; `anthropic`, `openai`, `openrouter`, or `openai-compatible` |
| `--base-url <url>` | The provider's public URL ending in `/v1`; required for `openai-compatible`; plain http only to a loopback host |
| `--proxy <url>` | Unset; explicit HTTP(S) proxy for an HTTPS upstream; ambient proxy variables are ignored |
| `--key-env <name>` | `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `OPENROUTER_API_KEY` on the provider's own host; required for `openai-compatible` and for a `--base-url` naming another host; the variable's name, never the key |
| `--label <KEY=VALUE>` | Repeatable ledger labels; without flags, `CODEMUX_LABELS` |
| `--input-usd-per-mtok`, `--output-usd-per-mtok` | Unset; given together, they price every model instead of the table |
| `--timeout <seconds>` | 600; per upstream request, 1–86400 |
| `--budget-usd <usd>` | serve only, required; positive |
| `--max-requests <count>` | serve only, required; 1–1000000000 |
| `--port <port>` | serve only; 0 picks a free port |
| `-f, --file <path>` | once only, required; the request body |

## usage

| Option | Default and meaning |
|---|---|
| `-a, --agent <agent>` | Query one agent |
| `--all` | Query all agents, agy included; also the default. Incompatible with `--agent` |
| `--json` | Validated usagemux JSON; DEL and C1 characters are escaped, as in `calls --json` |
| `--timeout <seconds>` | 30; finite, greater than zero, at most 300, rounded up to milliseconds; fractional values forward as decimal seconds |

The process deadline adds five seconds of shutdown grace. A parsed snapshot
exits 0; a usagemux that exits nonzero is an unreadable query and exits 1
whatever its stdout held; 69 is reserved for usagemux being
absent or untrusted. See
[subscription usage](quota.md#subscription-usage) for installation,
protocol compatibility, and unavailable results.

## Static information and diagnostics

| Command | Options and behavior |
|---|---|
| `list` | `--json` prints the same facts machine-readable (schema `codemux-list-1`: each agent's id, availability, binary name, and the `hermetic`, `resultJson`, `eventsOut` (what the normalized file of `--events-out` holds: `full`, `messages-only` or `final-only`; `null` where the option is refused), `budgetLimit`, `toolsNoneRequiresHermetic`, `toolsNoneRequiresReadOnly`, `isolationRequiresReadOnly`, `providerOverride`, `sessions`, `model`, `effort`, and `toolsNone` capability booleans, `effortLevels` (the accepted values, or null), a `tui` block (`model`, `effort`: whether the interactive form carries each flag), plus `experimentMcp`, `experimentPrefix`, `servedModelEvidence`, `meterServedModel` (on a provider-override run, codemux's provider meter names the served model), `sessionServedModel` (the session wire sources that name the serving model, or an empty array), and `autonomyCarrier` (the carrier class each `--auto` level uses)). JSON also exposes `capabilities.sessionPermissions` and `sessionPermissionsNote` from `SESSION_AGENTS`, plus `sessionHermetic`, `checkHermetic`, and limitation reasons with evidence. Without `--json`, it prints available adapters and capability labels (`model`, `autonomy`, `effort`, `hermetic`, `tools`, `provider`, `result-json`, `events(full)`, `events(messages-only)`, `events(final-only)`, `budget`, `sessions(permissions)`, `sessions(no-permissions)`). Session labels distinguish an ask channel from native deny rules. Codex supports `--tools none` at every autonomy level; writable runs use a sanitized model catalog. A label carries the condition the adapter enforces: `tools(hermetic)` (`--tools none` on hermetic runs only; no adapter declares it today, and OpenHands removes its tools on plain runs too), `model(run)`/`effort(run)` (when a flag is available only on runs), `events(...)` (`run --events-out`, with what its normalized file holds; no label where the option is refused for lack of a live proof), `budget` (`run --max-budget-usd`; Claude, Z.AI, and Pi natively, Cursor from its chat record, and through codemux's provider meter Codex and OpenCode on their own login and Antigravity, Aider, Cline, Copilot, Droid, Gemini, Goose, Kimi, OpenHands, and Qwen on a provider override) |
| `autonomy` | No command options; per-harness autonomy mappings |
| `doctor` | `--format <format>` (`text`, the default, or `json`, schema `codemux-doctor-1`), `--only <agents>`/`--skip <agents>` (narrow the harness set, comma-separated), `--timeout <seconds>` (per-probe bound for one version verdict, default 10, scaled on [throttled hosts](harnesses.md#throttled-hosts); a number of seconds from 0.001 to 60 with at most three decimals, whole milliseconds from 1 to 60000), `--strict` (warnings count as broken for the exit code), `--capabilities` (print only the per-harness capabilities block, the pre-2.0 output), and the paid stage `--spend`, `--spend-cap <n>` (at most n spend probes, default one per eligible harness), `--spend-unreadable` (spend on harnesses whose usage row is unreadable too; each spend probe is one real `codemux check` request labeled `machine-check=<stamp>`, and the JSON spend detail names the stamp `codemux calls --label machine-check=<stamp> --sum` needs). Without `--spend` it makes no model requests: installation, configuration, scode, optional usagemux status. Per installed harness it also prints the capability rows and a version-contract verdict: `ok`, `above audited ceiling` (newer than this codemux audited), `below minimum` (older than this codemux enforces), `known break at <levels> autonomy from <version> (sandbox mitigates or no mitigation)` (a recorded contract break names the autonomy levels it affects), `no contract` (no version contract exists for that harness), `untrusted binary (<reason>)` (the probe refused to run a binary that fails the same trust check as a launch: not a regular file owned by the invoking user or by root, group- or world-writable, or inside the working directory), `unreadable` (the version probe returned nothing parseable), or `unreadable (timed out after <bound> s)` (the probe exceeded its bound: `--timeout`, else 10 s, or 40 s when codemux itself runs at background priority; see [throttled hosts](harnesses.md#throttled-hosts)), `unreadable (binary not found)`, or `unreadable (<reason>)` (the probe failed before producing output: a spawn error with its cause). Version probes run in parallel |
| `verify` | `-a, --agent <agent>`, `--show-scode`, `--sandbox-strict`, `--sandbox-trust <level>`, `--sandbox-no-net`, `--sandbox-provider-net`, `--sandbox-scrub-env` |

`verify` checks wiring without model requests. Sandbox policy flags are parsed
even without `--show-scode`; they affect previews when requested. A previewed
scode argv carries the same `-C <workdir>` pin a real launch's argv carries.
Executable paths are resolved and trust-checked as on a real launch, including
programs behind `env`. Missing or refused executables produce an `Unavailable`
row; other rows still print. These diagnostics do not change the static wiring
status or certify that a harness can run under the selected policy.
These commands may inspect local binaries or execute version/help paths.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Command succeeded; does not imply every optional harness is installed |
| 1 | Parser errors, configuration/I/O/launch or protocol failures (including a zero-exit run with an empty answer), and runtime errors |
| 2 | doctor only: the configuration is invalid; the check still prints everything it could |
| 64 | Every pre-launch refusal of a caller mistake, with the same code on run, tui, check, session, calls, usage, and verify: unknown agent (also the unknown `--agent` of calls/usage and `--agent` combined with `--all`); a request the named agent cannot carry (model, effort, autonomy without sandbox, hermetic, tools, result JSON, provider override, --experiment-project-settings); prompt refusals ("No prompt provided. Use -p or -f", an unreadable or empty -f file, a malformed, empty, oversized, or terminal -f - read); sandbox policy option rules ("--sandbox-block requires absolute paths", "--sandbox-account requires an absolute path", "--sandbox-account-id without --sandbox-account"); capability and combination refusals ("--enable-playwright-mcp requires --sandbox", "--no-web applies to the" followed by the agents that declare `run.no-web`); "--print-sandbox requires --sandbox"; bad option values (--timeout, --pass-env, --auto, --effort, --tools, --sandbox-trust, an invalid `-m/--model` name, an inaccessible `--cwd`, an explicitly empty value given to any option above); project-execution configuration refusals (a forbidden harness execution knob in the project tree) and the codex multi-agent knob's on/off rule; invalid labels, calls cutoff/grouping/kind, quota-gate refusals, and unsupported session agents; `complete` option refusals (an unset key variable, a key or OAuth token where a variable name belongs, an OAuth token as the key, a bad base URL, budget, cap, port, or price). Parser errors stay exit 1. |
| 66 | Requested resume identity not found |
| 69 | Optional usagemux absent or untrusted; a usagemux that exits nonzero is an unreadable query and exits 1 |
| 75 | The harness version probe timed out twice (the bound, then three times the bound) on a launch that refuses an unreadable version: a slow or throttled machine, not an unsupported harness. Nothing launched; run again. `check --hermetic --session` also exits 75 when one of the `codemux session` children it starts exits for this reason before starting its session; the check prints that child's sentence. See [throttled hosts](harnesses.md#throttled-hosts) |
| 78 | Session policy/trust refusal; registry access failure can instead be 1 |
| 124 | Captured run execution timeout, no [run slot](configuration.md#run-slots) free within `--timeout`, or the quota check after a slot wait used the rest of it (nothing launched in either case); session timeout exits 1 |
| 125 | Captured output limit |
| 143 | Codemux-handled termination signal, including SIGINT and SIGTERM |

Child failures can preserve other nonzero child exit codes. Session fatal
errors, interrupted turns, and shutdown ordering have more specific rules in
the [protocol reference](session-protocol.md). Consult stderr for the cause;
do not classify every exit 1 as a harness failure.

A captured run keeps the harness's own exit code when the harness exits while
a process it left running still holds its output open. That process gets 2 s
after the exit. Then codemux stops the tree as a timeout does and adds a note
to stderr; the run is not reported as a timeout.
