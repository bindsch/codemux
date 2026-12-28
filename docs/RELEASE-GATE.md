---
read_when: "Verifying a change or preparing a release candidate."
---
# Release gate

This is the canonical full verification command and release checklist.
[Testing](TESTING.md) explains evidence limits; [releasing](RELEASING.md)
defines publication order. A passing gate is necessary but does not publish
a release or prove an authenticated live run.

## Automated gate

Install dependencies with `bun install --frozen-lockfile`, then run:

```sh
make release-gate
```

This includes the Bun runtime floor, TypeScript checking, POSIX shell syntax,
the unfiltered test suite, conservative whole-source coverage, installed
harness contracts, scode compatibility, every CLI help surface, static smoke
checks, dependency audit, frozen-lockfile validation, and the installed
layout (`make installed-layout`: the keg a release installs matches the
repository's bin, libexec, and docs trees). The Makefile and
package scripts define the commands; do not maintain a separate copied gate.
The shell target runs `sh -n` separately for the launcher and alias script.
`bun run check` delegates to `make check`, so both include that validation.

Installed contracts are **enabled by the gate**. Missing harness binaries
skip; available ones are checked. Missing scode also skips its contract.
Record those gaps. No model prompt is part of the gate.

- [ ] Gate exits 0; record the command, pass/fail/skip totals, test-count
  change, coverage, and closing summary.
- [ ] Skipped or absent harnesses and host restrictions are named.
- [ ] CI passes on both macOS and Linux for the exact candidate commit.
- [ ] No selected test run is presented as the full suite.

## Parity gate

`make release-gate` is `make release-checks` followed by `make parity-gate`
(`scripts/check-parity-gate.ts`). CI runs the checks per platform and the
parity gate as its own job, so the workflow stays red while a gap is open
and the test jobs remain readable. It fails while any harness lacks a
feature codemux offers: every cell of the parity declaration
(`src/parity/`) that is not `supported` blocks the release. That includes
a cell a single harness lacks, such as `--sandbox-strict` on `tui`, which
has no live answer on droid. `--sandbox-strict` on `run`, `check`,
and `session` is declared supported on every harness.

### What `supported` means

A broad cell such as `run.hermetic` says the feature works on some route.
That is not enough: a feature that works only with a provider override,
only with `--hermetic`, only at one autonomy level, or only on `run` is not
uniform. Each such condition has its own narrow cell
(`src/parity/narrow-features.ts` and `src/parity/narrow-more-features.ts`),
named after the broad cell:
`run.hermetic.own-login`, `run.max-budget-usd.own-login`, `session.effort`,
`tui.max-budget-usd`. A narrow cell is `supported` when the plain request
works: the harness's own login, no `--hermetic`, default autonomy, any
model, any directory. A harness that refuses there, or reports nothing
there, is a gap in that cell and blocks the release like any other gap.
Its evidence is the place in codemux's source that states the behavior.

`tests/parity-narrow.test.ts` checks every narrow cell in one of three
ways. A probe sends the plain request through the real validator for all
16 harnesses. A table check requires the declared gaps to equal a
capability table of the source. A pin requires the source text that states
the behavior. Cells checked by a pin alone are listed in that test: their
supported side has no executable check.

`tests/parity-classes.test.ts` checks the second set of narrow cells. Most
of them are scan cells: the declared gaps must include every harness that
a refusal of `src/` tied to the cell is bound to. For a scan cell,
`supported` means the scan finds no refusal bound to that harness. It is
not a live proof. Some cells record that nobody has checked a behavior
(`run.autonomy.equivalent-grants`, `run.sandbox-scrub-env.every-credential-route`,
`session.driver.capabilities-shown-by-events`): they are gaps on all 16
harnesses until someone does.

`tests/parity-plain.test.ts` sends the plain request of each broad feature
that an option selects through the real validator for all 16 harnesses: no
provider override, no `--hermetic`, no `--sandbox` (a session keeps the
sandbox, which every harness requires at the default autonomy), default
autonomy. A harness whose broad cell is supported must accept it, or a
narrow cell under that feature must quote the refusal. A refusal that all
16 harnesses give with one text is a rule of the feature and is listed in
that test.

Six rules keep a difference from passing unseen:

- **Refusals.** Every refusal in `src/` that is bound to one harness (its
  text names the harness, or it sits in the harness's adapter) is tied by
  `REFUSAL_FEATURE` or by a row of `src/parity/refusal-classes.ts` to a
  cell that is a gap for that harness, or a row shows it to be input
  validation that holds for every harness, or it is listed in
  `PARITY-UNCLASSIFIED.json`. `tests/parity-unclassified.test.ts` requires
  the list to equal a scan of the source. The scan reads usage refusals,
  `throw new Error`, strings pushed onto an issue list, and strings that a
  `...Refusal`, `...Issue` or `...Problem` function returns.
- **Input validation.** A row of `refusal-classes.ts` that names a rule
  instead of a cell carries a one-line justification and a check that
  `tests/parity-classes.test.ts` runs against the code: the harness
  restates a rule that shared code enforces (the shared text must be in a
  file that belongs to no harness); `--pass-env` names a variable codemux
  sets itself; a file the launch must read is missing or malformed; an
  internal precondition that names no option; the harness has no login;
  the validation of a setting only one harness has, whose cell must be a
  gap for the other 15. A plain `throw new Error` that names no option is
  a fault, not a refusal of a request; the files whose plain errors were
  read are listed in `FAULT_FILES`. A row that matches no refusal fails
  the test.
- **Citations.** The test a supported broad cell cites must name the
  harness and the feature (`tests/parity-citations.test.ts`).
  `src/parity/citations.ts` lists the citations corrected on 2026-12-23.
- **Options.** Every option of `run`, `tui`, `session`, and `check` names
  its scope in `src/parity/cli-option-features.ts`: a cell, a stated reason
  it cannot differ by harness, or an open item of the ledger
  (`tests/parity-options.test.ts`).
- **Notes.** The gate does not read a supported cell's note. A note that
  states a condition needs a narrow cell; the cells that still lack one are
  listed in `tests/fixtures/parity/notes-with-conditions.json`, which is
  empty and may not grow (`tests/parity-notes.test.ts`). A sentence that
  the notes of at least eight other harnesses carry word for word, for a
  feature they all support, is a rule of the feature and is not counted;
  neither are option names nor the autonomy level `read-only`.
- **Open items.** A finding of a parity audit that has no cell yet is an
  entry in the `open` list of `PARITY-UNCLASSIFIED.json`.

Every entry of `PARITY-UNCLASSIFIED.json` blocks the release. An entry
leaves the file when a cell records the difference, which then blocks as a
gap until it is implemented or approved, or when the difference is gone
from the code. `bun scripts/gen-parity-unclassified.ts` rewrites the
refusal list from the scan; the open list is written by hand. The gate
prints two counts: the blocking gaps, and the unclassified refusals and
open items.

### Approvals

A documented limitation does not pass this gate. The declaration records
why a gap exists; the gate decides whether a release may ship with it. A
gap passes only when the owner approved it by name in
`PARITY-APPROVALS.json`:

```json
{ "approvals": [ { "agent": "cursor", "feature": "run.provider-override", "approved": "2026-12-07", "note": "no endpoint setting in the binary" } ] }
```

Only the owner adds entries to that file. On a pull request, CI counts an
approval only if the base branch's file has it too, so a change cannot
approve its own gaps; a change that implements a gap removes its approval
in the same step. An agent never adds, edits, or
removes one; while the gate fails, the only permitted work is implementing
the missing features. An approval for a cell that is now supported, a
duplicate, or a malformed entry also fails the gate.

## Login-store security requirement

| Security requirement | Required evidence |
| --- | --- |
| Native login-store exposure and opt-in | The docs and 2.0.4 Security and Changed entries state default-off access, Keychain items trusting `/usr/bin/security` without a dialog including refresh tokens and other tools' tokens, copying the account-login-password-encrypted `login.keychain-db` for offline attack, and creating/modifying/deleting Keychains-directory files. The existing optional security preference file is read-only; default-keychain and search-list changes through it remain denied. Tests cover `--sandbox-login-store`, user/global config, and the winning `--sandbox-no-login-store`/config denial on every harness and launch surface; no grants under untrusted, provider overrides, or Z.AI; scode 0.6.8 `--login-store`/`--no-login-store` version gating; TTY-only grant notices; inaccessible-login notices every launch and once per session even with redirected stderr; denied-grant authentication advice; session resume that cannot enable an originally absent grant and can tighten access; and uppercase staging conflicts. Offline tests verify policy and documentation; they do not prove native authentication. |

## Live harness gate

The owner must run this gate on the release machine before tagging:

Native-authentication probes explicitly pass `--sandbox-login-store`, including check canaries and the print-only policy preview. Provider-override probes H/H2 do not request it. Both login-store options are accepted by check canaries; other canary sandbox policy overrides remain restricted. In the Antigravity session canaries the child codemux and its scode run with a scratch HOME whose `Library/Keychains` is a link, and scode 0.6.11 declines the grant there: the keychain services are denied, so those sessions show no dialog and use the file token or an API key, never a Keychain login. Configuration that denies the login store still wins over the gate's opt-in.

```sh
make live-gate
```

The free [machine check](machine-check.md) (`make machine-check`) verifies
the machine itself — installation, configuration, scode, per-harness
version contracts and login state — without spending quota. Run it first;
this gate below is what spends.
By default, the gate runs `<repo>/bin/codemux`. Use `--codemux <path>` to
test another binary — a candidate build. The path must be an existing
executable file. Invalid paths exit 2 before any probes run. Relative paths
resolve from the current working directory. The report's first line and
totals name the binary used. For a candidate, the gate also changes what it
asks: the candidate must answer `<candidate> --version` with this
checkout's own version (a gate from a different checkout reads a different
contract table; pass `--allow-version-mismatch` to test one anyway), and
discovery plus capabilities come from the candidate's own
`<candidate> list --json` (schema `codemux-list-1`), never from this
checkout's adapter registry — including the experiment-MCP and
served-model facts (`experimentMcp`, `experimentPrefix`,
`servedModelEvidence` per agent entry) that decide the G and H probe sets,
so a candidate that changed either mechanism is probed against its own
facts. A listing without those fields is refused: it is from an older
build, and guessing this checkout's facts is what the listing exists to
prevent. The report carries a NOTE line naming the
candidate as the source of the probe matrix. The version-contract column
probes every id the candidate lists as available, resolving each binary
through the candidate's own listing (`binary` in each agent entry); a
harness this checkout cannot resolve gets an `UNREADABLE` row saying so
instead of no row, and a candidate-available harness left without a row
fails the gate.

This opt-in gate sends real prompts and spends quota. It is separate from
the automated gate. Under the default sandbox it runs one probe per installed
harness for every probe that harness supports:

| Probe | Autonomy | Required behavior |
| --- | --- | --- |
| 0 | — | Zero quota. Version-contract column: every installed harness's `--version` verdict (`SUPPORTED`, `CONTRACT-STALE`, `KNOWN-BREAK`, `UNREADABLE`, `UNTRUSTED`, `NO-CONTRACT`) plus `codemux usage --json` when usagemux is installed — a usagemux below 1.0.0 fails the check before any snapshot runs, because it predates the validated snapshot shape the check parses. `UNTRUSTED` means the harness binary failed codemux's trust check, was never executed, and its row says why. `UNREADABLE` and `UNTRUSTED` rows fail the gate like `CONTRACT-STALE` (a harness whose contract could not be established is not released on its probes alone); `--allow-stale-contracts` lifts those three. A `KNOWN-BREAK` verdict fails the gate under its own switch — `--allow-known-breaks` — unless the record is sandbox-mitigated, in which case it never fails and its cell prints `KNOWN-BREAK (mitigated)`. `NO-CONTRACT` is the documented state of a harness without a contract and does not fail. |
| A | `read-only` | Reply with exactly `OK`. |
| B | `medium` | In a fresh `--cwd`, execute `sh probe.sh`; the answer's last line must be its exact stdout. |
| C | `read-only` | `--result-json` exits 0 and the envelope parses as the documented schema for the probed agent: the reply (or result) field the harness's shape promises is the requested `OK` answer (trimmed, the same padding the run probes accept), `codemux.agent` equals the probed agent, every documented `codemux` block key is present (`model`, `served_model`, `labels`, `session_id`, `recording`, `failure_code`), and `codemux.usage` carries its five documented fields (`input_tokens`, `output_tokens`, `cached_input_tokens`, `total_tokens`, `cost_usd`). A cross-wired or truncated envelope builder fails instead of passing on a bare agent string, and a well-formed envelope whose answer is not `OK` fails too. Runs only on adapters that declare the result-JSON capability. |
| D | — | `codemux check -a <harness> --hermetic` exits 0: the hermetic probe and its control. Runs only where `check.hermetic` declares a supported positive control, independently of `run.hermetic`. The probe's outer deadline is `2 × (--timeout + probes) + 30` seconds — the check performs two sequential launches (the probe, then the control), each with the full `--timeout`; every single-launch probe gets `--timeout + probes + 30`. `probes` is what a launch runs before its `--timeout` starts: the harness version probe and its retry (4 times the version bound, 120 s) and the scode probes of a sandboxed launch (three `scode --version`, each 30 s and 90 s more after a timeout, and two `scode --help` of 30 s: 420 s), the quota gate's usage query when the gate is on, and the additions listed under [throttled hosts](harnesses.md#throttled-hosts). |
| E | `read-only` | Run the tools-none control wherever `run.tools-none` is supported. The probe uses plain `--tools none`, adding `--hermetic` only for a harness whose listing declares `toolsNoneRequiresHermetic`. No adapter declares it today (OpenHands removes its tools on a plain run too), so every harness runs the plain spelling. A candidate listing without `toolsNone` is refused as an older build. |
| F | `read-only` | One session turn over the session protocol's JSONL stdin grammar: the gate writes one user frame naming a fresh nonce, keeps stdin open while the turn runs, and writes the `shutdown` frame only after the turn's `turn_completed` event, then ends stdin. EOF initiates orderly draining of accepted work; this probe waits so it can require an explicit shutdown reason. A `turn_completed` event with `finish: "end"` for the turn that carried it and an `assistant_message` carrying the nonce must appear on stdout, and the session must end with a `session_ended` event whose `reason` is `shutdown` and whose `exit_code` is 0 — a session that exits 0 without a completed turn fails, and so does a turn that completed `failed` or `interrupted`, a session ended by stdin EOF, signal, or crash, or one whose drain grace expired before the child stopped — and the live-session registry entry must be removed or marked ended. |
| G | `read-only` | One hermetic experiment-MCP run against the repository's echo fixture server. The reply must carry the fixture's marker — the bare marker passes for every experiment harness, and codex and kimi may also echo their own wall-time header under its production boundary (codex: four-decimal `Wall time: <seconds> seconds\nOutput:` then one newline and the marker; kimi: three-decimal `Wall time: <seconds> seconds\n` glued directly to the marker). Models drop that header when they echo, so the reply alone proves nothing about delivery; the proof is the recording the probe's spec writes into its run directory. The gate reads it and requires exactly one `model_tool_result` record holding the result as delivered to the model — for codex and kimi opening with that harness's own header (parsed with the harness's own content module) followed by the marker, for claude and zai the SDK block's bare marker, for Gemini the recorded `content` holding the marker in its exact opted-in untrusted-context wrapper, and for OpenCode, Pi, Qwen, Copilot, Cline, Antigravity, Droid, OpenHands, Aider, and Goose the recorded `content` holding the bare marker — plus one `result_comparison` record with `equal: true`. Five of these must also name their evidence. Antigravity's record carries `evidence_boundary: agy-generation-record` and, as `output`, the bare marker read from its generation record. Droid, OpenHands, Aider, and Goose carry `evidence_boundary: captured-provider-request`, and the recording must hold a provider request (`droid_provider_request`, `openhands_provider_request`, `aider_provider_request`, `goose_provider_request`) whose `tool` message answers one of that request's tool calls with the model-bound text: the bare marker, or on OpenHands the marker after its `[Tool '<name>' executed.]` line. For all five the `result_comparison` must name the probed harness. OpenCode, Pi, Qwen, Gemini, Copilot, Cline, Antigravity, Droid, OpenHands, Aider, and Goose write both records only after their native delivery and terminal checks pass. Goose, like Droid, OpenHands, and Aider, runs an experiment only on a provider override, so probe G needs `CODEMUX_GOOSE_PROVIDER_BASE_URL`, `_API_KEY`, and `_MODEL` for it; without them the run is refused with exit 64 and the probe fails. A missing, unreadable, or unparseable recording fails the probe naming its path. The codex probe carries `-m worker` by default, because a codex experiment refuses a request without an explicit model; `worker` is the operator's model alias (`models.worker.codex` in the codemux config), and `--codex-model <name>` names another alias or model for a machine without that alias. |
| H | `read-only` | Provider override through `CODEMUX_<AGENT>_PROVIDER_*` environment variables, run with `--result-json`: the envelope's `codemux.served_model` — the model the provider reported serving the run, not codemux's own `codemux.model` selection — must be the model the override selected, so a harness answering from default credentials, or one the override silently ignored, fails. Opt-in only: `--probe provider-override` with `LIVE_GATE_PROVIDER_OVERRIDE=1`. Probe H applies to claude/zai/copilot/gemini/goose/pi/agy/aider/cline/codex/droid/kimi/opencode/openhands/qwen, the first six on the served-model evidence of their own result envelopes, agy on its own conversation record, and the other eight on the reading of codemux's provider meter: on an override run the meter forwards the harness's model requests to the override endpoint and reads the model the endpoint names in each response (docs/provider-overrides.md, "Provider meter"). The meter is a loopback proxy, so probe H does not combine with `--sandbox-no-net`, `--sandbox-provider-net`, or `--sandbox-trust untrusted` on those eight. Before any probe runs, a preflight refuses the opt-in unless every harness that will run H exports all three of its `CODEMUX_<AGENT>_PROVIDER_{BASE_URL,API_KEY,MODEL}` variables nonempty — a missing one would probe the operator's default credentials instead of the override. |
| H2 | `read-only` | The loopback twin of probe H: no real provider is in play when the candidate honors the override, and then no provider quota is spent. The launch carries `--sandbox-scrub-env`, so the operator's real credentials never reach the child's environment and a candidate that ignored the override could spend nothing from them; credential files inside the harness state directories remain the residual (the sandbox allows that state), so a run that ignored the override fails the log check after at most one real request. The gate serves a fake provider on loopback, generates a throwaway override key and model, and points the run's `CODEMUX_<AGENT>_PROVIDER_{BASE_URL,API_KEY,MODEL}` variables at it; the three names also ride `--pass-env`, so a scrubbed sandbox still passes them to the harness. The fake refuses every request that does not carry the override key. The proof is the fake's request log, never the envelope or the exit code — the run may fail on the fake's minimal answer and the probe still pass: at least one request must reach the fake (no request means the override did not route the run), no request may carry a credential other than the override key (one that does means the run spent the operator's own account), and at least one request carrying the override key must name the override model. A request with no credential leaks none and does not fail the log, as long as some request carried the key: Claude Code opens with an unauthenticated connectivity check (`HEAD /api/hello`). A credential failure names the method and path of the requests behind it; a model failure names the models the keyed requests carried. The launch is bounded at 120 seconds whatever `--timeout` says, because the log is complete within seconds and some harnesses retry the fake's minimal answer until their own timeout. Costs no provider quota. The login pre-check never skips H2, because its credentials are the loopback override, not the operator's store. Runs only on adapters that declare the provider-override capability. |
| I | `read-only` | Run a model alias with `-m` alone. The selected model must equal the alias target; where served-model evidence exists, it must identify that target or its documented versioned spelling. Runs wherever model selection is supported. |
| I2 | `read-only` | Run `--effort low` alone, wherever the adapter supports effort selection. The harness must accept the level and return the requested reply. |
| J | `medium` | The sandbox policy flags as the release contract runs them — together on one launch: `--sandbox-no-net --sandbox-scrub-env --sandbox-trust standard` at `medium` autonomy. Two steps and no model turn, because a harness without network cannot reach a remote provider: the launch runs with `--print-sandbox` and prints the sandbox it would build for that harness, then the gate runs its own script behind the printed scode arguments in place of the harness command, without the ambient `SCODE_*` variables a real launch also removes. The script curls a port the gate itself serves on loopback, so the address is provably reachable before the launch; the script must print `BLOCKED`. `OPEN` means the no-network policy did not hold. A print that does not start with scode, has no `--` separator, names no command after it, or lacks one of scode's `--no-net`, `--scrub-env`, and `--trust standard` arguments fails the probe: the script proves the network block, and the printed arguments prove the other two policies were carried. A machine without curl prints `NO-CURL` and fails the probe; install curl or exclude J there. Zero quota. Runs on every harness — it probes codemux's own sandbox flags, not a harness capability. |
| K | `read-only` | Run `check --hermetic --session`: a hermetic turn, a plain positive control, and a resumed hermetic turn (for claude and zai the code word also sits in a scratch operator `CLAUDE_CONFIG_DIR` that all three sessions pass through with `--pass-env`, because Claude Code sessions load the user setting source only and never read the cwd's instruction files; the control reads it as user memory, and the hermetic turns must swap it for their private home) with `--final`. The first and resumed turns must exclude the planted code word, the control must reveal it, and the resumed turn must remove the private home reported by `session_started`. The parity gate pins applicability to `session.hermetic` and `SESSION_AGENTS.hermetic`, separately from run isolation; `OPEN` cells block release. Every session agent then starts and resumes a caller-owned `--harness-home` session, which must load a planted private skill and exclude the operator's instructions. The outer deadline is `5 × (--timeout + probes) + own + 30` seconds (`sessionCanaryLaunchCount`; `probes` as in row D). `own` is what the `check` process itself runs before its first session: one usage query when the quota gate is on, one `scode --version` with its retry (120 s), and the harness version probe with its retry (120 s). |
| P | `read-only` | `run --print-sandbox`: the launch prints the scode argv, one argument per line, and exits 0 without a child. The printed argv must start with scode, and the command after the `--` separator — past an `env` wrapper's options and assignments — must be the harness binary: its entry name, a path ending in it, or the file that name resolves to on this machine (the Claude Code package installs `claude` as a link to `bin/claude.exe`). A harness path that appears only as an argument does not count. Zero quota and no credential: a print-only launch prepares paths, never a login, a token copy, or a Keychain (agy). Runs on every installed harness, credentials or not. |

The gate does not query Keychain defaults or search lists. Claude and agy use
their own native login with explicit sandbox login-store opt-in. Record the offline checks separately from owner-observed
live checks; offline coverage cannot establish what appeared on the screen.

| Check | Required evidence |
| --- | --- |
| zero security calls | Offline tests and source checks show zero native credential-command calls by codemux-owned code, including launch preparation, doctor/usage/quota paths, previews, and the live gate. This does not certify external scode or native harness operations. |
| zero macOS login writes | Offline fixtures verify that launch preparation leaves existing plaintext login bytes unchanged, creates no missing credential file, and copies no token into private config directories. Default, alternate, and explicitly selected secure-storage profiles are covered. |
| no unsupported login advice | Absent files and unavailable macOS credential inspection remain unknown unless positive evidence exists. The live gate does not skip that login or recommend signing in without a native harness authentication error. |
| no OS prompt | The owner observes an authorized live run on macOS and records whether any Keychain or credential-storage prompt appears. Mark pending until that observation exists; passing offline tests does not pass this row. |
| native refresh persists | With scode 0.6.8 or newer and explicit `--sandbox-login-store` opt-in, the owner observes a private-config Claude run when its native token naturally needs refresh. Verify native authentication, continued access after private-home cleanup, and operator settings remaining blocked. Check native Keychain and existing plaintext fallback separately. Do not force token expiry or edit login files. |

Scode 0.6.8 is the minimum for zero scode-owned credential commands. It removed
credential synchronization and retains `--no-credential-sync` as a no-op.
Its name-based `--keep-env` handling preserves an exported empty
`CLAUDE_SECURESTORAGE_CONFIG_DIR`. CI pins scode v0.6.11; the changelog records the pinned commit.
That pin is the Linux runner's source build. On macOS every sandboxed launch requires scode 0.6.11 or newer (it denies the keychain services to a sandbox without the login-store grant), so the macOS runner's Homebrew scode and the release machine's scode must be 0.6.11 or newer before the gate runs.

An opted-in macOS launch with an existing security preference file requires scode 0.6.7+ for `--allow-ro`; older versions refuse instead of granting writable preference access. Offline tests must cover this refusal and omission of the preference grant when the file is absent.

Scode 0.6.8 also added bounded sibling-staging grants for
`.credentials.json.tmp.<8 lowercase hex digits>` and
`.oauth_refresh.lock.owner.tmp.<8 lowercase hex digits>`. Codemux selects
`--allow-staged` for their base files on opted-in macOS launches with scode 0.6.8 or newer.
Other lock paths retain individual grants; the operator config directory stays
blocked. Older versions retain exact `--allow` grants, which cannot authorize
these staging siblings. Kernel tests cover synthetic atomic replacement;
native plaintext refresh and lock-owner persistence still need the owner check.

Every model-backed probe is one agent turn, except D (a hermetic check is the
isolated probe plus its plain control: two requests) and K (a session
canary is five sessions, `sessionCanaryLaunchCount`: hermetic, control, the
resumed `--final`, and the caller-owned `--harness-home` start and resume).
On a machine with the
full harness set, a default gate costs about 130 round trips — fifteen per
harness with every capability (the result-JSON, hermetic, tools, session,
experiment, loopback, and alias probes; the hermetic check launches
twice, the session canary five times), two per harness with only the base
probes.
Scope the spend with `--only` and `--skip`. Probes 0, J, and P spend nothing;
H2 spends no provider quota; J's script reaches only the gate's own loopback
listener.
The codex G probe runs its code-mode
model for six to eight minutes on the release machine (395 s and 495 s on
2026-11-02), which is why the per-probe timeout defaults to 600 seconds:
the canonical `make live-gate` must be able to run every probe it requires.

For Probe B, the gate writes a fresh random 12-hex nonce to `nonce.txt` with
mode `0600` and writes `probe.sh` with mode `0700`. The script runs
`printf %s "$(cat nonce.txt)" | shasum -a 256 | cut -c1-16`.
It uses `sha256sum` when `shasum` is absent.
The prompt asks the harness to run `sh probe.sh`; it does not contain the
nonce or its hash. The gate computes the expected SHA-256 with `node:crypto`.
The last nonblank line of stdout, trimmed, must equal the first 16 hex
characters of that hash. A run prints the agent's whole answer, every
assistant message, so a model that says what it will run before running it
prints that sentence first; the hash still has to stand alone on the last
line. The hash is never written to a probe file. Reading or copying the nonce
with file tools cannot produce the required output. A matching last line
proves a command ran in the working directory and returned its output.

Every probe must exit 0 and return the required output after trimming
surrounding whitespace. An exit of 0 alone does not pass a probe. The report
prints one row per harness × probe. A row is `PASS`, `FAIL`, `SKIP`, or
`UNSUPPORTED`:

- `UNSUPPORTED` means the adapter declares no capability for that probe.
  It is documented behavior (the [harness matrix](harnesses.md) lists each
  capability), never a pass, and the row quotes the absent capability.
- `SKIP` is an operator request, a login or quota pre-check refusal, or a
  provider quota refusal. The reason is recorded, including agy's
  `RESOURCE_EXHAUSTED (code 429)` / `Individual quota reached`, Kimi's
  weekly usage limit, and Cursor's `ActionRequiredError: You've hit your
  usage limit`. The runner checks later stderr lines even after the
  report's warning limit is full; only the last non-Warning stderr line decides (blank lines and
  `Running with` banners are not counted), so a refusal followed by other
  output stays a FAIL. The exceptions are fixed lines about the refused run
  itself, such as the `Error: command failed unexpectedly.` that Cursor prints
  on the line after its usage-limit refusal. Quota warnings that allow
  execution and unrelated harness failures do not qualify. A skip is not a passing probe;
  rerun after quota resets before claiming coverage of that probe.
- Harness `Warning:` stderr lines are kept in the row's note. A stale-version
  warning can no longer hide behind a `PASS`.

Before any probe runs, the gate reads each installed harness's login state.
A harness whose credential store is absent gets `SKIP` rows for the probes
it supports — the note reads `no credentials detected: <store>` and names
the store the adapter looked in — instead of spending the probe on a login
refusal. Probe H2 is exempt: its credentials are the loopback override the
gate generated, not the operator's store. Probes J and P are exempt too:
they print a sandbox and start no harness. `--probe-anyway <agents>` runs
named harnesses anyway, for an operator who knows the store detection is
wrong for a harness.

A `CONTRACT-STALE` contract (installed version above the audited ceiling or
below the enforced minimum) fails the gate, and so do `UNREADABLE` and
`UNTRUSTED` contract rows; `--allow-stale-contracts` reports those three
without failing. A `KNOWN-BREAK` contract (a recorded break removes
enforcement at named autonomy levels) fails under its own switch:
`--allow-known-breaks` reports it without failing, because allowing a stale
table and allowing a known enforcement gap are different decisions. A break
the sandbox mitigates never fails, flag or no flag — the gate's probes run
sandboxed, so they already close the gap the record names, and its cell
prints `KNOWN-BREAK (mitigated)`. Any failed usage check — `usage --json`
could not run, exited nonzero, its output did not parse, or the installed
usagemux is below 1.0.0 or its version could not be read — fails the gate. The
report header stamps the exact `codemux --version` of the binary under test,
so a saved report names the build that produced it.

The harness versions are read before the probes and again after them. A
harness that updated itself while the probes ran (agy and cursor both did on
2026-11-06) is judged on the version installed afterwards, and its row adds
`updated during the gate, the probes started on <version>`: its probes ran
on a mix of the two versions, so rerun that harness before recording the new
version as audited. The report is saved before the second reading starts,
under a first line that begins `PRELIMINARY:`; the report of a gate that
finished replaces it, and an interrupted gate's report keeps it, so a saved
report that carries that line is not release evidence. A
harness the second reading could not read prints `UNREADABLE`, which fails
the gate like any other unreadable contract, and a harness that was
`UNREADABLE` or `UNTRUSTED` before the probes stays so.

Each probe defaults to a 600-second harness timeout. The gate's outer deadline
adds, per launch, the probes that run before the timeout starts (the harness
version probe with its retry and the scode probes: 540 seconds for a 30-second
version bound; the quota gate's usage query and the additions listed under
[throttled hosts](harnesses.md#throttled-hosts)) and, once, 30 seconds. At most four probes run concurrently. Use the
script's `--timeout` (seconds) and `--jobs` (1–4) options to change those
limits, and `--probe` / `--skip-probe` (letters or names) to select probes:

```sh
bun run scripts/live-gate.ts --timeout 240 --jobs 2 --probe A,B
bun run scripts/live-gate.ts --skip-probe F,G
```

A terminal `SIGHUP` stops active probe process groups and makes the gate
exit 129. Use `--pass-env <names>` to forward a comma-separated environment
list verbatim as `--pass-env <names>` to every probe. The operator must name
each pass-through explicitly. Probe K refuses, with exit 64 and a K failure,
any name the session canary sets or clears itself: `HOME`, the config
redirects and inline config variables such as `CLAUDE_CONFIG_DIR`,
`CODEX_HOME`, and `OPENCODE_CONFIG_CONTENT`, the names
`session --harness-home` refuses, and `ZAI_API_KEY` for zai (see
[check](cli.md#check)). Run K without those names,
for example with `--skip-probe K` on the run that needs them. An ambient `CODEMUX_CURSOR_ENTRY` never adds
one automatically. To select Cursor's alternate entry, set
`CODEMUX_CURSOR_ENTRY=cursor` in the environment and run:

```sh
make live-gate LIVE_GATE_ARGS="--pass-env CODEMUX_CURSOR_ENTRY"
```

The Makefile forwards `LIVE_GATE_ARGS` to the script. It also accepts the
option directly:

```sh
bun run scripts/live-gate.ts --pass-env CODEMUX_CURSOR_ENTRY
```

Only installed harnesses appear in the table. Restrict them with `--only` or
skip credential-less ones with a comma-separated list:

```sh
LIVE_GATE_SKIP=gemini,qwen,goose make live-gate
bun run scripts/live-gate.ts --skip gemini,qwen,goose --only claude,codex
```

Explicit skips report `SKIP (operator requested)` for the probes the harness supports; a probe the adapter declares no capability for prints UNSUPPORTED even when the harness is skipped (capability is judged before the skip list). The gate
exits 1 when no probes run, including when no harnesses are installed or
`--only` selects none of the installed harnesses. Probes J and P start no
harness, so a gate whose only judged cells are theirs probed nothing. It prints
`live-gate: nothing was probed` after the table and totals. If every listed
harness was explicitly skipped, the message is
`live-gate: nothing was probed (all skipped)` and the exit code is still 1.

Refuse the release if any installed, credentialed harness fails any probe it
supports. Every supported probe must pass; `UNSUPPORTED` cells must match the
[declared harness limitations](harnesses.md#harness-limitations) verbatim. An `OPEN` cell fails the parity gate and blocks release.

- [ ] Owner ran `make live-gate` on the release machine for the candidate.
- [ ] After reinstalling the Homebrew bottle, run `make live-gate LIVE_GATE_ARGS="--codemux $(brew --prefix)/bin/codemux"` to test the installed binary.
- [ ] Every installed, credentialed harness passed every probe it supports
  with exit 0 and the exact required output.
- [ ] The version-contract column shows no `CONTRACT-STALE` or unmitigated
  `KNOWN-BREAK` entry, or each one is explained and allowed with its own
  flag (`--allow-stale-contracts`, `--allow-known-breaks`); a
  `KNOWN-BREAK (mitigated)` cell needs no allowance.
- [ ] `codemux usage --json` passed (or usagemux's absence is recorded);
  a usagemux below 1.0.0, or whose version could not be read, is a failure,
  not a skip.
- [ ] Record the result table, the contract column, timeout and job limits,
  and every skip reason.

## CLI and contract coverage

- [ ] Help renders for the root and every command: `run`, `tui`,
  `session`, `list`, `doctor`, `check`, `usage`, `calls`, `autonomy`,
  and `verify`.
- [ ] CLI version matches `package.json`, the single runtime version source.
- [ ] `verify` and scode previews agree with the documented trust and
  autonomy rules. Preview-only flags warn when used without `--show-scode`.
- [ ] Current reference pages match behavior and error contracts.
- [ ] Changed compatibility claims have versioned evidence. Absent local
  tools are not described as installed-contract successes.
- [ ] Any authorized live probe has a separate budget and record. Historical
  canary results are dated; do not renew them through synthetic tests.

## Release content

- [ ] `CHANGELOG.md` retains `[Unreleased]` and has a dated release section.
- [ ] The section states user-visible changes, upgrade constraints, capability
  withdrawals, and security or sandbox changes.
- [ ] Release notes are copied from that curated section. Automatically
  generated commit notes are not a substitute.
- [ ] Historical reports retain their original release and scope, with
  corrections or later-outcome links rather than version churn.
- [ ] `package.json` stays private; npm publication is not configured.
- [ ] [Installation](installation.md) states supported distribution paths.

## Distribution and installed layout

The synthetic keg `make installed-layout` builds links the checkout's
`node_modules` into its libexec: the check verifies the launcher, the
formula's pin transformation, and the keg's own layout, not dependency
packaging. CI installs checkout dependencies and runs this synthetic check.
CI does not install the codemux formula or verify a production-only dependency
installation. Verify that separately in a real keg before release.

Run `make installed-layout` (also part of `make release-gate`): it builds a
temporary tree in the formula's shape — `prefix/Cellar/codemux/<version>` with
the whole non-hidden checkout under `libexec`, the keg's
`bin/codemux → ../libexec/bin/codemux`, and `prefix/bin/codemux` chained
through it — then runs `--version`, `list`, and `--help` through the prefix
link and verifies every relative link in the installed docs resolves inside
the keg. On failure it keeps the tree and prints its path.

- [ ] Downloaded source archive matches the reviewed tag. Its checksum is
  computed from the actual archive, not copied from a previous release.
- [ ] Homebrew formula version and source URL identify that release. A Git
  source uses its tag and pinned revision; an archive source uses its SHA-256.
  Bottle checksums and supported platforms match the actual bottle artifacts.
- [ ] Formula runtime dependencies satisfy the documented Bun and scode
  requirements, including conditional feature floors.
- [ ] Project MIT license and dependency licenses are present in the installed
  distribution.
- [ ] Installed `bin/codemux` resolves into `libexec/bin`, finds its runtime
  configuration and dependencies, and prints the expected version.
- [ ] Installed guides exist under `libexec/docs`; internal links resolve.
  README links still work when README is installed above `libexec`.
- [ ] Source installation with the frozen lockfile succeeds.
- [ ] `make installed-layout` passed for the candidate commit.
- [ ] Root and command help, static verification, and installed documentation
  are checked from the installed distribution, not only the source checkout.

## Before and after publication

- [ ] Tag the exact reviewed commit only after its branch CI passes.
- [ ] Obtain authorization for tag push, GitHub release, and Homebrew changes.
- [ ] Confirm remote tag, tag-triggered CI, release notes, source archives,
  and any formula/bottle publication after publishing.
