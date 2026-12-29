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
defaults:
  claude: { follow: opus, skip: ["5.6"] }
  codex: { hold: gpt-6-astra }
sandboxLoginStore: false
sandboxNoLoginStore: false
models:
  my-alias:
    claude: sonnet
    droid: claude-sonnet-5
runSlots: 8
quota:
  minRemainingPercent: 10
  weeklyWarnUsedPercent: 50
  timeoutSeconds: 60
  spendsFrom:
    opencode: claude
```

The UTF-8 YAML file is limited to 1 MiB. Its only top-level keys are
`defaultAgent`, `defaults`, `models`, `quota`, `runSlots`, `sandboxLoginStore`, and `sandboxNoLoginStore`. An empty file uses defaults. The default
agent is `claude`. Unknown keys, invalid types, invalid agents, malformed YAML,
and oversized files fail commands that need configuration. Help, version, and
`doctor` remain available for recovery.

`sandboxLoginStore` is a boolean, false by default. Set it to true in this user/global config to opt in to native login-store grants on run, session, tui, and check. `--sandbox-login-store` opts in for one invocation. Project configuration cannot enable the grant. Removing the key restores the default denial for new launches and new sessions. It does not revoke a grant a session already recorded: a resumed session keeps its recorded grant whatever the config says, so a session created with the grant still receives it after the key is removed. Resume it with `--sandbox-no-login-store` to remove the grant from that session ([sessions](sessions.md)).

`sandboxNoLoginStore` is also a boolean, false by default. Either `sandboxNoLoginStore: true` or `--sandbox-no-login-store` denies the grant, even if the opt-in flag or config is true. Untrusted trust, provider overrides, and Z.AI never receive the grant. Both options are accepted for every harness; they have no grant effect without sandboxing or on harnesses without native login grants. See [native login-store exposure](isolation.md#native-login-store-exposure) before opting in.

An alias matches `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`, except `harness-default`, which is
reserved: it means that codemux passes no model. Its value maps supported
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

## Run slots

`runSlots` caps how many `codemux run` launches this user runs at once on the
machine, across every caller: an integer from 1 to 256. Absent means no cap.
Before it launches, a run takes one of that many slot files under an
exclusive `flock` and holds it until the launch ends. The files live in
`~/Library/Application Support/codemux/run-slots/` on macOS, under the
account's home from the user database. On Linux they live in
`codemux-run-slots/` in the user's runtime directory (`/run/user/<uid>`, on
local disk) when it exists and is the user's own. Otherwise they live in
`~/.local/state/codemux/run-slots/<host name>/`, under the account's home from
`/etc/passwd` or, for a user who is not listed there, from `getent passwd`.
With neither, a capped run warns and launches without the cap. No other user
can create either directory first. The location does not follow `$HOME` or an
XDG variable, so runs with a private HOME share the same pool. The host name
keeps a home directory shared over NFS from joining several hosts into one
pool. systemd removes the runtime directory when the user's last login
session ends, so runs that continue after it no longer count toward the cap;
where that matters, or where the home directory is slow or full, name a
directory on local disk with `CODEMUX_RUN_SLOT_DIR` (below) in every caller.
(A macOS account whose home is on a network volume would share the pool; that
setup is not supported for the cap.)
On Linux the lock comes from glibc's `libc.so.6` or, on musl systems such
as Alpine, from `libc.so`. Windows has no `flock`: there every capped run warns that slots are
unavailable and launches without the cap. The cap itself comes from the
configuration the caller reads, which follows `$HOME`: a caller whose
private home has no configuration with `runSlots` (and no
`CODEMUX_RUN_SLOTS`) is not capped. The kernel drops the lock when the process
dies, so a crashed run never keeps a slot.

When every slot is taken, the run prints one stderr line and waits. The wait
counts against `--timeout`: the launch gets only the time left, and a run
with no time left exits 124 without launching. As on any run, codemux's own
preparation between that point and the harness's start (such as the
sandbox's version probe, which has its own bound) is outside `--timeout`, so
a run that waited ends no later than the same run without the cap would. Under `--result-json` that
run prints codemux's own envelope, since no harness ran:
`{"is_error": true, "result": null, "codemux": {...}}`, whose `codemux` block
has every field of a harness run's block (`model`, `model_alias` and `labels`
as requested, the others null or empty, `truncated: false`), with
`failure_code: "run_slot_timeout"` and `timeout_seconds` set to the timeout.
When the slot came in time but the quota check after the wait used the rest
of the timeout, the code is `preflight_timeout` and stderr says so.
The harness version is checked before the wait, with its usual timeout. A
run that waited then compares the harness binary with the one it checked
(inode, size, and modification time); when it changed or disappeared, as
during an upgrade, the run is refused (exit 64) and can simply be started
again to check the new version.
A run that waited checks the quota gate again before it launches, since
another run may have spent the headroom meanwhile. That check takes a new
reading: it skips codemux's own snapshot cache and sets
`USAGEMUX_CACHE_TTL=0` so usagemux 1.2.0+ skips its shared cache (older
usagemux has none and ignores the variable). The query, including up to
3 s for stopping a usagemux that does not exit, ends within the run's time
left, and usagemux's provider timeout leaves its usual 5 s for setup and
shutdown inside that. With under 9 s left, the run warns and keeps the
earlier check. A run
whose slot files failed also checks again, since the failure may have come
after a wait.
`--print-sandbox` takes
no slot and prints the command of a run that holds one. `session`, `tui`, and `check` are not capped.

While a run holds a slot, it exports `CODEMUX_RUN_SLOTS=0` to its agent, so
a `codemux run` the agent starts is not capped and cannot wait for the slot
its own parent holds. The variable is passed through `--keep-env`, so
`--sandbox-scrub-env` and scode's untrusted preset keep it (an scode too
old for `--keep-env` drops it, and a nested run there waits for a slot).

The directory is created with mode 0700, and one owned by another user is
refused. Slot files are opened without following links and must be regular
files. When the slot files cannot be used, the run prints a warning and
launches without the cap.

`CODEMUX_RUN_SLOTS` overrides the key for one caller: an integer from 1 to
256, or `0` or `off` for no cap. An empty value is the same as unset. Any
other value is refused.

`CODEMUX_RUN_SLOT_DIR` puts the slot files in another directory, which must
be an absolute path (a relative one is refused). Runs that name the same
directory share one pool; tests use it to stay out of the user's real pool.
codemux creates that directory with mode 0700 when it is missing but never
changes the mode of one that exists: an existing directory with any other
mode is treated as unusable (a warning and an uncapped launch). The default
directory, by contrast, is repaired to 0700.

## Defaults and precedence

An explicit `--agent` overrides `defaultAgent`. An explicit `--model` resolves
through the effective alias map. Without it, codemux passes a
[default model](#default-models). Provider routing can supply a model and has
its own validated [override rules](provider-overrides.md).

Built-in aliases are `sonnet`, `opus`, `haiku`, `gpt5`, `gpt5-codex`,
`gpt53`, `gemini-pro`, and `gemini-flash`. They are not universal model names.

| Alias | Built-in mappings |
|---|---|
| `sonnet` | Claude/Z.AI: sonnet; Droid/Copilot: claude-sonnet-5; Cursor: claude-sonnet-5-high |
| `opus` | Claude/Z.AI: opus; Droid: claude-opus-5; Copilot: claude-opus-4.8; Cursor: claude-opus-5-high |
| `haiku` | Claude/Z.AI: haiku; Droid: claude-haiku-4-5-20251001; Copilot: claude-haiku-4.5 |
| `gpt5` | Codex: gpt-5.6-luna; Droid/Copilot: gpt-5.6-sol; Cursor: gpt-5.6-sol-medium |
| `gpt5-codex`, `gpt53` | Codex: gpt-5.6-luna; Droid/Copilot/Cursor: gpt-5.3-codex |
| `gemini-pro` | Droid/Gemini/Copilot: gemini-3.1-pro-preview; Cursor: gemini-3.1-pro |
| `gemini-flash` | Droid/Gemini/Copilot: gemini-3.6-flash; Cursor: gemini-3.6-flash-high |

The versions come from the same table as the default models. `opus`, `sonnet`,
and `haiku` are Claude Code's own names on Claude and Z.AI, so there Claude Code
or Z.AI picks the version.

Cursor saves the model of a launch: `codemux run -a cursor -m <model>` also
changes the model that Cursor uses the next time you start it. Cursor's CLI
writes the model of `--model` to `cli-config.json` at every start (read in
cursor-agent 2026.12.23, `initializeModels`), and it has no option for one run
only. codemux does not write the old value back, because parallel runs and your
own Cursor share that file. To restore your model, use `/model` in Cursor.

## Default models

codemux chooses the model of every launch without `-m`, on `run`, `tui`,
`session`, and `check`. A harness's own default can change without notice; the
codemux default changes only with a codemux release or your configuration. The
launch line on stderr names the model and its source:

```text
Running with claude (model: claude-opus-5-6, codemux default) (sandboxed)...
```

The first of these that applies decides:

1. `-m <model>`. `-m harness-default` passes no model, so the harness uses its own default (on Z.AI, `run` and `tui` send the `opus` alias). With a provider override, the override's model still applies.
2. A [provider override](provider-overrides.md). It names its model. No default below applies to an override, and one without a model is refused as before.
3. The recorded model, when a session is resumed. No default changes the model of an existing session. A session recorded without a model gets none.
4. `defaults` in the project's `.codemux.yaml`.
5. `defaults` in your `config.yaml`.
6. The shipped default.

| Agent | Shipped default | Families for `follow` |
|---|---|---|
| `agy` | gemini-4-neon | `neon`: 4 |
| `claude` | claude-opus-5-6 | `opus`: 5.6, 5.5; `sonnet`: 5.5; `haiku`: 5.5, 4.5 |
| `codex` | gpt-6-astra | `astra`: 6; `luna`: 6; `gpt5`: 5.6; `gpt5-codex`: 5.6 |
| `droid` | gpt-5.6-sol | `gpt5`: 5.6; `gpt5-codex`: 5.3; `opus`: 5; `sonnet`: 5; `haiku`: 4.5; `gemini-pro`: 3.1; `gemini-flash`: 3.6 |
| `kimi` | kimi-code/k3.1-pro | `pro`: 3.1 |
| `zai` | glm-5.3 | `glm`: 5.3 |
| `copilot` | none | `sonnet`: 5; `opus`: 4.8; `haiku`: 4.5; `gpt5`: 5.6; `gpt5-codex`: 5.3; `gemini-pro`: 3.1; `gemini-flash`: 3.6 |
| `cursor` | none | `opus`: 5; `sonnet`: 5; `gpt5`: 5.6; `gpt5-codex`: 5.3; `gemini-pro`: 3.1; `gemini-flash`: 3.6 |
| `gemini` | none | `gemini-pro`: 3.1; `gemini-flash`: 3.6 |
| `opencode` | none | `zhipu-glm`: 5.3 |
| `aider`, `cline`, `goose`, `openhands`, `pi`, `qwen` | none | none; use `hold` |

A harness has no shipped default when the login, the plan, or the harness's
own settings decide which models exist. codemux then passes no model, and
prints a note that names the key to set.

The shipped names are the vendor's own, so codemux withholds the shipped default
and prints a note when one of these can send the harness to another endpoint:

- Claude: `ANTHROPIC_BASE_URL` or `CLAUDE_CODE_USE_*`, as a variable the harness
  gets or under `env` in the user's `settings.json`. A project's Claude settings
  are not read.
- Codex: `OPENAI_BASE_URL`, or `model_provider` or `openai_base_url` in the
  user's `config.toml`, also in the selected profile. A project's Codex
  configuration is not read.
- Kimi: `KIMI_MODEL_BASE_URL`, or a `default_model` in `config.toml` that
  another provider than Kimi's own sign-in serves.

A new `--harness-home` directory gets the login part of your Kimi
`config.toml`, so your file counts until that directory has its own. Your file
does not count where the harness gets a private configuration without it: every
hermetic Codex launch, hermetic Claude sessions, and Claude runs with
`--experiment-project-settings`.

A configuration file that cannot be read has the same effect. Configured
defaults still apply. For any other gateway, set `defaults` yourself.

### The `defaults` key

```yaml
defaults:
  claude: { follow: opus, skip: ["5.6"] }  # the newest tested version not skipped
  codex: { hold: gpt-6-astra }             # exactly this until you change it
  kimi: kimi-code/k3.1-pro                 # the same as hold
  opencode: harness-default                # pass no model
```

- `follow` names a family from the table. Without it, `skip` applies to the agent's shipped family.
- `skip` lists version labels in quotes. A label codemux does not know is accepted, because it can name a future or a retired version; `doctor` prints a note about it.
- `hold` takes what `-m` takes: a model name, an alias, or `harness-default`.

`follow` or `skip` together with `hold`, an unknown agent or family, and a
`skip` that leaves no version are configuration errors. `codemux doctor`
prints the default of every harness in the current directory and its source.

### Project defaults

A repository can hold a `.codemux.yaml` with the same `defaults` key. codemux
takes the nearest one from the launch's `--cwd` up to the git root. Outside a
git repository it looks only in that directory itself. An entry replaces your
own entry for that agent; other agents keep yours.

The file is repository content, so codemux does not trust it:

- `defaults` is the only key. Any other key refuses the launch, so a repository cannot change the sandbox, the quota gate, aliases, or autonomy.
- It is limited to 64 KiB, and a link that leads out of the repository is refused.
- A model name consists of ASCII letters, digits, and `@ . _ : / + , = [ ] -`, and starts with a letter, a digit, or `@`.

A repository can therefore choose a more expensive model. The launch line shows
it, and `-m` outranks it. `--hermetic` runs, checks, and sessions do not read
the file, and neither does a launch with `-m` or with a provider override.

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
