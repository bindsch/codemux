# codemux

One CLI for AI coding agents. Run a prompt, start an interactive harness, or
exchange JSONL messages with a resumable session. Codemux normalizes launch
options, autonomy, results, and reported usage.

Native login-store access is off by default. On macOS, opt in for sandboxed Claude or agy with `--sandbox-login-store` or user/global config `sandboxLoginStore: true`. With this grant, every process inside the sandbox can read Keychain items whose access list trusts `/usr/bin/security` without a dialog. This includes the harness's own login and refresh token, and tokens other tools stored through `security`, for example a GitHub CLI token. Every process can read and copy `login.keychain-db`, which is encrypted with the account login password, and attack it offline. It can also create, modify, or delete files in `Library/Keychains`. The optional `Library/Preferences/com.apple.security.plist` is read-only when it exists, so the sandbox cannot change the default keychain or search list through that preference file. This is not per-item Keychain isolation.

`--sandbox-no-login-store` or `sandboxNoLoginStore: true` overrides any opt-in. Without the grant, codemux omits native login-store access and Claude's plaintext credential, staged-file, and refresh-lock grants. A Keychain login cannot then be used inside this sandbox; native file login or refresh that needs these grants also stops working. A supported API key or provider override can supply authentication instead. `--sandbox-trust untrusted`, provider overrides, and Z.AI never receive native login-store grants, even with opt-in; untrusted also disables networking and is refused for persistent sessions. With the grant, the harness can use and refresh its existing login in place: codemux does not read, copy, or change the macOS login and never runs `security`.

Upgrade from 2.0.3: codemux previously read the Keychain and copied a short-lived Claude access token on every launch. Version 2.0.4 never reads it. Sandboxed macOS Claude and agy need the explicit opt-in above to use Keychain authentication. Without it, stderr reports an inaccessible login every launch, once per session, including when redirected; it does not claim logout. Native authentication advice repeats the denied-grant limitation. See [authentication](https://github.com/bindsch/codemux/blob/main/docs/authentication.md).

## What it does

- Launches 16 harnesses with normalized options and autonomy; every adapter
  also returns structured `--result-json` results.
- `--events-out <path>` saves a run's event stream while it goes: normalized
  events (messages, tool calls, tool results, usage) in one file and the
  harness's own lines in `<path>.native`
  ([events-out](https://github.com/bindsch/codemux/blob/main/docs/events-out.md)).
- Hermetic runs keep the operator's settings, memory, skills, and hooks out
  of a launch — a project's own rules are suppressed too; only
  `--experiment-project-settings` loads them back
  ([isolation](https://github.com/bindsch/codemux/blob/main/docs/isolation.md)).
- Every launch below high autonomy runs under the scode sandbox;
  `--print-sandbox` prints the exact sandbox argv without launching.
- Resumable JSONL sessions for 16 agents, with explicit shutdown,
  permission policy, and a per-session isolated home.
- An experiment MCP server: an authenticated loopback relay that records every
  harness exchange and verifies the harness delivered the bytes it reported.
- A pre-launch quota gate consults usagemux and refuses when a usage window is
  nearly spent.

## Install

The current release is 2.2.0; the
[changelog](https://github.com/bindsch/codemux/blob/main/CHANGELOG.md) lists
every earlier one. Normal execution uses the scode sandbox by default. Install
scode and an authenticated harness before running a prompt. Homebrew installs
scode and Bun as dependencies:

```sh
brew install bindsch/tap/codemux
codemux doctor
```

`codemux doctor` is the free machine check: one row per installed harness
with its version verdict, login state, usage window, and the fix for anything
broken ([machine check](https://github.com/bindsch/codemux/blob/main/docs/machine-check.md)).

The maintained bottle targets Apple Silicon macOS (the formula's
`arm64_golden_gate` platform). For a source installation on macOS or Linux:

```sh
git clone https://github.com/bindsch/codemux.git
cd codemux
bun install --frozen-lockfile
bun link
```

Source installs require Bun 1.4.4 or newer and
[scode](https://github.com/bindsch/scode). See the
[installation guide](https://github.com/bindsch/codemux/blob/main/docs/installation.md)
for platform requirements and upgrades.

## First run

With Claude Code installed and authenticated:

```sh
codemux run -a claude -p "Reply with OK."
codemux run -a claude -f prompt.md --result-json
```

The default autonomy is `read-only`. Use `--auto low`, `medium`, or `high`
when the task needs more access. `--no-sandbox` requires `--auto high`.

## First session

A session reads JSONL requests on stdin and writes JSONL events to stdout.
EOF drains accepted work and closes the session:

```sh
printf '%s\n' '{"type":"user","text":"Reply with OK."}' |
  codemux session -a claude --shutdown-grace 120
```

This example allows 120 seconds to drain the prompt after EOF. Clients that
need longer should keep stdin open until `turn_completed`, then send shutdown.
Save the `session_id` from `session_started`. Resume it with
`codemux session -a claude --resume <session-id>`. See the
[session guide](https://github.com/bindsch/codemux/blob/main/docs/sessions.md)
for explicit shutdown and resume examples, and the
[protocol reference](https://github.com/bindsch/codemux/blob/main/docs/session-protocol.md)
for complete event schemas.

## Commands

| Command | Purpose |
|---|---|
| `run` | One non-interactive prompt |
| `tui` | Interactive harness |
| `session` | Multi-turn JSONL protocol |
| `complete` | Hosted chat completions with spend caps and a call ledger |
| `check` | Real model probes; consumes provider quota |
| `calls` | Local call ledger and selected-record totals |
| `usage` | Optional subscription reporting through usagemux |
| `list`, `doctor` | Installed harnesses, diagnostics, and alias names |
| `autonomy`, `verify` | Policy mappings and static wiring checks |

Every command accepts `--help`. The
[CLI reference](https://github.com/bindsch/codemux/blob/main/docs/cli.md)
lists options, defaults, incompatibilities, and exit codes.

## Essential limits

- Hermetic mode suppresses specified automatic customization loading. It does
  not make a result reproducible from a prompt alone. See
  [isolation and persistence](https://github.com/bindsch/codemux/blob/main/docs/isolation.md).
- Two carriers place the prompt in process arguments, where process inspection
  can read it: Kimi for an inline `-p` prompt of at most 32 KiB, and the legacy
  `qwen-coder` fallback. A Kimi prompt read from a file or stdin is sent on
  stdin at any size. See
  [prompt transport](https://github.com/bindsch/codemux/blob/main/docs/cli.md#prompt-input).
- A run's null codemux session ID is not a guarantee that the upstream harness
  retained no state. Resume requires a trustworthy registry entry and usable
  harness state.
- Usage fields can be unknown. Filtered ledger totals describe selected records;
  they are not necessarily usage incurred during the selected interval. See
  [results and usage](https://github.com/bindsch/codemux/blob/main/docs/results-and-usage.md).

## Documentation

The [documentation index](https://github.com/bindsch/codemux/blob/main/docs/index.md)
separates current guides, references, contributor instructions, and dated
historical reports. Start with
[harness compatibility](https://github.com/bindsch/codemux/blob/main/docs/harnesses.md),
[configuration](https://github.com/bindsch/codemux/blob/main/docs/configuration.md),
or [authentication](https://github.com/bindsch/codemux/blob/main/docs/authentication.md).

In a checkout, the same pages are under `docs/`. Homebrew keeps them under
`$(brew --prefix codemux)/libexec/docs/`. README links use repository URLs so
they also work when Homebrew installs README above `libexec`.

Read [contributing instructions](https://github.com/bindsch/codemux/blob/main/CONTRIBUTING.md)
before submitting changes. Report vulnerabilities through the
[security policy](https://github.com/bindsch/codemux/blob/main/SECURITY.md).

Licensed under [MIT](https://github.com/bindsch/codemux/blob/main/LICENSE).
