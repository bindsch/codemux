---
read_when: "Choosing autonomy, sandbox trust, or environment scrubbing."
---
# Autonomy and sandboxing

Native login-store access is off by default. On macOS, opt in for sandboxed Claude or agy with `--sandbox-login-store` or user/global config `sandboxLoginStore: true`. With this grant, every process inside the sandbox can read Keychain items whose access list trusts `/usr/bin/security` without a dialog. This includes the harness's own login and refresh token, and tokens other tools stored through `security`, for example a GitHub CLI token. Every process can read and copy `login.keychain-db`, which is encrypted with the account login password, and attack it offline. It can also create, modify, or delete files in `Library/Keychains`. The optional `Library/Preferences/com.apple.security.plist` is read-only when it exists, so the sandbox cannot change the default keychain or search list through that preference file. This is not per-item Keychain isolation.

`--sandbox-no-login-store` or `sandboxNoLoginStore: true` overrides any opt-in. Without the grant, codemux omits native login-store access and Claude's plaintext credential, staged-file, and refresh-lock grants. A Keychain login cannot then be used inside this sandbox; native file login or refresh that needs these grants also stops working. A supported API key or provider override can supply authentication instead. `--sandbox-trust untrusted`, provider overrides, and Z.AI never receive native login-store grants, even with opt-in. Untrusted also disables networking and is refused for persistent sessions. With the grant, the harness can use and refresh its existing login in place: codemux does not read, copy, or change the macOS login and never runs `security`.

Autonomy chooses the harness's native approval/tool policy. Scode supplies the outer filesystem and network boundary. They are separate controls.

Headless `run` and interactive `tui` default to read-only autonomy and scode. Every level below high requires scode. `--no-sandbox` requires `--auto high`.

## Native mappings

Read-only runs under scode `--ro` on every harness; the rows below name each harness's native policy only.

| Harness | Read-only | Low | Medium | High |
| --- | --- | --- | --- | --- |
| Claude, Z.AI | Plan, with headless web grants | Manual, with headless web grants | Accept edits, with headless edit grant scoped to launch directory, shell grant, and web grants | Skip permissions, with headless edit/write/notebook/shell and web grants |
| Codex | read-only + never approve | workspace-write + untrusted approval | workspace-write + never approve | danger-full-access + never approve |
| Antigravity | Plan + required scode | Print-mode soft denials (default) | Accept edits, with headless command grant | Skip permissions |
| Aider | dry-run | Decline headless confirmations | Auto-confirm | Auto-confirm |
| Cline | Plan | Auto-approve false | Auto-approve true | Auto-approve true |
| Copilot | Plan, with URLs allowed | Allow read, with URLs allowed | Allow all tools, with URLs allowed | Allow all tools, paths, and URLs |
| Cursor | Plan, with force and an allowlist of read and web tools + required scode | Force, with an allowlist of read, edit, and web tools; Cursor's default approvals when the operator's Cursor configuration has allow rules or MCP servers | Auto-review | Force |
| Droid | Default (read-only mode: no execution without --auto) | Native low | Native medium | Native high |
| Goose | chat | approve | smart_approve | auto |
| Gemini | plan, with a policy rule that allows `web_fetch` | default, with the same rule | yolo | yolo |
| Kimi | Interactive plan | Interactive prompting | Interactive yolo | Interactive auto |
| OpenHands | Interactive always-ask | Interactive always-ask | Interactive always-ask | Always approve (the headless default) |
| OpenCode | Plan + required scode | Build | Build | Build + auto |
| Pi | No extensions; read/grep/find/ls | No extensions; add edit/write | Default tools | Default tools |
| Qwen | plan, with `--allowed-tools web_search,web_fetch` | default, with the same grant | auto (classifier approves shell commands), with the same grant | yolo |

Kimi 2.5.2's headless `--prompt` rejects its interactive autonomy flags (`--plan`, `--yolo`, `--auto`) and their hidden yolo aliases (`--yes`, `--auto-approve`). OpenHands 1.16.0 headless mode auto-approves: its TUI selects the never-confirm policy whenever `--headless` is set. Their headless boundaries therefore depend on scode, not the interactive rows. Antigravity can soft-deny a headless approval while still exiting 0; native success alone does not establish that a requested action ran.

Each cell names what carries the level: a harness flag, the harness's own default state, a stdin answer, or an environment variable; where no native headless carrier exists, scode alone carries the level and the cell says so. Kimi at every level, OpenHands below high, and Pi at medium and high have no native headless carrier, so scode carries them; OpenHands high, Antigravity low, and Droid read-only are carried by the harness's own default state; Aider low is carried by the stdin decline stream; Goose is carried by `GOOSE_MODE`. `codemux autonomy` prints the carrier class per cell.

Aider's low row declines headless confirmations through its stdin: codemux feeds a repeating stream of `n` lines for the child's whole lifetime and never sends EOF while it lives, because aider reads EOF as acceptance of a yes-default confirmation prompt. The stream is bounded and paced: one pending write at a time, and at most one block of 64 lines every 10 ms. A child that stops reading does not grow codemux's memory, and a child that discards its stdin does not keep codemux busy. The child's exit or the run's own termination ends the feeding. Runs and session turns both behave this way.

Codex's row names the flags an unsandboxed launch passes. On the default sandboxed `run` path Codex uses `--dangerously-bypass-approvals-and-sandbox`, so scode alone enforces the level; low and medium sessions keep native read-only access plus `on-request` approvals, including inside scode.

Cursor grants medium (`--auto-review`) only at start: it needs a model its backend marks classifier-capable and the team's permission for Auto-review. When either is missing, Cursor prints "Auto-review is unavailable for this session (it requires a classifier-capable model and team permission). Falling back to Allowlist." on stderr and continues in Allowlist mode, where a headless run rejects every command that needs approval. Cursor decides this at each start: it asks whether any model in its backend's model list is classifier-capable, and a start whose list did not load gets the fallback as well. It was seen with cursor-agent 2026.12.23 and Composer 2.5 on a heavily loaded machine; later runs with `-m composer-2.5` on the same account got Auto-review. A `run` (plain or `--result-json`) or a session turn launched at medium stops when that line appears: codemux ends the harness's process group, prints "codemux: cursor cannot run at --auto medium with ..." and exits 64. A `run` is first started again by codemux itself, because the unloaded list is a startup race and the same launch succeeds on a second try: when the line appears while Cursor's stdout holds nothing but the `system` start event and the `user` echo of the prompt (blank lines aside), codemux stops that attempt, prints what it wrote to stderr and then one line ("... starting the run again (attempt 2 of 3)"), and launches the same command again, at most twice (three attempts). `--timeout` bounds all attempts together, and only the last attempt's fallback fails the run. Any other stdout line blocks the retry: an assistant, tool, usage or result event, an event of a type codemux does not know, and a line that is not JSON. Such a run is stopped and never started again. A session turn is not retried: its events have already been sent to the caller and the first attempt may have named the session. The fixes are to run again, to name a classifier-capable model (`-m auto`), or to choose another level. Codemux never replaces the flag with `--force`, which is high. Nothing can be checked before launch: `cursor-agent --list-models` prints model ids and names only, and the flag is in the backend reply that only a chat start reads. The TUI is not stopped: its terminal belongs to Cursor, which shows the same line and then asks the person before each command.

Cline 3.0.77 added a trusted-folder list: a headless prompt in a folder that is not on it is refused with "<folder> is not a trusted folder. Run `cline` there in a terminal to trust it, or set CLINE_TRUST_WORKSPACE=1." The check only decides whether Cline starts. It does not change what Cline loads: a trusted folder's rules, skills, hooks, plugins, workflows and agents come from the same paths as before (`AGENTS.md`, `.clinerules`, `.cline`, `.claude/skills`, `.agents/skills`). Every headless Cline `run` sets `CLINE_TRUST_WORKSPACE=1` for that one process, because the working directory is the one named on codemux's command line; nothing is written to Cline's list. What a run may load from the directory is still decided by codemux: project hooks, plugins, MCP and settings are refused before launch (except under `--experiment-project-settings`), and a `--hermetic` run also refuses every instruction path above, so it loads no project-controlled configuration. Sessions use `--acp`, which Cline does not gate (a session child carries the variable too, and `--acp` does not read it). No TUI launch sets the variable, with or without `--enable-playwright-mcp`: Cline asks the person there.

Cline 3.0.77 also reads a headless prompt from stdin only when stdin is a FIFO or a regular file; on any other stdin it runs only the prompt argument. Codemux never puts the prompt in argv (argv is visible to process inspection), so a Cline `run` gets a regular file as its stdin: codemux writes the prompt to a file (mode 0600) in a new directory (mode 0700) under the temporary directory, opens it for reading, removes the directory, and starts Cline with the open descriptor. The file has no name on disk while Cline runs, so no exit path (timeout, signal, a kill of codemux) leaves the prompt behind. Under the sandbox Cline inherits the descriptor through scode and opens no path, so the policy gains no grant. Experiment runs use the same carrier. Cline 3.0.74 read any stdin that is not a terminal and works the same way with the file.

Pi passes `--no-approve` at every level, in the TUI and in headless runs: at 0.85.1 the flag means ignore project-local files (its `--approve` counterpart trusts them), so it gates project trust, not autonomy.

Antigravity medium headless runs add `command(*)` to `permissions.allow` in a private copy of the operator's settings. Existing allow, ask, and deny rules remain; deny rules take precedence. The command grant relies on scode for filesystem and network limits. Read-only, low, and interactive runs keep their native policies.

Claude's subprocess environment hardening can reset its requested native mode to default, which headless denies every tool that would prompt. Codemux's scoped headless edit grant and shell grant preserve the intended write and command behavior, and every headless `run` level also grants `WebSearch` and `WebFetch`; without that grant a read-only or low run could not search or fetch. Neither web tool writes locally, but the web grant is a trade-off: the run reads pages nobody approved, and the model picks the URLs it fetches, so content it reads (a prompt injection in an untrusted repository) can carry local data out in a URL. `--sandbox-no-net` would deny that but also denies the model provider, so it is no remedy here; a review of an untrusted tree passes `--no-web`, which denies the two tools with a deny rule (so it holds at high, where the bypass flag would ignore an absent allow rule, and over an allow rule saved in the operator's settings) and changes nothing else. Persistent sessions do not take the web grant: their ceiling answers each tool call and denies the web tools at every level but low. This is a version-sensitive adapter mapping, not a property scode can enforce for Claude.

Persistent Claude and Z.AI sessions map autonomy with different flags by design: no web grants, medium keeps only the scoped edit grant (no shell grant), and high is `--permission-mode default` plus an explicit grant list rather than the bypass flag, so the session ceiling still answers every tool call. The meaning of each level is unchanged; the flags are not. `codemux autonomy` prints the session note per agent.

For programmatic Claude and Z.AI requests, `web: false` denies both tools even when `autonomy` is omitted. A defined `web` value must be a boolean. Programmatic requests meet the CLI's Playwright option rules in the shared validators: `enablePlaywrightMcp: true` is refused without `sandboxed: true`, refused for an agent whose command builder never attaches the server, and refused with `hermetic: true` (except on OpenHands and Droid, which require it) or `tools: "none"`; the unsandboxed interactive entry point refuses it outright.

A Claude or Z.AI launch with `--enable-playwright-mcp` grants the server's tools on a headless `run` at every level (`mcp__playwright` in `--allowedTools`), because the default permission mode refuses an ungranted MCP tool. `read-only` and `low` deny the server's code-execution tools (every tool named `browser_run_code*`), which run code in the server's own process and would otherwise give those levels a shell. The same rule holds on every agent and on `run`, `tui` and `session`: below `medium` codemux's MCP tool filter runs in front of the server and removes those tools, and no agent refuses the option for the lack of a per-tool setting ([the rule](cli.md#shared-launch-options)). Its scode argv adds two allows: the launch's private socket directory under `/tmp`, removed when the launch ends, and the Playwright browser install directory when it exists, read-only at every trust level because it holds executables that run outside the sandbox at other times. The server's registry of running browsers, which Playwright writes at launch and keeps in the default cache directory, is moved into the socket directory. The server runs with `--isolated` and `--no-sandbox`: Chromium's own sandbox cannot nest inside scode's, so scode is the only boundary around the browser. A `--sandbox-block` that overlaps either directory is refused. See the [option's rules](cli.md).

### Web fetch and search per level

What a `run` can do on the web at each level, from live runs through codemux on 2026-12-24. "works" means a run at that level made the tool call and it returned content. Every other entry is a gap in the parity cells `run.web-fetch.<level>` and `run.web-search.<level>`, and the [Harness limitations](harnesses.md#harness-limitations) table gives each reason.

| Harness | Tool | Read-only | Low | Medium | High |
| --- | --- | --- | --- | --- | --- |
| Claude, Z.AI | fetch, search | works | works | works | works |
| Cursor | fetch, search | works | works | denied | works |
| Kimi | fetch, search | works | works | works | works |
| Copilot | fetch | works | works | works | works |
| Copilot | search | no tool | no tool | no tool | no tool |
| Qwen | fetch | works | works | works | works |
| Qwen | search | no tool | no tool | no tool | no tool |
| Cline | fetch | works | denied | works | works |
| Cline | search | no tool | no tool | no tool | no tool |
| Gemini | fetch, search | not shown | not shown | not shown | not shown |
| Droid | fetch, search | not shown | not shown | not shown | not shown |
| OpenHands, Aider | fetch, search | no tool | no tool | no tool | no tool |
| OpenCode, Goose, Pi | fetch, search | not shown | not shown | not shown | not shown |
| Codex, Antigravity | fetch, search | not probed | not probed | not probed | not probed |

- Claude and Z.AI were shown on hermetic runs. A plain run was not probed here: under the strict sandbox the operator's own prompt hook could not be read and blocked the prompt.
- Cursor at `medium` asks for approval of each web call and a headless run has no one to answer. Only `--force` allows a fetch, and `--force` removes the review that defines `medium`. At `low`, a run on an operator configuration that has allow rules (`Shell(ls)`) or MCP servers keeps Cursor's default approvals, so those rules work and the web calls are rejected; `--hermetic` runs do not use that configuration.
- Cline at `low` asks for approval of every tool call on a terminal, and has one approval switch for all tools, so the fetch cannot be allowed alone.
- Copilot, Gemini and Qwen needed a grant from codemux below `high`: Copilot's URL permission, a Gemini policy rule for `web_fetch` at `read-only` and `low`, and Qwen's `--allowed-tools` for the two web tools at `read-only`, `low` and `medium`. File changes and shell commands keep each level's own gate. A session that asks its caller at `low` gets no such grant: the caller decides.
- "not shown" for Gemini and Droid: the tools are offered and the calls ran without a denial, but the result comes from the provider (Gemini) or from Factory (Droid), and the probes ran against a stand-in provider without those logins. For OpenCode, Goose and Pi no probe reached a tool call.
- Kimi, Copilot, Qwen and Cline were shown on Linux against a stand-in model: the model's choice of tool was scripted, and the tool ran for real.

### Medium shell execution

Claude and Z.AI headless `--auto medium` runs add `Bash` alongside the launch-directory `Edit` grant and web grants. Shell commands run inside the required scode sandbox. Persistent sessions retain their per-tool ceiling callback and receive no medium `Bash` grant.

For every harness, `--auto medium` runs edits and shell commands inside the required scode sandbox.

## Scode policy

Codemux maps read-only to scode `--ro` and other levels to `--rw`. Standard trust is the default at every autonomy level. Codex/OpenCode read-only filesystem mode is enforced explicitly. Harness state can remain writable in read-only mode.

| Option | Effect |
| --- | --- |
| `--sandbox-trust standard` | Default scode trust policy. |
| `--sandbox-strict` | Requires `--sandbox`. Deny-default filesystem access; keep project, system, scratch, detected harness state, and explicit grants. Overrides trusted's strict-off setting. Hook programs outside the project need the `sandboxAllowRo` list in the [configuration](configuration.md), and a strict TUI on macOS needs scode 0.7.1 or newer. Run, check, and session are certified live on every harness, and the TUI on every harness except droid, whose interactive launch asks for a Factory login no probe machine holds; see [strict limitations](harnesses.md#harness-limitations). |
| `--sandbox-trust trusted` | Broader trust under scode's policy; independent of autonomy. |
| `--sandbox-trust untrusted` | Scode's strict, no-network, scrubbed, read-only preset. Harness state is denied; persistent sessions refuse it. |
| `--sandbox-no-net` | Add network denial. Remote providers will generally be unreachable. |
| `--sandbox-provider-net` | Network denial with one way out: the model provider, through codemux's filtering proxy. See [provider-only network](#provider-only-network). |
| `--sandbox-login-store` | Opt in to eligible Claude/agy native login grants; off by default. User/global `sandboxLoginStore: true` also opts in. Every harness accepts it; others receive no native grant. |
| `--sandbox-no-login-store` | Deny native login grants regardless of opt-in; `sandboxNoLoginStore: true` has the same precedence. Untrusted, provider overrides, and Z.AI never receive the grant. |
| `--sandbox-scrub-env` | Scrub ambient environment. Codemux's deliberately injected variables use the conditional exemption below. |
| `--sandbox-account`, `--sandbox-account-id` | Request scode scratch accounting. Keep its output sink outside the child's writable area; hiding the variables is not protection against file tampering. |

Scode enforcement depends on the installed scode version and platform. The version check verifies the stated minimum, not every operating-system restriction; a prerelease of the minimum (for example `0.6.0-rc1` against the `0.6.0` floor) counts as below it, the same ordering harness versions follow. Harness-native enforcement also remains version-sensitive.

With scode 0.6.7+, executable exceptions use exact-file `--allow-ro` grants. Strict and untrusted executable checks accept them, and strict can read executables behind nested `env` wrappers outside system roots. Older scode has no read-only grant: a launch whose harness executable is inside a blocked operator store is refused with exit 64, because codemux never grants the executable writable, and strict refuses wrapped executables. Caller blocks and refusals for writable state covering executable code remain in force. Under `--sandbox-strict`, scode 0.6.7+ also receives read-only runtime grants: the nearest `package.json` above the project, OpenCode's `~/.opencode` install directory (a strict OpenCode launch from it is refused on older scode), the Python virtual environment of Aider and OpenHands, the directory of Cursor's executable, and Kimi's `~/.agents`. Strict's writable runtime grants cover Claude's macOS scratch directory, Goose's state directories, and the cache and state directory codemux keeps for strict OpenCode launches (never the operator's own). [Isolation](isolation.md) lists each grant and its conditions. `--print-sandbox` and `verify --show-scode` use the resolved scode version to select the policy. See [isolation](isolation.md#directory-and-login-requirements) for the remaining runtime limits.

### Conditional scode requirements

| Launch or feature | Requirement |
| --- | --- |
| Ordinary sandboxed launch | General scode minimum 0.2.0. |
| Any sandboxed launch on macOS | Scode 0.6.11 or newer. It denies the Mach services a keychain or authorization dialog is requested through (`com.apple.authd`, the security agent names, and `com.apple.securityd.xpc`) whenever the login-store grant is not applied, so a sandboxed harness cannot make macOS show a keychain dialog. Older versions refuse before any harness process starts; see [private homes and the macOS default keychain](isolation.md#private-homes-and-the-macos-default-keychain). |
| `tui --sandbox-strict` (or `--sandbox-trust untrusted`) on macOS | Scode 0.7.1 or newer. Through 0.7.0 the macOS strict profile refuses terminal control requests, so no TUI can set raw mode. An older scode refuses the launch with exit 64 before any harness process starts. Linux has no such floor. |
| Native login-store policy | Scode 0.6.8+ receives `--login-store` when the grant is effective, otherwise `--no-login-store`. Older scode receives neither flag. The grant is off by default. |
| Opted-in macOS launch with an existing `Library/Preferences/com.apple.security.plist` | Requires scode 0.6.7+ for `--allow-ro`. Older versions refuse the launch; codemux never falls back to a writable preference grant. |
| `--sandbox-strict` | The flag exists in scode 0.2.0. Live runtime grants were checked against scode 0.6.5 and 0.7.0 on macOS; accepting the flag does not certify a harness or customization. Ordinary OpenCode and Cursor launches (run, check, session) answered OK with 0.7.0. On 2026-12-09, run, check, and session answered OK with 0.7.0 for fourteen more harnesses, on Linux and macOS; [harness limitations](harnesses.md#harness-limitations) lists each probe and how it reached a model. |
| Any sandboxed Antigravity headless run, including API-key/file-token login | Scode 0.6.0 or newer. |
| Scrubbed launch whose injected environment carries its only credential, including provider overrides and Z.AI | A scode that documents `--keep-env` in help, introduced in 0.6.0. Missing support refuses before spawn. |
| Scrubbed launch without a required injected credential | Use `--keep-env` if supported; otherwise omit the unsupported flag and preserve the older scrub behavior. A plain macOS Claude launch is in this row: the `CLAUDE_SECURESTORAGE_CONFIG_DIR` it injects selects a Keychain item and is not a credential, so scode older than 0.6.0 still runs it. Under `--sandbox-trust untrusted` the selector is neither exempted nor passed to the child, since that trust level never receives the login store. |
| Launch without explicit scrub or untrusted trust | No `--keep-env` argument; it has no effect without scrubbing. |
| Scrub enabled only inside a scode config file | Codemux cannot observe it. Use `--sandbox-scrub-env` for automatic exemption handling or configure credential exemptions yourself. |

The exemption covers names injected by the adapter, not every ambient credential. The same policy applies to run, TUI, and session spawns. A `--pass-env` variable is not automatically exempt from scode's credential-pattern scrub.

Codemux removes ambient `SCODE_*` variables, except the accounting values it sets itself. It trust-checks both wrapper and harness executables and rejects known executable project configuration before launch. These checks do not make a same-user concurrent process or administrator-managed configuration untrusted to the operating system.

### What codemux runs outside the sandbox

Codemux itself runs as the operator, outside scode, and the working directory is writable by the sandboxed harness (and its content comes from the checkout). So codemux starts nothing there that the directory can steer:

- It never runs git. A session's derived `file_change` events come from a walk that lists and stats files ([sessions](sessions.md#file-changes)).
- Every probe (`<harness> --version`, `scode --version`, `scode --help`, `usagemux`) runs in `/`, not in the working directory, so a `bunfig.toml`, a `.env` or a version manager's project file there is not read by it. A harness started through a version manager's shim is therefore probed at the manager's global version, which can differ from the version the project file selects for the launch.
- A harness executable is refused when the path it was found at, or any link on the way to the file, lies inside the working directory, also when the link points at a trusted program outside it (`bin/opencode -> /bin/sh` in a project directory on `PATH`). The same rule holds for Aider's console script and the Python interpreter it names, for the isolated entry point and for the helper that asks Aider's or OpenHands's litellm for an endpoint.
- The litellm helper reads the files Aider itself would load from the working directory (`.aider.conf.yml`, `.env`, `.aider.model.settings.yml`) to name the run's endpoint. It parses them as data, with the network closed and Python started with `-I`; it starts no command they name.
- The programs left are the harness under scode, fixed system tools by absolute path (`ps`, on Linux `mkfifo`, and on macOS `id`, `dscl`, `plutil`, `getconf`), the Playwright MCP server of the Aider tool loop, which runs under scode like the harness, and the experiment MCP server the operator's spec names, which runs in the working directory as the spec's own program and is refused when its executable is inside that directory.

`tests/operator-exec-structure.test.ts` fails when a source file starts git or adds a captured command that runs in the working directory.

[Isolation](isolation.md) covers customization loading and tool restrictions. [Authentication](authentication.md) covers writable harness credentials.

Sources: [autonomy mappings](../src/autonomy.ts), [sandbox flags](../src/sandbox.ts), [enforced policy](../src/sandbox-policy.ts), [runtime compatibility](../src/cli-runtime.ts), [headless launch](../src/launch.ts).

## Provider-only network

`--sandbox-no-net` removes all network, which also cuts a harness off from
its model provider. `--sandbox-provider-net` is the mode for an agent run
whose own commands must have no network: the sandbox runs with the network
off, and the one way out reaches the harness's model provider and nothing
else.

```sh
codemux run -a claude -s --sandbox-provider-net --auto medium -p "..."
```

How it works:

- scode 0.7.0 or newer runs the sandbox with the network off and one
  loopback port open (`--net-proxy-port`; on Linux the port is relayed to a
  Unix socket by a helper inside the sandbox). An older scode is refused.
- Codemux runs a filtering proxy in its own process, outside the sandbox,
  behind that port. The proxy forwards a connection only when its target is
  on the run's provider list. Every other target gets `403`.
- For an HTTPS tunnel the proxy also reads the server name in the client's
  TLS handshake, which travels in the clear, and passes the tunnel only
  when that name is the host the tunnel was asked for. A handshake that
  names another host, names none (except to an IP address), or hides its
  name with Encrypted Client Hello is reset. Providers sit behind shared
  front ends that pick the site by that name: without this check a request
  for `api.openai.com` whose handshake named `example.com` reached
  `example.com` (shown on 2026-12-06). Nothing after the handshake is read
  or decrypted.
- The child gets `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY` (and the lowercase
  forms) set to `http://127.0.0.1:<port>`, and `NO_PROXY` emptied. Under
  `--sandbox-scrub-env` these names ride scode's `--keep-env`.
- There is no name resolution inside the sandbox. Clients ask the proxy by
  host name.
- When the proxy refused anything, codemux prints one line on stderr at the
  end of the process with the count and the targets, for example
  `codemux: --sandbox-provider-net refused 2 connection(s) outside the provider list: example.com:443, pypi.org:443`.
  A tunnel to a listed host whose handshake named another one appears as
  `api.openai.com:443: the TLS handshake names example.com`.

The provider list:

| Harness | Reachable hosts (port 443) |
|---|---|
| Claude | `api.anthropic.com`, `platform.claude.com` (not `platform.claude.com` for a headless launch that shares the Keychain login on macOS: see [the refresh guard](authentication.md#automation-and-the-shared-claude-login)) |
| Z.AI | `api.z.ai` |
| Codex | `chatgpt.com`, `auth.openai.com`, `api.openai.com` |
| Cursor | `api2.cursor.sh`, `api2direct.cursor.sh` |
| Droid | `api.factory.ai`, `api.workos.com` |
| Qwen | `dashscope.aliyuncs.com`, `coding.dashscope.aliyuncs.com`, `chat.qwen.ai` |
| Kimi | `api.kimi.com`, `auth.kimi.com` |

Nine harnesses have no list of their own. For them the mode needs a
[provider override](provider-overrides.md) and is refused without one
(exit 64, with the reason):

- Antigravity and Gemini reach their provider through `googleapis.com`
  hosts. Those share Google's front end with other Google services, and
  that front end answers for another service even when the TLS handshake
  names the allowed host: on 2026-12-06 a request to
  `oauth2.googleapis.com` with the HTTP header `Host: www.google.com` was
  answered by `www.google.com`. The header is inside TLS, where the proxy
  cannot read it, so the proxy cannot keep such a run to the provider.
- Copilot reaches its provider through `api.github.com`, which also serves
  the content of public repositories.
- OpenCode, Pi, Goose, Aider, OpenHands, and Cline serve several providers,
  and codemux cannot tell which host a run will use.

With a provider override, the list is the override's endpoint alone (its
host and port, `http` or `https`) for every harness. The list is fixed
before the launch, from the override the adapter resolved.

`--print-sandbox` and `verify --show-scode` start no proxy. They print
`--net-proxy-port <proxy-port>` (and on Linux `--net-proxy-socket
<proxy-socket>`) in place of the values a real launch gets. `verify`
previews every harness without a provider override, as it does for its
other rows, so a harness that needs one under the mode shows as
unavailable there even when the environment carries one.

What was run and what was not (2026-12-06, macOS, scode 0.7.0):

- Claude 2.1.325, Z.AI, and Codex 0.172.0 completed a model call under the
  mode. In the same runs `curl https://example.com` failed with the proxy's
  403, `pip download` failed, and name resolution failed. A Z.AI session
  was created and resumed under the mode. In the Codex run a `curl` that
  asked for `api.openai.com` and named `example.com` in its handshake was
  reset.
- The lists of the other harnesses come from a reading of each harness's
  own code and were not run. A harness that needs a host missing from its
  list fails to reach it; the refusal line names the host.
- On Linux the scode side passed its runtime tests in CI. No harness was
  run under the mode on Linux.

Limits:

- The agent's own commands inherit the proxy variables, so they can reach
  the same provider hosts. A host on the list is reachable for every use of
  it, including sending data to it.
- A harness's telemetry and update hosts are not on the list. Their
  requests are refused and show up in the refusal line (Claude's telemetry
  host, for example). The runs above completed regardless.
- A client that ignores the proxy variables has no network at all.
- The loopback interface of the host is not reachable either, so the
  experiment MCP relay and `--enable-playwright-mcp` setups that need a
  local server are refused or fail as they do under `--sandbox-no-net`.
- On macOS any local process can connect to the proxy's loopback port while
  the run lasts. It reaches only the hosts on the list.
- The proxy checks the host of the request and the server name of the TLS
  handshake. It cannot read the HTTP `Host` header inside TLS. A front end
  that serves another site for a foreign `Host` header under the allowed
  server name would let a client through. Measured on 2026-12-06 with
  `Host: example.com`: the front ends of `api.anthropic.com`,
  `platform.claude.com`, `api.openai.com`, `auth.openai.com`,
  `chatgpt.com` and `api.kimi.com` answered 403, `api.z.ai` 421, and
  `api2.cursor.sh`, `api.factory.ai` and `dashscope.aliyuncs.com` 404.
  Google's answered 200, which is why Antigravity and Gemini have no list.
  An override's endpoint was not measured; that is the operator's host.
- The provider itself is reachable, with everything it offers. A provider
  whose model can search or fetch the web on its own servers still can;
  turn that off where the harness allows it (`--no-web`, `--tools`).
- The proxy connects to the provider hosts directly. A proxy named in
  codemux's own environment (`HTTPS_PROXY` and the like) is not used;
  codemux says so once on stderr. On a network that allows no direct
  connection the mode cannot reach the provider.
- Codex's native cost is not read under the mode, as under
  `--sandbox-no-net`: `cost_usd` stays null and the list-price estimate
  applies.
- An `http://` provider override: the proxy forwards the request with its
  path in the request line, a `Host` header rebuilt from the checked URL,
  `Connection: close`, and exactly the body its `Content-Length` states,
  so the endpoint gets one request per connection and a client can
  neither name another virtual host of that server nor append a second
  request. A request with a chunked body is refused (`411`), and so is
  one whose header lines are not strictly framed (`400`). An `http://` endpoint is reached by plain HTTP only and an
  `https://` endpoint by a tunnel only.
- Copilot's `--result-json` is refused under the mode, as under
  `--sandbox-no-net`.
- On Linux another sandbox of the same user that can see the proxy's
  socket could use the proxy while the run lasts. Codemux puts the socket
  in `XDG_RUNTIME_DIR` when that is set, which scode does not bind into a
  sandbox without network, and in the temporary directory otherwise.
- An `http://` provider override on Linux: a reply cut by an upstream
  error reaches the harness as the end of the stream, because the Linux
  path runs over a Unix socket, which has no reset. A reply with a length
  or chunked encoding shows the cut; TLS always does.
- `check --session` refuses the flag: the session canary runs with its own
  sandbox options.

The call ledger records a run under the mode with `sandbox_no_net: true`
and `sandbox_provider_net: true`; the second field is absent on every
other record.

Sessions record the mode. A session created with `--sandbox-provider-net`
resumes with it or with `--sandbox-no-net`, never with the network on, and
after a resume with `--sandbox-no-net` it may still resume with
`--sandbox-provider-net`. A
session created with `--sandbox-no-net` cannot resume with
`--sandbox-provider-net`: that would add a route it never had.
