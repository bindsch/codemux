---
read_when: "Checking a command, option, exit code, or output schema."
---
# CLI reference

Native login-store access is off by default. On macOS, opt in for sandboxed Claude or agy with `--sandbox-login-store` or user/global config `sandboxLoginStore: true`. With this grant, every process inside the sandbox can read Keychain items whose access list trusts `/usr/bin/security` without a dialog. This includes the harness's own login and refresh token, and tokens other tools stored through `security`, for example a GitHub CLI token. Every process can read and copy `login.keychain-db`, which is encrypted with the account login password, and attack it offline. It can also create, modify, or delete files in `Library/Keychains`. The optional `Library/Preferences/com.apple.security.plist` is read-only when it exists, so the sandbox cannot change the default keychain or search list through that preference file. This is not per-item Keychain isolation.

`--sandbox-no-login-store` or `sandboxNoLoginStore: true` overrides any opt-in. Without the grant, codemux omits native login-store access and Claude's plaintext credential, staged-file, and refresh-lock grants. A Keychain login cannot then be used inside this sandbox; native file login or refresh that needs these grants also stops working. A supported API key or provider override can supply authentication instead. `--sandbox-trust untrusted`, provider overrides, and Z.AI never receive native login-store grants, even with opt-in; untrusted also disables networking and is refused for persistent sessions. With the grant, the harness can use and refresh its existing login in place: codemux does not read, copy, or change the macOS login and never runs `security`.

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
| `-m, --model <model>` | The [default model](configuration.md#default-models) of the agent; resolves aliases; `harness-default` passes no model |
| `--auto <level>` | `read-only`; also `low`, `medium`, `high` |
| `--effort <level>` | Unset; `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`; mapped only where supported. `none` uses the harness's native value where supported (for example, Codex `none` and Pi `off`); otherwise codemux omits effort configuration. This resolution applies to run, tui, check, and session |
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
On `run` it requires Claude, Cline, Codex, Copilot, Gemini, Goose, Kimi, OpenCode, Pi, Qwen, or Z.AI and sandboxing. Sessions support the same eleven agents. Copilot and Cline sessions require `--auto medium` or `high`, OpenCode sessions accept any level, and every other session requires `--auto low`.
It is incompatible with `--hermetic` and `--tools none`; a session refuses it
under `--hermetic`, with or without `--experiment-project-settings`, the same
way. The locally installed
`playwright-mcp`, resolved through the adapter-built child environment's PATH
(the same source every other launch binary resolves by), must pass executable trust checks, revalidated immediately
before the spawn; codemux cannot control the moment Claude starts the server
after that, so a swap in the later window is the sandbox's to contain. Codemux does not download
it or execute an unpinned package. See [authentication and integrations](authentication.md).

On Claude and Z.AI the browser is usable under the sandbox. A headless `run` allows the server's tools (the `mcp__playwright` rule) at every `--auto` level, with one exception: `read-only` and `low`, which grant no shell, deny the tools that run caller-supplied code in the server's own process (every tool named `browser_run_code*`; the rule is by name, so a code-execution tool that a later Playwright release names differently would not be covered). `medium` and `high` grant Bash and allow them. On these two agents `--no-web` cannot be combined with the option on `run` (exit 64; the other agents that take `--no-web` still accept the pair): the browser fetches the pages `--no-web` is there to deny. A TUI asks the person and a session asks the caller. The server starts with `--isolated`, so the browser profile is kept in memory and discarded when the server exits, and with `--no-sandbox`, because Chromium's own sandbox cannot nest inside scode's; scode stays the boundary. `run` and `session` add `--headless`; `tui` keeps the browser window. The sandbox additionally allows two directories. The first is a private socket directory, `/tmp/cmx-pw-<random>` with mode 0700, which codemux creates for the launch, passes to the server as `PWTEST_SOCKETS_DIR`, and removes when the launch ends; the server's registry of running browsers, by default `ms-playwright/b` in the platform cache directory, is moved into it (`PWTEST_SERVER_REGISTRY`). The second is the Playwright browser install directory, read-only at every trust level, when it exists. It holds the browser executables that Playwright runs outside the sandbox at other times, so the sandbox never gets write access to it; this needs scode 0.6.7 or newer, and an older scode refuses the launch. The directory is `PLAYWRIGHT_BROWSERS_PATH` when the child environment carries a value (`--pass-env PLAYWRIGHT_BROWSERS_PATH`), which must be an absolute path (a relative value, Playwright's `0` included, is refused with exit 64, and so is a relative `XDG_CACHE_HOME` on Linux when `PLAYWRIGHT_BROWSERS_PATH` is unset), else `~/Library/Caches/ms-playwright` on macOS and `$XDG_CACHE_HOME/ms-playwright` or `~/.cache/ms-playwright` on Linux. Whatever its source, the browser directory is judged by where it really points, links resolved: it is refused with exit 64 when it contains the home directory, when it overlaps one of scode's default-blocked paths such as `~/.ssh` (the standard cache location above is the one exception, although `~/Library` is blocked by default), or when it overlaps a path this launch blocks itself. A `--sandbox-block` that overlaps either directory is refused with exit 64. `--print-sandbox` names the socket directory and creates nothing. Codemux does not install browsers. The other agents attach the server without these arguments and grants.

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
| `--experiment-project-settings` | Off; run `claude`/`zai` in a private per-run Claude config directory with `--setting-sources project,local`, `opencode` without `OPENCODE_DISABLE_PROJECT_CONFIG` and `--pure`, `copilot` under a private `COPILOT_HOME` that reads only the repository's `.github/copilot` settings, or `gemini` under a private `GEMINI_CLI_HOME` that reads only workspace settings, or `openhands` under a private persistence dir whose run keeps the working directory's own `.openhands` hooks, or `codex` under a private per-run CODEX_HOME whose config.toml marks the project root trusted so the repository's own `.codex` config layers, skills, and `AGENTS.md` load, or `kimi` in a hermetic run that keeps the repository's own `.kimi-code` instructions, skills, agents, and MCP servers, or `cline` in a hermetic run whose private HOME and config leave native project discovery (rules, skills, hooks) on, with `--cwd` at the fixture repository root, so a fixture repository's own permission rules and plugins apply without the operator's user-level customizations. Requires `--hermetic` and scode; `--auto low` on `claude`/`zai`, `--auto low` or `high` on `opencode`, `copilot`, and `gemini`; `--auto low` on `openhands`, `codex`, `kimi`, and `cline`. Refused when any ancestor of the working directory carries a project memory file (`claude`/`zai`: `CLAUDE.md`, `CLAUDE.local.md`, `.claude/CLAUDE.md`, `.claude/rules`; `opencode`: `opencode.json`, `opencode.jsonc`, `.opencode`, `AGENTS.md`, `CLAUDE.md`, `CONTEXT.md`; `copilot`: `.github`, `.claude`, `.mcp.json`, `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`; `gemini`: `GEMINI.md`, `.gemini`, `.agents/skills`) — a home directory normally does. See [isolation](isolation.md) |
| `--no-web` | Off; Claude-family runs deny `WebSearch` and `WebFetch` at every autonomy level. Aider disables URL discovery with `--no-detect-urls`; slash-command prompts are refused before launch. OpenCode selects a fresh agent that denies webfetch, websearch, and delegation. Copilot excludes web_fetch/web_search and denies the GitHub MCP web_search tool. Gemini denies google_web_search/web_fetch through a private policy. Pi accepts the flag because its built-in registry has no web tools. Kimi denies WebSearch and FetchURL in a private config while preserving existing restrictions and customization. Cline disables fetch_web_content and web_search in private settings. Codex passes `-c web_search="disabled"`. Cursor passes `--allowed-tools` with a fixed list of its file, shell, planning and MCP tools, which leaves out the web tools and the subagent tool, Droid `--remove-tools WebSearch,FetchUrl`, and Qwen `--exclude-tools web_search,web_fetch`. OpenHands accepts the flag because its CLI mode has no web tools. Agy and Goose refuse the flag. |
| `--experiment-mcp <spec.json>` | Unset; experiment MCP server for `claude`, `zai`, `codex`, `kimi`, `opencode`, `copilot`, `gemini`, `goose`, `pi`, `qwen`, or `cline`; requires hermetic mode, tools none, and read-only scode; `codex`, `kimi`, and `gemini` require explicit spec opt-ins for their model-bound result headers and schema additions |
| `--label <KEY=VALUE>` | Repeatable; metadata stored with the run; otherwise read `CODEMUX_LABELS` |
| `--result-json` | Off; structured result with harness-specific normalization |
| `--max-budget-usd <amount>` | Unset; a spend threshold for the run, a positive decimal with at most ten integer digits and two fraction digits (`2.5`, `0.75`), so the amount reaches the harness exactly as written. Claude, Z.AI, and Pi only. Claude and Z.AI use Claude Code's own `--max-budget-usd` flag, which upstream applies to headless runs. The threshold is soft: Claude Code compares its own client-side estimate of the spend against it and stops the run once the estimate passes it, so the final cost can exceed the amount, and the estimate uses Anthropic's prices, which for a Z.AI run or a provider override are not the provider's billing. Pi enforces a soft cap on its verified native USD estimates through a private extension ([harnesses](harnesses.md)). Every other agent refuses the flag before launch |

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

Kimi supports both `--hermetic` and `--result-json`. Hermetic runs reject project instruction/configuration paths and `--pass-env KIMI_CODE_HOME`. Result-json returns assistant text, parsed stream events, the native session ID, and wire-log usage. See [isolation](isolation.md) and [results](results-and-usage.md).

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
File/stdin decoding rejects invalid UTF-8. Harnesses that put prompts in argv
also impose a 32 KiB limit, including when codemux reads the input from a file
or stdin. This applies to Kimi, and the legacy
`qwen-coder` fallback. Agy, Aider, Claude, Z.AI, Cline, Codex, Copilot, Cursor, Droid,
Gemini, Goose, OpenCode, OpenHands, Pi, and current Qwen use stdin or private files for prompt text.
Aider uses a private `--message-file`; its stdin remains a stream of negative confirmation answers. OpenHands uses a private task file.
When an adapter needs no stdin input, the child starts with closed stdin (`/dev/null`). This includes Kimi's argv prompt carrier, even when codemux read that prompt from `-f` or its own stdin. Adapters that consume a prompt stream, exchange protocol messages, or answer confirmations retain their stdin pipe.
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
tool-selection, or experiment-MCP option, and `--max-budget-usd` is refused
(exit 64): Claude Code applies the spend limit to headless runs only.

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
descendant may survive the signal.

Cursor, Gemini, and OpenHands have no effort carrier, so their TUI refuses
`--effort` with a level (exit 64), as their runs do. On every other harness,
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
| `--hermetic` | Off; paired checks plant the harness's own instruction channel in managed scratch space and require a positive control, with the same working directory and tool selection. Copilot's control drops only `--no-custom-instructions`; Qwen refuses with exit 64 because its always-on safe mode cannot provide a control. Incompatible with `--cwd`; see [verification](isolation.md#verification) |
| `--session` | Off; with `--hermetic`, runs the session canary: hermetic start, plain control, and hermetic resume with `--final`. Every session agent also runs caller-home start and resume with `--harness-home`, for five sessions total; Cline, Copilot, Goose, and OpenHands need their `CODEMUX_<AGENT>_PROVIDER_*` override for that arm. Cline's operator rules are planted in a scratch HOME (`.agents/AGENTS.md`), because its hermetic launch refuses instruction files in the cwd. Claude and Z.AI sessions load the user setting source only, so their code word also sits in a scratch operator `CLAUDE_CONFIG_DIR` (its `CLAUDE.md`) that the hermetic start, control, and hermetic resume receive through `--pass-env CLAUDE_CONFIG_DIR`: the control reads it, and the hermetic sessions must swap it for their private home. A `--pass-env` name the canary itself sets or clears in any of its sessions is refused with exit 64, because the check would replace it: `HOME` and every config redirect and inline config variable the caller-home arm clears (such as `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `KIMI_CODE_HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_CONTENT`, and `CLINE_*_SETTINGS_PATH`) for every agent, `ZAI_API_KEY` for zai, and every name `session --harness-home` refuses for the agent (see below). Hermetic turns exclude the operator marker; the control reveals it. Caller-home turns load a planted private skill, exclude operator instructions, retain the same home, and preserve it after `--final`. Agents with a session driver and hermetic support only; spends real quota |
| `--tools <selection>` | `default` or `none`, subject to harness restrictions |
| `--experiment-mcp <spec.json>` | Extend the `claude`, `zai`, `codex`, `kimi`, `opencode`, `copilot`, `gemini`, `goose`, `pi`, `qwen`, or `cline` hermetic canary with an experiment MCP server; Qwen's control explicitly loads the planted instruction file while retaining safe mode; paired checks are unsupported on every other agent |
| `--agy-isolation-probe <mode>` | Diagnostic mode: `login`, `hermetic`, `control`, `tools`, `tools-control` |

Shared launch options apply, except accounting and Playwright. Paired or
multiple probes each receive the requested timeout, so aggregate runtime can
exceed it. Controls can fail or be inconclusive; see [testing](TESTING.md).

`check --hermetic --session` starts each of its sessions as a `codemux session`
child and stops a child that is still running after `--timeout`, plus the
probes that child runs before its own `--timeout` starts, plus a 30 s grace.
The probes are the harness version probe with its one retry (30 s, then 90 s;
5 s and 15 s on Cursor) and five scode probes of 30 s each. With the default
`--timeout` of 60 that is 360 s per session, 260 s on Cursor, and 240 s on
Gemini, Goose, Pi and Qwen, which have no version contract and so run no
version probe. At background
priority the probes and the grace are four times as long. A child stopped at
this deadline is a failed check (exit 1); a child that exits 75 within it,
because its version probe timed out twice, makes the check exit 75.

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
`none`. `--max-budget-usd` is refused for sessions. `--hermetic` gives
a session the run path's isolation on every session agent except cursor
(cursor has no verified hermetic session mode); cline, goose, and
openhands require a provider override. None of the operator's
instructions, skills, hooks, MCP servers, or permission rules load. On
every hermetic session agent except qwen the harness's state lives in a
per-session private home removed by `--final` or the stale sweep;
opencode keeps native data/state across turns and refreshes executable
configuration each turn. Qwen keeps no session-keyed home. See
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
| `list` | Marks a [deprecated agent](harnesses.md#deprecated-harnesses) and its replacement. `--json` prints the same facts machine-readable (schema `codemux-list-1`: each agent's id, availability, binary name, `deprecation` (the reason, the replacement, and the release that removes the agent, or null), and the `hermetic`, `resultJson`, `budgetLimit`, `toolsNoneRequiresHermetic`, `toolsNoneRequiresReadOnly`, `isolationRequiresReadOnly`, `providerOverride`, `sessions`, `model`, `effort`, and `toolsNone` capability booleans, `effortLevels` (the accepted values, or null), a `tui` block (`model`, `effort`: whether the interactive form carries each flag), plus `experimentMcp`, `experimentPrefix`, `servedModelEvidence`, `sessionServedModel` (the session wire sources that name the serving model, or an empty array), and `autonomyCarrier` (the carrier class each `--auto` level uses)). JSON also exposes `capabilities.sessionPermissions` and `sessionPermissionsNote` from `SESSION_AGENTS`, plus `sessionHermetic`, `checkHermetic`, and limitation reasons with evidence. Without `--json`, it prints available adapters and capability labels (`model`, `autonomy`, `effort`, `hermetic`, `tools`, `provider`, `result-json`, `budget`, `sessions(permissions)`, `sessions(no-permissions)`). Session labels distinguish an ask channel from native deny rules. Codex supports `--tools none` at every autonomy level; writable runs use a sanitized model catalog. A label carries the condition the adapter enforces: `tools(hermetic)` (OpenCode: `--tools none` on hermetic runs only), `model(run)`/`effort(run)` (when a flag is available only on runs), `budget` (`run --max-budget-usd`; claude, zai, and pi) |
| `autonomy` | No command options; per-harness autonomy mappings |
| `doctor` | `--format <format>` (`text`, the default, or `json`, schema `codemux-doctor-1`), `--only <agents>`/`--skip <agents>` (narrow the harness set, comma-separated), `--timeout <seconds>` (per-probe bound for one version verdict, default 10, scaled on [throttled hosts](harnesses.md#throttled-hosts); a number of seconds from 0.001 to 60 with at most three decimals, whole milliseconds from 1 to 60000), `--strict` (warnings count as broken for the exit code), `--capabilities` (print only the per-harness capabilities block, the pre-2.0 output), and the paid stage `--spend`, `--spend-cap <n>` (at most n spend probes, default one per eligible harness), `--spend-unreadable` (spend on harnesses whose usage row is unreadable too; each spend probe is one real `codemux check` request labeled `machine-check=<stamp>`, and the JSON spend detail names the stamp `codemux calls --label machine-check=<stamp> --sum` needs). Without `--spend` it makes no model requests: installation, configuration, scode, optional usagemux status. It prints the [default model](configuration.md#default-models) of every harness in the current directory and its source. Per installed harness it also prints the capability rows and a version-contract verdict: `ok`, `above audited ceiling` (newer than this codemux audited), `below minimum` (older than this codemux enforces), `known break at <levels> autonomy from <version> (sandbox mitigates or no mitigation)` (a recorded contract break names the autonomy levels it affects), `no contract` (no version contract exists for that harness), `untrusted binary (<reason>)` (the probe refused to run a binary that fails the same trust check as a launch: not a regular file owned by the invoking user or by root, group- or world-writable, or inside the working directory), `unreadable` (the version probe returned nothing parseable), or `unreadable (timed out after <bound> s)` (the probe exceeded its bound: `--timeout`, else 10 s, or 40 s when codemux itself runs at background priority; see [throttled hosts](harnesses.md#throttled-hosts)), `unreadable (binary not found)`, or `unreadable (<reason>)` (the probe failed before producing output: a spawn error with its cause). Version probes run in parallel |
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
