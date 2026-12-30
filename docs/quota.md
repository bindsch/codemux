---
read_when: "Checking subscription usage, quota windows, or why a launch was refused or warned about quota."
---
# Quota and subscription usage

## Subscription usage

Install the standalone [usagemux tool](https://github.com/bindsch/usagemux#install)
to use `codemux usage`. This is separate from the local call ledger.
The [CLI reference](cli.md#usage) lists all options and timeouts.

Codemux invokes `usagemux snapshot --format json`, validates schemaVersion
`"1"`, and requires exactly one result for every requested client.
Unknown schema versions, missing/duplicate/unrequested clients, invalid
fields, or oversized output fail. A field codemux does not know is ignored. Results report quota windows, credits,
account/plan information, and subscription timestamps when available.
A window may carry usagemux 1.0.1's `placeholder` boolean: true marks a
window upstream reports as a placeholder, whose percentages are both null;
false says nothing more than that, and such a window may still lack a
percentage. The quota gate judges only the windows that report a remaining
percentage.
`usage --json` prints the field when usagemux sent it.
Usagemux owns credential lookup, provider compatibility, and caching.

The executable must pass codemux's trust checks. A missing or untrusted
installation exits 69 without affecting other commands; a usagemux that
exits nonzero is an unreadable query and exits 1 whatever its stdout held. A provider query can read credential
stores and contact billing/usage APIs, but sends no model prompt. Usagemux must
support the requested agents; an older version lacking newer agents can make
an all-agent query fail. Use `-a` for a supported client or upgrade.

With no `-a`, `codemux usage` queries every agent, including agy. `--all`
also includes every agent; `-a agy` selects only agy. Codemux does not inspect
Keychain credentials to decide which clients to include. The full invocation
is one usagemux call per command:

```
usagemux snapshot --client <agent> [--client <agent> ...] --format json --timeout <seconds>
```

## Quota gate

No launch waits for a usage reading, and low quota does not refuse one.
`run`, `check`, `tui`, and `session` start the agent and ask usagemux beside
it for its last stored reading of the account the launch spends from
(`usagemux snapshot --cached`). When a usage window is low they print a
warning, with the reading's age when it is over a minute. They print nothing
when there is no reading, when it is older than 10 minutes, or when usagemux
is missing, fails, or does not answer. usagemux refreshes its readings itself.
Version 1.2.0 of usagemux does not know `--cached`; with it there is no
warning. `tui` drops a warning that comes after the agent has the screen.

Nothing refuses a launch for low quota. `--quota-ceiling <percent>` only sets
when the warning is printed, for one launch. Through version 2.3.6 every
launch waited for a new reading and was refused (exit 64) below 10 percent.

The `quota` config key carries the policy; an absent key means the defaults.
`quota: false` or, for one launch, `--no-quota-gate` turns the check off:
no warning, and usagemux is not asked. See [configuration.md](configuration.md).

| Setting | Default | Meaning |
|---|---|---|
| `minRemainingPercent` | 10 | Warn when a bounding window has less than this percent remaining |
| `weeklyWarnUsedPercent` | 50 | Warn (stderr) when a weekly window is more than this percent used. A window counts as weekly when its kind names a week or its span is one week (10 080 minutes) within an hour of provider rounding; a longer window, such as a monthly cap, never triggers this warning |
| `timeoutSeconds` | 60 | Accepted and not used: launches and `codemux doctor` read usagemux's stored reading |
| `spendsFrom` | none | Maps an agent to the usagemux client its launches spend from, for agents whose account is another provider's subscription (an opencode install on Claude credentials: `spendsFrom: { opencode: claude }`). The gate asks usagemux about the mapped client and names it in messages |

What a reading means. Every launch proceeds.

| usagemux answer | Gate action |
|---|---|
| No usable reading: usagemux missing or untrusted, a failure, no stored reading, one older than 10 minutes, a status other than `ok`, or no window that bounds model calls | Print nothing, except the weekly warning below when a weekly window was read |
| Status `ok`, the result reports credits with zero or fewer remaining | Warn on stderr (`credits exhausted (0 credits left); proceeding`), whatever the windows say |
| Status `ok`, the `primary` window below the ceiling, or a `secondary`/`tertiary` window whose span is one week below the ceiling | Warn, naming the window kind, percent left, reset time, and ceiling |
| Status `ok`, another bounding window below the ceiling (a third-party model pool, a model-tier pool, a window that names weekly but is not a week long) | Warn on stderr, naming it and `(not the primary window)` |
| Status `ok`, a weekly window more than `weeklyWarnUsedPercent` used | Warn on stderr |
| An invalid `quota:` block in the config | Config error at load, exit 1 (before any launch, like every other config key) |
| A validated provider override with a base URL in force for the agent, on a harness that carries overrides | Skip the native gate, print one stderr line naming the override host |

Windows whose kind matches `mcp` (per-window MCP budgets) never gate: an
MCP tool budget does not bound model calls. A `scoped` window does gate:
it is a real pool, and it warns below the ceiling like any window that is
not the primary one.

Reset times print in local time with a relative span —
`2026-11-07 09:00:00 (in 2 d 3 h)` — so no operator converts a raw UTC
timestamp by hand. Batch callers get the
strict fail-closed behavior from cmx (codemux-workflows), which keeps its own
policy and pauses on a quota refusal instead of proceeding.
