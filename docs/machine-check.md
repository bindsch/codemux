---
read_when: "Checking whether this machine can run codemux and its harnesses, without spending quota."
---
# Machine check

`codemux doctor` answers one question without spending quota: does this
setup work, per harness? It is the check to run after installing, after an
upgrade, or whenever a launch refuses and the reason is not obvious. It never
certifies a release — that is the [live gate](RELEASE-GATE.md), which spends
quota. `make machine-check` runs the check twice, JSON first for tooling,
then the human table.

Without `--spend` the check makes no model requests and launches nothing
that spends. Every credential read is an existence check, a file mode, or an
expiry timestamp: a token value or account name never enters the output.

## What it checks

Environment rows, then one row per installed harness.

| Row | What it reports |
| --- | --- |
| codemux | The running version and runtime, and whether the runtime matches the pinned one the installed keg was built for. |
| config | Whether the configuration loads; the effective quota policy (ceiling, weekly warn, timeout) or the parser's message. |
| aliases | The model aliases: tiers that map no harness, or an alias whose tier names an unknown harness. |
| scode | Version, the launch floor (the global minimum; on macOS 0.6.11), `--keep-env` support, and one sandboxed probe command — the same probe CI's scode contract runs, because only a sandboxed probe detects a scode that answers `--version` but cannot sandbox. |
| usagemux | `USAGEMUX-MISSING` (absent; optional), `USAGEMUX-UNREADABLE` (installed but its `--version` failed, printed no version, timed out, or failed the trust check; the detail names why), `USAGEMUX-STALE` (below the protocol minimum), or the installed version. An unreadable usagemux still counts as present: the usage rows query it and report their own unreadable verdict instead of "not installed". |
| keychain | Informational: codemux credential inspection is disabled. No item, default, or search-list query is made. This row does not describe the harness's sandbox login-store grant. |
| claudePlaintextLogin | Present only on macOS when the Claude login directory holds a `.credentials.json` with an expired access token and an empty refresh token: a warning, with the remedy to move the file to the trash. Doctor reads the file's shape and expiry time only and never deletes it. See [automation and the shared Claude login](authentication.md#automation-and-the-shared-claude-login). |
| codexbar | Whether a retired usage tool is still on PATH and should be removed in favor of usagemux. |

Each harness row runs the free checks a launch would run, in the same
order: binary trust, version contract, feature floors, the scode floor for
harnesses that need a newer sandbox, provider override validity, login
state, and the usage window behind the quota gate. The usage summary's
`week N% used` line names the weekly window with the quota gate's own rule:
a kind that names a week or a one-week span within an hour of provider
rounding, whatever the provider called the window. Binary trust runs even
when a harness has no version contract, so an untrusted or missing binary
never prints as `no contract`. The row's state is the
first broken candidate, else the first warn candidate, else `OK`; the row
also carries a remedy line naming the fix.

## Harness states

Installed Claude and agy rows on macOS report `sandbox login store: enabled` or `disabled` with `(effective configuration)`. This informational detail reflects user/global `sandboxLoginStore` and the winning `sandboxNoLoginStore` denial; it does not inspect Keychain credentials or establish login status. Launch flags can further restrict access. See [native login-store exposure](isolation.md#native-login-store-exposure).

| State | Severity | Meaning |
| --- | --- | --- |
| `OK` | ok | Every free check passed. |
| `NOT-INSTALLED` | info | The harness binary is not on PATH. |
| `UNTRUSTED` | broken | The binary failed the same trust check a launch runs: not a regular file owned by the invoking user or root, group- or world-writable, or inside the working directory. |
| `VERSION-BELOW-MIN` | broken | Below the enforced contract minimum — or the version is unreadable, for a reason other than a timeout, on a harness whose contract refuses an unknown version (Copilot, Cline). A probe that timed out is `VERSION-UNREADABLE` on every harness. |
| `VERSION-ABOVE-CEILING` | warn | Newer than the audited ceiling. Usable; the ceiling says what this codemux verified. |
| `VERSION-UNREADABLE` | warn | The version probe returned nothing parseable (a timeout, a missing binary, or a spawn error names which). A timeout prints `unreadable (timed out after <bound> s)` and a remedy that names the machine, not the release: a launch retries the probe once, then exits 75 where an unknown version is refused (Copilot, Cline, and `codemux session` on every harness, which needs the version for its session floor), and warns elsewhere (`codemux run`, `tui` and `check` on the other harnesses). `codemux check --session` is not one of the launches that warn: its own gate warns and continues, but the sessions it then starts are `codemux session` launches, each of which probes again and exits 75, before it starts a session. The check then exits 75 as well and prints "Error: the <session> did not start: the <agent> version probe timed out: ...", the session's own sentence (after "answered OK, but the check proved nothing:" for the control session), so a slow machine is told apart from a failed check (exit 1). This holds for each session the check starts (the hermetic one, the control, the resumed one, and both `--harness-home` sessions) on every harness. A session that exits 75 after it printed `session_started`, or without that sentence on a stderr line of at most 8,192 characters, is a failed check. The check waits for this exit: it stops a session only after `--timeout`, the session's own probes (the version probe and its retry, and the scode probes: three `scode --version` with one retry each and two `scode --help`), the quota gate's usage query and a 30 s grace, 698 s in all at the default `--timeout` and quota timeout (716 s on macOS), less on Cursor and on the harnesses that run no version probe, more on Aider and OpenHands ([check options](cli.md#check)). |
| `KNOWN-BREAK` | warn or broken | A recorded break removes enforcement at named autonomy levels. Broken unless the sandbox mitigates it and scode is present; a mitigated row says so and warns. |
| `FEATURE-FLOOR` | broken | A feature this codemux gates (hermetic runs, result JSON, sessions, experiment MCP) needs a newer harness than the installed one. |
| `NO-LOGIN` | broken | The inspected source carries no usable credential: a missing zai key file or one the adapter refuses. This is a file fact, not proof of provider revocation. A readable Kimi store with empty token fields is not this row: it reports `LOGIN-UNKNOWN`, because no Kimi credential file confirms a login and only a Kimi run can. The row carries no sign-in advice; the one remedy is for a missing or refused Z.AI key file, where it gives the command that writes `~/.zai`. Absent Claude plaintext on macOS and empty Codex token strings leave native authentication unknown. |
| `LOGIN-EXPIRED` | broken | The readable file holds an expired access token without a refresh token. This does not establish the status of other native login sources or prescribe signing in. A Kimi store with a refresh token is `logged-in`; the row notes an aged-out access token and leaves refresh to Kimi. |
| `LOGIN-UNKNOWN` | warn | The adapter cannot establish login status. Claude and agy on macOS without positive login evidence report `macOS Keychain` here; codemux does not inspect that native login or recommend signing in solely because inspection is unavailable. |
| `QUOTA-LOW` | broken | The quota gate would refuse the launch: the usage window is below the ceiling. |
| `QUOTA-UNREADABLE` | warn | The usage window could not be read; the gate warns and proceeds. |
| `SANDBOX-TOO-OLD` | broken | scode is older than this harness's floor (its own, the global minimum, or on macOS 0.6.11, whichever is highest). |
| `SANDBOX-MISSING` | broken | scode is not installed, or the binary is untrusted. |
| `OVERRIDE-INVALID` | broken | A provider override names the harness but is malformed (a variable missing or empty). |
| `PROBE-FAILED` | broken | A free probe itself failed (the scode sandboxed command, on the environment row). |

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Healthy: no broken rows (and no warnings, with `--strict`). |
| 1 | At least one broken row — or, with `--strict`, at least one warning. |
| 2 | The configuration is invalid; the check still prints everything it could. |

Mistakes in the options below are caller errors and exit 64, like every
command.

## Options

- `--only <agents>` / `--skip <agents>`: narrow the harness set,
  comma-separated.
- `--timeout <seconds>`: the per-probe bound for one version verdict,
  0.001 to 60 with at most three decimals (whole milliseconds), default 10.
  The default is scaled on [throttled hosts](harnesses.md#throttled-hosts); a value given is used as it is.
- `--strict`: warnings count as broken for the exit code.
- `--capabilities`: print only the per-harness capabilities block.
- `--format <format>`: `text` (default) or `json`.

## JSON output

`--format json` prints schema `codemux-doctor-1`:

```json
{
  "schema": "codemux-doctor-1",
  "codemux": { "version": "…" },
  "environment": { "config": { "state": "…", "severity": "…", "detail": "…", "remedy": null }, "…": {} },
  "harnesses": [{ "id": "…", "installed": true, "state": "…", "severity": "…", "checks": {}, "remedy": null, "detail": [] }],
  "summary": { "ok": 0, "warn": 0, "broken": 0, "notInstalled": 0 },
  "exitCode": 0
}
```

Every environment and harness row carries `state`, `severity`, `detail`,
and `remedy`; `remedy` is null when the row needs no action. The `exitCode`
field is the code the command exits with, so tooling can compare without
re-deriving the rule.

## The interactive launch

The machine check does not start a TUI. `codemux check --tui -a <agent>` is the separate live probe of the interactive launch: it starts `codemux tui` on a pseudo-terminal, types one prompt, and reads the answer. It makes a real model request. See [the TUI probe](cli.md#the-tui-probe).

## The paid stage

`--spend` adds one real `codemux check` request per eligible harness — the
harnesses whose free row is clean enough to try. Each request carries the
label `machine-check=<stamp>` (the run's start as `YYYY-MM-DDTHHMMSS.sssZ`, then
the process id and a per-process counter, so two checks that start in the
same millisecond still get their own values; one value per run). The stamp
is not predictable, so each row's JSON `spend` detail names the label its
probe carried, and `codemux calls --label machine-check=<that stamp> --sum`
reports exactly what the stage spent (a bare `machine-check=<date>` matches
nothing: the label value is the whole stamp); `--spend-cap <n>` bounds the
number of probes and `--spend-unreadable` extends the stage to harnesses
whose usage row is unreadable. `make machine-check` never passes `--spend`:
the target stays free. Run the paid stage deliberately, when a free row
passes but the harness still refuses real work.
