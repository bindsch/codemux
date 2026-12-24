---
read_when: "Checking config keys, defaults, aliases, or environment precedence."
---
# Configuration

Codemux reads `$XDG_CONFIG_HOME/codemux/config.yaml` when XDG_CONFIG_HOME is
absolute. Otherwise it reads `~/.config/codemux/config.yaml`. The home is an
absolute HOME or, when HOME is empty or unset, an absolute USERPROFILE.
A nonempty relative HOME selects the operating system's home fallback,
even when USERPROFILE is absolute. A relative USERPROFILE also uses that fallback.
Relative XDG_CONFIG_HOME is ignored.

```yaml
defaultAgent: claude
sandboxLoginStore: false
sandboxNoLoginStore: false
claudeSharedLoginConcurrency: 2
sandboxAllowRo:
  - /opt/tools/hooks
models:
  my-alias:
    claude: sonnet
    droid: claude-sonnet-5
quota:
  minRemainingPercent: 10
  weeklyWarnUsedPercent: 50
  timeoutSeconds: 60
  spendsFrom:
    opencode: claude
```

The UTF-8 YAML file is limited to 1 MiB. Its only top-level keys are
`defaultAgent`, `models`, `quota`, `sandboxLoginStore`, `sandboxNoLoginStore`, `claudeSharedLoginConcurrency`, and `sandboxAllowRo`. An empty file uses defaults. The default
agent is `claude`. Unknown keys, invalid types, invalid agents, malformed YAML,
and oversized files fail commands that need configuration. Help, version, and
`doctor` remain available for recovery.

`sandboxLoginStore` is a boolean, false by default. Set it to true in this user/global config to opt in to native login-store grants on run, session, tui, and check. `--sandbox-login-store` opts in for one invocation. Project configuration cannot enable the grant. Removing the key restores the default denial for new launches and new sessions. It does not revoke a grant a session already recorded: a resumed session keeps its recorded grant whatever the config says, so a session created with the grant still receives it after the key is removed. Resume it with `--sandbox-no-login-store` to remove the grant from that session ([sessions](sessions.md)).

`sandboxNoLoginStore` is also a boolean, false by default. Either `sandboxNoLoginStore: true` or `--sandbox-no-login-store` denies the grant, even if the opt-in flag or config is true. Untrusted trust, provider overrides, and Z.AI never receive the grant. Both options are accepted for every harness; they have no grant effect without sandboxing or on harnesses without native login grants. See [native login-store exposure](isolation.md#native-login-store-exposure) before opting in.

`claudeSharedLoginConcurrency` is a whole number from 0 to 1024. Unset, no limit applies to a launch behind the refresh guard, and 2 applies to a launch without it. On macOS it limits how many headless Claude launches (`run` and `check`) that share the operator's Keychain login run at once, across all codemux processes of the user. A launch over the limit waits inside its own `--timeout` and is refused with exit 64 when the timeout ends first. 0 removes the limit. The environment variable `CODEMUX_CLAUDE_SHARED_LOGIN_CONCURRENCY` overrides the setting for one process; a value that is not a whole number in that range is refused with exit 64. Launches whose child receives `CLAUDE_CODE_OAUTH_TOKEN` or an API key, Z.AI, provider overrides, and sandboxed launches without the login-store grant are not counted. See [automation and the shared Claude login](authentication.md#automation-and-the-shared-claude-login).

`sandboxAllowRo` is a list of absolute paths, empty by default. Every sandboxed run, session, tui, and check passes each existing path to scode as `--allow-ro`: processes in the sandbox can read and execute files there and cannot write them. Use it for programs a harness starts from outside the project and its own state directory, such as hook scripts, which `--sandbox-strict` otherwise denies. Name the program directory, not a parent: the filesystem root, the account home, and any directory that holds the home are refused with exit 64. A path that does not exist is skipped. A path under a `--sandbox-block`, or one that holds a block, is not granted. Launches that run without the operator's customization take none of the list: `--hermetic`, `--experiment-mcp`, `--experiment-project-settings`, a session with `--harness-home`, and the scratch homes of `check --hermetic`. The listed directories may hold instruction files, and such a launch loads no operator hooks. `--sandbox-trust untrusted` takes none either. A launch whose HOME is a private directory (every sandboxed agy run) takes no path beneath the account home. The list needs scode 0.6.7 or newer; with an older scode a sandboxed launch is refused only when a listed path would be granted. A list whose paths are all missing, blocked, already covered by another grant, or not taken by the launch refuses nothing. The grant is read-only, but everything in a listed directory becomes readable to the agent, so do not list a directory that holds secrets.

An alias matches `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`. Its value maps supported
agent IDs to model names. User mappings merge with built-in mappings per alias
and agent. Model names must have 1–256 UTF-8 bytes, no surrounding whitespace,
and no control, format, or surrogate characters. A recognized alias without a
mapping for the requested agent is an error; an unrecognized alias is treated
as a literal model name. `codemux doctor` lists effective alias names and agents.

## Quota gate policy

The `quota` key configures the pre-launch quota gate
([quota and subscription usage](quota.md#quota-gate)) that `run`, `check`,
`tui`, and `session` apply. An absent key means the defaults below;
`quota: false` disables the gate globally. Settings merge over the defaults
per field. `minRemainingPercent` and `weeklyWarnUsedPercent` are numbers from
0 to 100. `timeoutSeconds` is an integer number of seconds from 1 to 300
(0 and fractions are refused: the gate hands the value to the process runner
as milliseconds, and an invalid one must fail the launch, not disable the
gate); it is one number for every agent or a per-agent map whose `default`
key carries the fallback and whose other keys are agent IDs. The default is
60 seconds: a provider that answers slower than that is treated as unreadable,
and slow providers have measured around 31 seconds. `spendsFrom` maps an
agent to the usagemux client whose subscription its launches actually spend
from — `spendsFrom: { opencode: claude }` gates an opencode launch on
claude's windows — with unknown agents or invalid clients refused at load.
Per-invocation flags `--quota-ceiling` and `--no-quota-gate` override
the config for one launch. The gate measures the agent's native account; a
validated provider override in force for the agent
(`CODEMUX_<AGENT>_PROVIDER_*` with a base URL, on a harness that carries
overrides) routes the spend elsewhere, so the gate does not apply and codemux
prints one stderr line saying so.

## Defaults and precedence

An explicit `--agent` overrides `defaultAgent`. An explicit `--model` resolves
through the effective alias map. Without it, the adapter or harness selects its
default model. Provider routing can supply a model and has its own validated
[override rules](provider-overrides.md).

Built-in aliases are `sonnet`, `opus`, `haiku`, `gpt5`, `gpt5-codex`,
`gpt53`, `gemini-pro`, and `gemini-flash`. They are not universal model names.

| Alias | Built-in mappings |
|---|---|
| `sonnet` | Claude/Z.AI: sonnet; Droid/Copilot: claude-sonnet-5; Cursor: claude-sonnet-5-high |
| `opus` | Claude/Z.AI: opus; Droid: claude-opus-5; Copilot: claude-opus-4.8; Cursor: claude-opus-5-high |
| `haiku` | Claude/Z.AI: haiku; Droid: claude-haiku-4-5-20251001; Copilot: claude-haiku-4.5 |
| `gpt5` | Codex: gpt-5.6; Droid/Copilot: gpt-5.6-sol; Cursor: gpt-5.6-sol-medium |
| `gpt5-codex`, `gpt53` | Codex/Droid/Copilot/Cursor: gpt-5.3-codex |
| `gemini-pro` | Droid/Gemini/Copilot: gemini-3.1-pro-preview; Cursor: gemini-3.1-pro |
| `gemini-flash` | Droid/Gemini/Copilot: gemini-3.6-flash; Cursor: gemini-3.6-flash-high |

## Environment

Child environments remove known code-loader and sensitive variables.
`--pass-env NAME,OTHER_NAME` allows named variables through codemux's filter;
it does not promise that scode's separate scrub policy will preserve them.
At most 64 names are accepted. Each must match `[A-Za-z_][A-Za-z0-9_]*`.
Do not put values in this option.

[Provider overrides](provider-overrides.md) use dedicated
`CODEMUX_<AGENT>_PROVIDER_*` variables.
[Authentication](authentication.md) defines credential inputs and native login selection.
[Results and usage](results-and-usage.md) defines `CODEMUX_CALL_LOG`.
[Harnesses](harnesses.md) documents harness-specific entry and home controls.

The packaged `scripts/aliases.sh` provides `codemux-claude` and
`codemux-droid` sandboxed TUI wrappers:

```sh
source ./scripts/aliases.sh
codemux-claude
```

They retain the default `read-only` autonomy.
