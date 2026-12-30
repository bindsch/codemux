# Changelog

User-visible changes by release. Dates below are the original development
cutoff dates, not GitHub publication dates. For example, 0.12.0 was published
October 13 after its October 12 cutoff; 0.11.0, 0.7.1, 0.6.0, and 0.5.0 were
published one day after their listed dates, and 0.3.0 on August 12.
Version 0.1.0 is an untagged initial version.

Released sections are consolidated without changing their release scope.
**Correction** labels identify inaccurate earlier wording. The dated
[release-note archive](https://github.com/bindsch/codemux/blob/main/docs/archive/release-notes.md) links the complete
immutable notes and engineering evidence.

## [Unreleased]

## [2.4.2] - 2026-12-30

### Fixed

- `--tools none` on agy (Antigravity) no longer offers the model web search, files, or commands. Before, agy could still search the web, and codemux then failed the run ("forbids attempted actions"). agy now runs an agent without tools, and a run fails when agy does not say that it used that agent. `check -a agy --tools none` accepts that proof.
- js-yaml 4.3.3, which reads codemux's settings files, fixes a denial of service by a crafted file (GHSA-2xrw-5p2q-h55j).

## [2.4.1] - 2026-12-30

### Added

- Automated Claude runs can use a long-lived token, so many runs at once no longer renew one shared login and sign you out. Create it once a year with `claude setup-token` and save it in `~/.config/codemux/claude-token`; [authentication](https://github.com/bindsch/codemux/blob/main/docs/authentication.md#long-lived-token-for-automated-runs) has the commands. `run`, `check`, and `session` use it; `tui` keeps the stored login. An API key, a token variable, or another provider that you set wins, also in Claude's own settings, and `--experiment-project-settings` runs never get the token. A file with open permissions or wrong content refuses the run and never falls back to the stored login. Without the file nothing changes. `codemux doctor` shows whether the file exists.

### Changed

- Every sandbox denies the agent the token file. On macOS a sandboxed launch needs scode 0.8.1 or newer while that file exists.
- With `--sandbox-scrub-env`, a `--harness-home` session of Claude that authenticates with `CLAUDE_CODE_OAUTH_TOKEN` refuses to start when scode has no `--keep-env`. Before, it started without the token.

### Fixed

- agy no longer updates itself during a codemux launch (`AGY_CLI_DISABLE_AUTO_UPDATE`). With several runs at once its updater left a damaged program. Update it with `agy update`.
- `check --hermetic --session -m harness-default` keeps that choice in the sessions it starts. They used codemux's default model.
- `--experiment-project-settings` with Claude passes no default model when the project's settings name another endpoint. That endpoint may not have the model.

## [2.4.0] - 2026-12-30

Three contracts change in this minor release: low quota no longer refuses a launch, parallel runs are no longer limited, and `--timeout` covers the whole command. The first two broke rules 3 and 4 of the [design requirements](https://github.com/bindsch/codemux/blob/main/docs/REQUIREMENTS.md). The [release notes of 2.3.6](https://github.com/bindsch/codemux/releases/tag/v2.3.6) announced them under "Coming in 2.4.0". They are an approved exception to rule 1, which asks for a major version.

### Changed

- A launch starts its agent in about 0.1 s of codemux's own time, instead of 0.7 s on an idle Mac and up to several minutes on a loaded one. It started twelve programs before the agent, and the launcher script about 30 more. Now it starts none it waits for in most launches. `codemux --version` takes 0.04 s instead of 0.2 s.

- Low quota no longer refuses a launch, and no launch waits for a usage reading. Before, `run`, `check`, `tui`, and `session` waited for usagemux, up to 65 s and up to 320 s at background priority, and refused with exit 64 when a bounding window had less than 10 percent left. They now warn from usagemux's last stored reading, beside the agent. `--quota-ceiling` sets when the warning is printed and refuses nothing. The warning needs a usagemux with `snapshot --cached`; with 1.2.0 there is none. See [quota gate](https://github.com/bindsch/codemux/blob/main/docs/quota.md#quota-gate).

- `run` checks a harness version that it has not stored beside the agent, not before it, unless the version decides whether the launch is safe. A version that codemux refuses then ends a run that has started. A check that times out is not repeated.

- `--timeout` of `run` counts from the start of codemux. Before, it counted from the start of the agent, so the whole command could take much longer. The limit covers the checks before the start too: when it ends during them, the agent does not start and codemux exits 124. Reading a prompt from stdin still has the same limit once more.

- Every harness gets 8 s between SIGTERM and SIGKILL. It was 2 s, and 8 s at background priority. Stopping codemux takes at most 13 s, so a program that stops it should wait 15 s before it kills it. `session` keeps its own `--shutdown-grace`.

- An unknown key in `config.yaml` is ignored with one line. Before, it stopped every command that starts an agent, also after going back to an older version. An unknown key with "sandbox" in its name still does.

- A run uses less memory while its agent works: about 50 MB instead of 70 MB.

- `codemux doctor` shows usagemux's stored usage readings with their age and asks no provider. Before, it waited for a live reading of every agent, up to four minutes on a loaded Mac. `usagemux snapshot` asks the providers.

- A launch no longer prints that a harness is newer than the audited release, that codemux runs at background priority, or that usagemux is not installed. `codemux doctor` still reports the first and the last.

- When more than 10 s pass before the agent starts, codemux prints one line on stderr with the time of each step.

- Leftovers of earlier runs are removed while the agent runs, not before it starts.

- codemux accepts a usagemux reading with fields it does not know.

### Removed

- The limit on parallel runs. The `runSlots` setting is accepted and ignored with one line; `CODEMUX_RUN_SLOTS` and `CODEMUX_RUN_SLOT_DIR` are ignored. A run no longer exits 124 with `run_slot_timeout` or `preflight_timeout`.

- The longer time limits at background priority. `CODEMUX_THROTTLE_FACTOR` is ignored.

### Fixed

- A launch was refused with "`scode --version` did not answer within 120000ms" although scode had printed its version and exited. An answer that is complete when the program ends with exit 0 is now accepted, also just after the time limit.

- On macOS every short command was followed by `/bin/ps -A`, which could take 20 s and stopped everything else in codemux meanwhile. The process table and the account home now come from the system without starting a program.

## [2.3.6] - 2026-12-28

### Changed

- `run`, `tui`, `session`, and `check` without `-m` now pass an explicit model. Before, each harness used its own default, which could change without notice. The defaults are claude-opus-5-6 (Claude), gpt-6-astra (Codex), kimi-code/k3.1-pro (Kimi), glm-5.3 (Z.AI, before `opus`), gemini-4-neon (agy), and gpt-5.6-sol (Droid). They outrank a model set in the harness's own settings or in a variable such as `ANTHROPIC_MODEL`. The other harnesses have no shipped default, because the login or their settings decide which models exist; codemux passes no model there and prints a note. `-m harness-default` gives the old behavior for one launch. See [default models](https://github.com/bindsch/codemux/blob/main/docs/configuration.md#default-models).

- The launch line on stderr names the model and its source, for example `Running with claude (model: claude-opus-5-6, codemux default) (sandboxed)...`. `tui` and `session` print such a line too.

- The call log and the result envelope of a call without `-m` now name the default model in `model`, so codemux can estimate the cost of more calls (`cost_estimate_usd`).

- A session resumed without `-m` gets the model it was recorded with. Before, codemux passed no model on such a resume, and the harness could continue on another one.

- The versions of the built-in aliases now come from the table of the default models. Three aliases changed on Codex (see Fixed).

### Added

- `defaults` in `config.yaml` sets the default model per agent: `follow` a model family and `skip` versions, or `hold` one model. A repository can set the same key, and only that key, in `.codemux.yaml`. `--hermetic` launches do not read the repository's file.

- `doctor` prints the default model of every harness in the current directory and where it comes from. `list` marks deprecated agents, and `list --json` has a `deprecation` field.

### Deprecated

- The `gemini` agent. It still works, and each launch prints one warning on stderr. It will be removed in the next major release; use `agy` (Antigravity CLI). Since 2026-06-18 the Gemini CLI serves only Gemini Code Assist Standard/Enterprise licenses and paid API or Vertex keys, and it is not tuned for Gemini 4 ([README](https://github.com/google-gemini/gemini-cli)).

### Fixed

- The aliases `gpt5`, `gpt5-codex`, and `gpt53` now resolve to `gpt-5.6-luna` on Codex. Before, `gpt5` was `gpt-5.6`, which a ChatGPT login refuses ("The 'gpt-5.6' model is not supported when using Codex with a ChatGPT account"), and the other two were `gpt-5.3-codex`, which is not in that login's catalog either. An API key that offers an old model still gets it by its full name, for example `-m gpt-5.6`.

- On Linux, a sandboxed harness installed outside HOME, `/usr`, and `/opt` failed with exit 127, because the sandbox did not contain its program. codemux now grants the harness's own installed package and the packages it depends on, read-only (scode 0.6.7 or newer). It refuses an installation that it cannot grant safely and names the path.

- On Linux, a launch with `--harness-home` failed with "cannot enforce Linux block because its parent does not exist" when a folder such as `~/.cache` was missing. codemux now blocks the missing parent folder.

- On Linux, `check --hermetic --session` could not pass for Claude, Codex, Kimi, and agy. The Kimi and agy sessions did not find a harness installed in the real home, the Claude comparison session could not see its configuration directory and login, and the Codex sessions stopped at the missing folder. The Kimi and agy sessions did not reach the operator's login. The Claude session with `--harness-home` failed on every platform, because Claude Code 2.1.317 dropped the description of the test skill.

- On Linux, a hermetic agy session could not be resumed ("the resumed agy login link was replaced"), because agy 1.6 saves its login by replacing codemux's link with a new file. codemux puts the link to the operator's login back and does not use that file.

- A plain run on the legacy `qwen-coder` program failed with "exited 0 with an empty answer" although it had answered. It returns the program's output now.

- A session with `--harness-home` that uses a provider override, or runs Z.AI, removed only its own agent's login from the directory. A login that a session of another agent had linked there stayed readable. codemux now removes the logins of all agents. The next session with a login links it again. A login entry that an earlier codemux version left without a record is not deleted: codemux refuses the launch and names the path when the entry leads to a login at its present place.

- `--no-web` works on Cursor. codemux passed the two web tools in `--exclude-tools`, and cursor-agent 2026.12.23 still offered them: in live runs the model fetched a page at `--auto medium`, and searched and fetched at `--auto high`. The run now names the tools it allows, without the web tools and the subagent tool.

## [2.3.5] - 2026-12-28

### Fixed

- `session --harness-home`: a directory used first with the operator's login and then with a provider override kept the login that the first session linked, so the second one could still reach it. This held for Kimi, Codex, Cursor, Droid, Gemini, OpenCode, Pi and Aider, and for the access-token copies of Qwen and, on Linux, Claude. codemux now records each link and copy it makes, removes the recorded ones when such a session starts, and makes them again for the next session on the login. It removes nothing that it did not record. An unrecorded entry that leads to the operator's login, or that has the form of codemux's own copy, refuses the session with its path. Links and copies that 2.3.4 and older made have no record, so delete them by hand once. A link from those versions is not recognized when the operator's login file was replaced or moved since; see [caller-owned session homes](https://github.com/bindsch/codemux/blob/main/docs/isolation.md#caller-owned-session-homes).

- On Linux without a runtime directory the run slots were in `/tmp/codemux-run-slots-<uid>`. Another local user could create that name first, and this user's runs then launched without the cap. The slots are in `~/.local/state/codemux/run-slots/<host name>/` there now, under the account's home from the user database. The runtime directory (`/run/user/<uid>`) still comes first, and `CODEMUX_RUN_SLOT_DIR` still names another one.

- A sandboxed Kimi session on a provider override was granted the operator's Kimi credential and refresh-lock directories when `HOME` was not the account home and its Kimi directory linked them there. The override's key authenticates such a session, so it no longer gets them. The same holds for a session whose Kimi `config.toml` authenticates by a key (`api_key` or `api_key_env`) and names no `oauth` credential. A `KIMI_API_KEY` in the environment does not count alone, because Kimi reads it only where the config names it.

- Every Gemini `--experiment-mcp` run was refused as "pinned to installed version 0.60.0", also with 0.60.0 installed, because codemux never read the installed version on that path. It reads it now as the launch check of other harnesses does, with one retry after a timeout, and the refusal of another release names the version found.

- A Cline `--experiment-mcp` run whose experiment server had already failed could still send the prompt to the model, because the prompt was in a file that Cline could read from its first moment. codemux now checks the server right before it starts Cline, and does not start it after a failure.

- An experiment run on Kimi accepted a session log without any message record as complete, also one that Kimi 2.5.2 or older wrote and that was cut off before its first message. Such a log is accepted only when its metadata line holds the two protocol versions that Kimi 2.6.0 and newer write; those releases write no message records. Any other fails with `harness_log_missing`.

- A stop could wait forever for a child that SIGKILL does not end, for example one blocked in the kernel. The macOS process-group read, the interactive wait of `run` and `tui`, the end of a session, and the close of the Pi experiment server now give up a few seconds after the SIGKILL. After such a wait gave up, codemux (or Pi) still did not exit while the child, or a process that had inherited its output pipe, stayed alive. It exits now, also after a captured command, the experiment MCP server, the session check and a live-gate probe.

- codemux took a file at `.gemini/.codemux-antigravity-unified-session` in a `--harness-home` directory for its own record when the file was empty or held three numbers, and could replace it. The record now starts with a line that names codemux, and nothing else is replaced. A record of version 2.3.3 still counts when it names the sign-in method file exactly.

- When codemux creates a directory in an agy home, an OpenHands session home, a `--harness-home` directory, or a home that gets the keychain link, or Kimi's refresh-lock directory, the mode now comes from the `mkdir` itself. A `chmod` by path followed it, so a link put in the directory's place in between had its target's mode changed.

- An `--experiment-mcp` run whose version probe timed out twice (an overloaded machine) ended as an experiment failure with exit 1. Codex with `--tools none` at writable autonomy, and Cline with `--tools none` under `CODEMUX_ALLOW_UNTESTED_HARNESS=1`, refused such a timeout as an unverified harness. All of them exit 75 now, as other launches that need a known version do, also when the cleanup after the timeout fails. The recording of such a run names the timeout with the new failure code `version_probe_timeout`, not `protocol`.

- `doctor` gave usagemux 5 s more than a launch does (65 s at the default quota timeout), so it could call a usage reading healthy that a launch times out on. It gives the launch's own timeout now. Where doctor waits longer because the provider is known to be slow, an answer after the launch's timeout is reported as one a launch may not get. It also says that `usagemux --version` did not answer in time, where it named an exit code.

- At macOS background priority these reads still had their unscaled time limits: `usagemux --version` (10 s, which now also gets one retry), `doctor`'s sandbox test command and its spend check, the usage read after a Cline session, the cost read after a Codex run, and the wait of Codex and Kimi experiments for the native call ID. They are multiplied by 4 there now, as `docs/harnesses.md` says of internal limits.

- The refusal of an agy home whose sign-in method file is not codemux's now gives the reason that applies: the file is not the empty one codemux makes, or codemux has no record of making it. Before, it named a missing record in both cases.

- The usage check after a run-slot wait could still run past the run's time limit when codemux moved to background priority between setting time aside and the query. One reading of the priority now covers the whole check.

- `--print-sandbox` left out `--keep-env CODEMUX_RUN_SLOTS` in a scrubbed sandbox when `CODEMUX_RUN_SLOTS=0` was set or `runSlots` was configured, although the real run passes it. The preview now shows it.

- `make live-gate` reported a Cursor run that was refused for a used-up limit as FAIL, because Cursor 2026.12.23 prints `Error: command failed unexpectedly.` after the refusal. That line, directly after that refusal, now keeps the SKIP.

## [2.3.4] - 2026-12-28

### Security

- On macOS, codemux 2.3.0 through 2.3.3 loaded and ran a file named `libSystem.B.dylib` from the directory it was started in. A project that contains such a file could run its own code as you, outside the sandbox, whatever `--sandbox`, `--sandbox-trust` or `--hermetic` said. codemux read its own scheduling priority through a system library that it named without a path, and macOS also looks for such a name in the working directory. The library is now loaded by its full path. Linux is not affected. Upgrade before you start codemux in a project you do not trust.

## [2.3.3] - 2026-12-28

### Fixed

- On a loaded Mac, stopping a run could print `could not send SIGKILL to process group <n>: kill() failed: EPERM` although every process of the group had already exited. codemux now reads the group again after the refusal and prints the line only when a live process is left or the read fails.

- `make live-gate` could stand still when `runSlots` was configured: its probes waited for a slot behind every other codemux run on the machine, and the wait counted against each probe's time limit. The gate's probes now skip the limit unless `CODEMUX_RUN_SLOTS` is set in its environment.

- At macOS background priority, `codemux doctor` without `--timeout` still stopped a version probe after 10 s and `codemux session` without `--shutdown-grace` still stopped the harness after 30 s, although `docs/harnesses.md` says that both defaults are multiplied by 4 there. They now are. A value given on the command line is used as it is. `--help` names the two defaults.

- With a umask that strips the owner's own permission bits (0400 or 0700, for example), every headless Cline run failed with a permission error, because codemux could not reopen the file that carries the prompt. The file and its directory now get their modes (0600, 0700) whatever the umask is.

- A Cursor session with an auto-review stop rule whose harness writes a lot to stderr, with codemux's own stderr on a slow pipe, made codemux queue all of it in memory. Codemux now reads the harness's stderr only as fast as its own is taken, so the harness waits, as it does when it writes to that stderr directly. If the reader of codemux's stderr is gone, the harness is not held up.

- A harness's stderr line longer than 64 KiB was checked in full against a stop rule (Cursor's auto-review fallback) when it arrived in one piece, so text past the documented limit could stop the run. Only the first 64 KiB of a line are checked now.

- The usage check after a run-slot wait could reserve too little time for its own end when codemux moved to background priority during the check. Both of its reserves now come from one reading of the priority.

- A version probe under a bound of less than 50 ms (`codemux doctor --timeout 0.001`) was reported as `timed out after 0 s`. The message now names the bound to the millisecond (`0.001 s`).

- When a Cursor run timed out on a second start, codemux corrected the time in the first line that read `agent timed out after <n>ms`, also when the harness had printed it, and left its own last line with the shorter time. It now changes only its own line.

- agy with `--harness-home <dir>`: when the operator's home had no `~/.gemini/antigravity-unified-session` (the file that selects agy's sign-in method), codemux deleted an empty file at that path in the caller's directory, also one that agy or the caller had made. Codemux now records the file it makes there and removes only that one. Any other entry stays, and the launch is refused with its path. A file with content, a link or a directory at that path, which was accepted without a message, now refuses too, also in the private homes codemux manages. A file that codemux 2.3.2 made in a `--harness-home` has no record: if you have changed agy's sign-in method since, remove it once.

## [2.3.2] - 2026-12-27

### Fixed

- Every `--hermetic` and `--harness-home` agy run and session failed with "Error: authentication required. Run 'agy' to log in, then retry." on agy 1.6.4, while the same account worked without those options. agy 1.6 selects its sign-in method from an empty file, `~/.gemini/antigravity-unified-session`, and reads the token in the login keychain only when that file exists; codemux's private home linked the token file and the keychain but had no such file, so agy logged "Unknown auth method" and never looked at the login. A private agy home now gets its own empty file at that path whenever the operator's home has one. Only the presence is carried over: the operator's file is never opened, the home's file is not a link, and the sandbox needs no new grant.

## [2.3.1] - 2026-12-25

### Fixed

- A Cursor run that the provider refused for a used-up limit ("ActionRequiredError: You've hit your usage limit ...") was recorded like any failed run. The call ledger now closes that row with the finish `provider-quota-refused`, as it does for agy's and Kimi's refusals, and the live gate reports such a row as `SKIP` with the reason instead of `FAIL`, also when codemux's note that a `--result-json` run printed no result line follows the refusal. A refusal followed by a report that a signal to the run's process group was refused stays a `FAIL`. The run's exit code and output are unchanged.

- `codemux doctor` reported "--keep-env unsupported: could not probe the installed scode (--help did not exit cleanly)" on every machine with a real scode, and marked the scode row as a warning. Doctor ran that one probe with an empty environment, and scode refuses to start without a usable `HOME` ("scode: unsafe HOME"). The probe now gets doctor's own environment without the `SCODE_*` variables, like doctor's namespace probe. Launches were not affected: they always passed their environment to the probe.

## [2.3.0] - 2026-12-23

### Added

- `runSlots` in the configuration caps how many `run` launches a user runs at once on the machine, across every caller that reads a configuration with the key (or sets `CODEMUX_RUN_SLOTS`), whatever `$HOME` each one has. A run takes one of that many slot files under an exclusive `flock` before it launches and waits when all are taken; the wait counts against `--timeout`, and a run with no time left exits 124 without launching. A run holding a slot exports `CODEMUX_RUN_SLOTS=0` to its agent, so the agent's own `codemux run` calls are not capped. `CODEMUX_RUN_SLOTS` overrides the key per caller (`0` or `off` for no cap). Unusable slot files produce a warning and an uncapped launch. A run that waited checks the quota gate again with a new reading (no codemux cache, `USAGEMUX_CACHE_TTL=0` for usagemux), bounded with its teardown by the run's time left; a run that times out before launching prints codemux's own `--result-json` envelope: every field of the `codemux` block, `failure_code` `run_slot_timeout` or `preflight_timeout`, and `timeout_seconds`. The harness version is checked before the wait; a run whose harness binary changed during the wait is refused (exit 64), so it never launches a version nobody checked. Slot files live in `~/Library/Application Support/codemux/run-slots/` on macOS and `/run/user/<uid>/codemux-run-slots` (or `/tmp/codemux-run-slots-<uid>` without one) on Linux, so on Linux never in an NFS-shared home (a macOS home on a network volume would share its pool); on Windows, which has no `flock`, a capped run warns and launches uncapped. Absent, nothing changes. `CODEMUX_RUN_SLOT_DIR` names another directory for the slot files (an absolute path); an existing one whose mode is not 0700 is not changed but treated as unusable. The locks load musl's `libc.so` where glibc's `libc.so.6` is missing. Several fan-outs at once had put 40 agent processes on one laptop.

### Fixed

- `codemux run -a cursor --auto medium` could run until its timeout without executing one command (seen with cursor-agent 2026.12.23 and Composer 2.5 on a heavily loaded machine). Medium is Cursor's `--auto-review`, which Cursor grants at each start only when its backend's model list loads with a classifier-capable model and the team allows it. Otherwise Cursor prints "Auto-review is unavailable for this session (it requires a classifier-capable model and team permission). Falling back to Allowlist." and continues in a mode where a headless run rejects every command that needs approval, so the run was below the level it was asked for. Codemux now stops such a run when that line appears: it ends the harness's own process group, prints "codemux: cursor cannot run at --auto medium with the model \"composer-2.5\": ... Run it again (Cursor decides this at each start from its backend's model list), name a classifier-capable model (for example -m auto), or choose another level (--auto low or --auto high)" and exits **64**. This applies to plain runs, `--result-json` runs and session turns; a session ends with a fatal `error` event that carries the same text. `--force` is never substituted. Cursor offers nothing to check before launch (`--list-models` prints ids and names only), so the stop happens at Cursor's own report. The TUI is unchanged: Cursor shows the line there and asks before each command. The runner gained a general stderr stop rule for this (`stderrStopRule` on an adapter): it acts only on the process group of the child the runner started. A rule is shown stderr line by line, each complete line once and a line split across chunks again from its start, and at most the first 65,536 characters (64 × 1024) of one line, so a run that writes much stderr is not scanned again on every chunk. A session turn at medium has its stderr piped for the rule; every byte is still written through to codemux's stderr, including what Cursor writes right before it exits (the session waits for that, for at most the one-second pipe give-up after the process tree was killed), and a failure of the rule or of a write never stops codemux from reading the pipe.
- `codemux run -a cursor --auto medium` now starts the run again by itself when Cursor's Auto-review fallback (previous entry) comes from Cursor's startup race: the line appeared while Cursor's stdout held nothing but the `system` start event and the `user` echo of the prompt. Codemux stops that attempt, prints "codemux: Cursor reported that Auto-review is unavailable before the model answered, which happens when its model list has not loaded at start; starting the run again (attempt 2 of 3)" on stderr and launches the same command again, for at most two retries (three attempts). What the stopped attempt wrote to stderr is printed before that line, so no attempt's diagnostics are dropped. `--timeout` bounds all attempts together: each later attempt runs on the time that is left, and no attempt starts with none left. After the third fallback the run fails as before with "codemux: cursor cannot run at --auto medium with ..." and exit **64**. A run that printed any other stdout line before the line (an assistant, tool, usage or result event, an event of an unknown type, or a line that is not JSON) is stopped and never started again, so nothing the model did runs twice. This applies to plain and `--result-json` runs, direct and sandboxed. A session turn is not retried and keeps the immediate stop: its events have already been sent to the caller, and the first attempt may already have named the session, so a second process would be a different session.
- Every headless Cline run failed on Cline 3.0.77 with "<folder> is not a trusted folder. Run `cline` there in a terminal to trust it, or set CLINE_TRUST_WORKSPACE=1." followed by "codemux: cline reported invalid or missing run_result", unless the working directory was already on Cline's trusted list. Cline 3.0.77 added that list as a start check for headless prompts. Codemux now sets `CLINE_TRUST_WORKSPACE=1` for each headless Cline run (plain, provider-override, `--hermetic`, `--tools none`, experiment), for that process only. The check does not select what Cline loads, so the rules are unchanged: codemux refuses project hooks, plugins, MCP and settings before launch, and a `--hermetic` run still refuses `AGENTS.md`, `.cline`, `.clinerules`, `.agents` and `.claude/skills` in its working directory. No TUI launch sets the variable, with or without `--enable-playwright-mcp`, so Cline still asks the person at the terminal. Sessions were not affected (`--acp` is not gated; a session's child carries the variable too, and `--acp` does not read it).
- Every headless Cline run failed on Cline 3.0.77 with `{"type":"error","message":"prompt cannot be empty"}` followed by "codemux: cline reported invalid or missing run_result", once the trusted-folder check above let it start. Cline 3.0.77 reads its prompt from stdin only when stdin is a FIFO or a regular file; codemux wrote the prompt to a pipe that the runtime creates as a socket pair, so Cline ignored it and ran the blank placeholder argument. Codemux now gives a Cline run a regular file as its stdin: it writes the prompt to a file (mode 0600) in a new directory of its own (mode 0700) under the temporary directory, opens the file for reading, removes the directory, and starts Cline with that open descriptor as stdin. The file has no name on disk by the time Cline runs, so nothing is left behind by a timeout, a signal or a kill of codemux, and a sandboxed run needs no extra path grant because Cline inherits the descriptor through scode. The prompt still never appears in argv. This covers the direct and the sandboxed path, `--result-json`, provider-override, `--hermetic`, `--tools none` and experiment runs (an experiment run sent the same prompt down the same pipe and failed the same way). Cline 3.0.74, which reads any stdin that is not a terminal, behaves as before. Sessions were not affected (`--acp` reads stdin without that check).
- A sandboxed Antigravity launch on a machine that exports `GEMINI_API_KEY` or `GOOGLE_API_KEY` failed with "Error: authentication required. Run 'agy' to log in.", while an unsandboxed plain run worked. This hit every `--hermetic` and `--tools none` run, which need the sandbox, and so every `cmx` call. Codemux took any such key for agy's authentication and gave the private home no sign-in: no file-token link, no token grant, and `--no-login-store`. Agy uses the key only when its own `settings.json` selects it, and otherwise ignores it. Codemux no longer takes these keys for agy's authentication. Every sandboxed or hermetic agy launch (`run`, the `check` probes, `session`, `tui`) now links and grants the operator's sign-in exactly as it does with no key in the environment, and no settings file, marker or environment variable changes that grant.
- On macOS, a run that timed out printed "could not send SIGKILL to process group: EPERM" although nothing was left to stop. macOS answers EPERM for a process group whose members have exited and are not yet reaped, which is the state of a harness that died on the first signal when the SIGKILL follows. Codemux now recognizes that case from the process table it reads before the signal and prints nothing; a group with a live member is still reported, and so is any refusal when the table could not be read.
- On a Mac under heavy load, codemux printed "could not read the process table (/bin/ps exited null)" and ran without its walk of the harness's process tree, because reading the table was limited to one second. The limit is now five seconds. A read made while codemux waits out the grace period before SIGKILL is limited to what is left of that period (at least 250 ms), and a read cut off by that shorter limit prints no warning. The read that precedes each signal keeps the five-second limit, so on a host where `ps` is that slow the SIGKILL can follow the grace period by up to five seconds, where it was one. The same limit applies to every other read of the table, including the owner checks made while the session registry's lock is held, so on such a host those can also take up to five seconds, where they gave up after one.
- On a machine that throttles the calling process (a macOS process moved to background priority runs on efficiency cores with throttled disk I/O), launches failed for reasons that named the harness, not the machine. A `kimi --version` that takes 0.3 s did not finish within the 30 s bound, and a session-floor launch then exited with "could not determine the kimi version, so Codemux cannot confirm the session floor 2.5.2", the message for an unsupported release. Three changes:
  - A version probe that did not finish within its bound is no longer treated as a probe whose output named no version. The launch gate retries it once under three times the bound. If that also does not finish, a launch that refuses an unreadable version (a session-floor launch, Copilot, Cline) exits **75** with "the <agent> version probe timed out: <binary> did not answer within <bound> s, nor within <bound> s on the retry. This is a slow or overloaded machine, not an unsupported <agent> release." A launch that only warns on an unreadable version warns with the same sentence and continues. A probe that answered without a version is refused as before, and `CODEMUX_ALLOW_UNTESTED_HARNESS=1` still downgrades the timeout to a warning. `doctor` prints `unreadable (timed out after <bound> s)` with the state `VERSION-UNREADABLE` (a warning) on every harness, Copilot and Cline included, and a remedy that names the machine and says what a launch does after its retry (Copilot and Cline exit 75; on the other harnesses `codemux run` warns and continues and `codemux session`, which needs the version for its session floor, exits 75); on a contract that refuses an unknown version it still reports `VERSION-BELOW-MIN` for a version that is unreadable for any other reason. Every launch probes the version again; no reading is kept between launches. `codemux check --hermetic --session` exits **75** as well when one of the `codemux session` children it starts exits 75 for this reason: it prints "Error: the <session> did not start: the <agent> version probe timed out: ..." with the child's own sentence (for the control session the line is "Error: hermetic <agent> session answered OK, but the check proved nothing: the session did not start: ..."), where it printed "the <session> exited 75" and exited 1 like any failed check. This holds for each of the check's sessions (hermetic, control, resumed, and both `--harness-home` sessions) on every harness. The check reads this from four facts together: the check did not stop the child and the child's pipes closed, the child's exit code 75, no `session_started` event, and the timeout error line on the child's stderr (a stderr line of more than 8,192 characters is not read as that line). A child that exits 75 any other way is a failed check (exit 1), and the check still prints that child's stderr. The check also waits long enough for the child to get there: it stopped a session child at `--timeout` plus 30 s, which is 90 s at the default `--timeout` of 60, while a child whose version probe times out twice needs 120 s (30 s, then 90 s) to exit 75, so on every harness but Cursor the check reported "the session ran past its deadline and was stopped" and exit 1. The check's deadline for a session child is now `--timeout`, plus the probes the child runs before its own `--timeout` starts (the version probe and its retry, and the five scode probes of a sandboxed launch, 30 s each), plus the 30 s grace: 360 s per session at the default `--timeout`, 260 s on Cursor, and 240 s on Gemini, Goose, Pi and Qwen, which run no version probe. This is the live gate's allowance for one launch, computed by the same function (`launchProbeAllowanceWith`, `src/launch/probe-allowance.ts`) from one reading of the throttle factor.
  - Codemux reads its own scheduling priority (on macOS, with `proc_pidinfo`, which starts no process). At background priority (PRI 4 or lower) it multiplies its own internal time bounds by 4 and prints one stderr line per process: "codemux: this process runs at background priority (PRI 4), so codemux's internal time bounds are multiplied by 4. --timeout is unchanged. ...". The bounds are the version probes (harness and scode), the process-table read and the one-group read (`ps -g`), the quota gate's usagemux timeout (never past usagemux's 300 s maximum) with its shutdown grace, the grace waits before SIGKILL and for output pipes (the experiment server's drain, the inventory recheck and the experiment bridge's abandonment use the same scaled waits, so their order is the same as without scaling), the wait for peers after a signal, the session's default shutdown grace, the hermetic check's kill and drain grace, and the live gate's default per-row bound, outer grace and loopback bound. `--timeout`, `--shutdown-grace` and `doctor --timeout` are used as given. A wait that uses a bound twice, or several bounds together (the SIGKILL delay with its grace deadline and the pipe give-up, the process-table read and its warning, the session's pipe give-up, the quota recheck's grace), reads them once, so a move to background priority while the wait is set up cannot leave one of them scaled and the other not. The live gate's own bound on a row now also covers the probes a child runs before its `--timeout` starts, where it covered only `--timeout` and one grace. Per launch these are the harness version probe plus its retry at three times the bound (120 s for a 30 s bound, 480 s when scaled), and the scode probes of a sandboxed launch, which every gate row is: three `scode --version` and up to two `scode --help`, each under the 30 s scode bound (150 s, 600 s when scaled). The grace, the harness version bound and the scode bound are scaled by one reading of the factor. `doctor` gives usagemux the same timeout as before (at most the 300 s usagemux accepts) and bounds its process at that plus the shutdown grace, the sum a launch allows, so a usage read that a launch accepts is not cut off by the row. `CODEMUX_THROTTLE_FACTOR=<n>` (1 to 100) sets the factor; `off`, `0` or `1` turns this off. The layout of the structure the priority is read from was checked on macOS 27.3 only, so a reading is used only when the call returns the expected size and the value is a possible priority (1 to 127); any other reading counts as unknown, with no scaling and no line. On other platforms nothing changes.
  - On macOS, "could not send SIGKILL to process group <pid>: EPERM" was still printed for a group of exited members when the process table could not be read. Codemux now reads the states of that one group's members in that case (`ps -x -o stat= -g <pgid>` with a one-second bound, which lists members of every user and exited members that are not reaped): when every member is a zombie, or the group has no member left, nothing is printed. A live member (also one with other credentials, after the leader exited), a remembered descendant or a failed read keeps the report. Codemux does not wait for this read when it sends the signal: the signal call returns, the SIGKILL follow-up and the other waits keep their times, and the line is printed or left out when the read ends. If codemux exits before the read ends, the line is printed. The process-table warning now reads "/bin/ps did not finish within <n> s" for a read that timed out, where it read "/bin/ps exited null".
- Every Kimi experiment (`run -a kimi --experiment-mcp`) failed with "experiment failure [inventory_mismatch]: Kimi llm.tools_snapshot must expose exactly the experiment tools" on a model that declares the `dynamically_loaded_tools` capability, which includes the default models of Kimi 2.10.0 and 2.11.0. For such a model Kimi defers the tools of every MCP server: the request carries only its built-in `select_tools`, and the model must load each tool by name first. The experiment's private `mcp.json` now marks its server `"deferred": false`, and the experiment profile denies `select_tools` (`disallowedTools`), so the first request again carries exactly the experiment tools. The check itself is unchanged.
- With that repaired, the same experiments failed with "experiment failure [harness_log_missing]: Kimi assistant message count does not match completed steps". Kimi 2.6.0 stopped writing `agent.message.appended` records to its wire log, and codemux required one per completed step. A wire log that holds no such record is now verified from its loop events: the tool message content is the loop result's `output`, and the raw argument string is the call's `argsRaw` (Kimi 2.10.0 and newer), which must parse to the recorded arguments (except for a call Kimi itself rejected for unparseable arguments, whose raw string is kept as it is). A log that holds any `agent.message.appended` record is still held to the previous rules.
- `codemux check -a kimi --hermetic --session` failed on macOS with "EPERM: operation not permitted, mkdir '<home>/.kimi-code/.codemux-canary/…/.kimi-code'" and then "the first turn's resume hint named no session id". The check ran its sessions with HOME set to a stand-in operator home that it planted under the real `~/.kimi-code`, and scode 0.6.6 and newer block the whole account home when HOME names another directory, so the stand-in and everything in it was blocked. On macOS the check now plants the stand-in under the temp directory, outside the account home (a `TMPDIR` that resolves inside the account home is refused with exit 64 and the reason). A real `session -a kimi --hermetic` and `run -a kimi --hermetic` were not affected.
- A sandboxed Kimi session whose brand home links its `credentials` directory into an account home that scode blocks lost its login. Codemux now grants the resolved credential directory and the `oauth` refresh-lock directory beside it in that case, and only when each resolves to the account home's own Kimi store (a link pointed anywhere else gets no grant); the sandbox command of a launch whose HOME is the account home is unchanged.
- `codemux session -a kimi --harness-home <dir>` failed on a fresh directory with "No model configured. Run `kimi` and use /login to sign in" (seen on Kimi 2.10.0 and 2.11.0). The caller home shared the operator's tokens, and Kimi keeps the signed-in provider and its model list in `config.toml`. A caller home that has no `config.toml` now gets one with the operator's `default_provider`, `default_model`, `providers` and `models` tables and nothing else, rebuilt field by field from a fixed list. When the operator's login config holds anything outside that list (a non-empty `api_key`, `custom_headers`, `env`, an `oauth` value that is more than the pointer to the token store, an endpoint or sign-in host with credentials, a query string or a fragment, or any field a login does not write), nothing is written, codemux says so in one stderr line, and the caller home is left for the caller to configure. A `config.toml` the caller wrote is never changed.

### Changed

- An Antigravity launch with `GEMINI_API_KEY` or `GOOGLE_API_KEY` in the environment is now granted the sign-in (agy's file token, and the Keychain with `--sandbox-login-store`) where it was withheld before. `--sandbox-no-login-store` and `--sandbox-trust untrusted` still withhold it. A hermetic Antigravity session that an earlier version created with such a key (a key-route session) is refused on resume: its home holds no sign-in, and codemux no longer runs agy on a key. The refusal says so in one line; start a new session. The stderr notice for an unsandboxed API-key Antigravity session is gone, since codemux no longer distinguishes that case. On macOS, a sandboxed Antigravity launch with such a key and without `--sandbox-login-store` now prints the "the sandbox was not granted the login store" notice, as a launch without the key always did. The token grant is made only when the token path resolves to a regular file; a directory there, or a link to one, refuses the launch, because the grant is recursive. A resumed Antigravity session home or a reused `--harness-home` that holds a token file of its own while the operator has no token is refused instead of launched with that leftover. With `--harness-home`, codemux no longer exempts `GEMINI_API_KEY` or `GOOGLE_API_KEY` from `--sandbox-scrub-env` for Antigravity.
- `codemux doctor` and the other login reports no longer count `GEMINI_API_KEY` or `GOOGLE_API_KEY` as an Antigravity login, because no codemux launch authenticates Antigravity with one. Antigravity's token path may be a link only to another Antigravity token file: a link to any other file refuses the launch, and so does a path that cannot be examined (a link that loops, a parent that is not a directory), each with a message that names the path.

## [2.2.0] - 2026-12-06

### Added

- `--sandbox-provider-net` on `run`, `session`, `tui`, and `check`: the sandbox runs with the network off and one way out, a filtering proxy in the codemux process that reaches the harness's model provider and nothing else. The agent's own commands (`curl`, `pip`, `git`) get the proxy's 403 for every other host, and there is no name resolution inside the sandbox. For an HTTPS tunnel the proxy also requires the server name of the TLS handshake to be the host the tunnel was asked for, so an allowed host on a shared front end does not lead to another site. Requires `--sandbox` and scode 0.7.0 or newer, and cannot be combined with `--sandbox-no-net`. Claude, Z.AI, and Codex were run live on macOS; the other harnesses' host lists come from their code. Gemini, Copilot, OpenCode, Pi, Goose, Aider, OpenHands, and Cline need a provider override under the mode, and the mode is not available for Antigravity, which takes none: Antigravity and Gemini reach their provider through Google's shared front end, where a request for an allowed host was shown to reach another Google service; Copilot's provider host also serves public repository content; the rest serve several providers. A provider override's endpoint replaces the list. Codemux prints the refused targets on stderr at the end of the process. The call ledger marks such a run with `sandbox_provider_net: true` beside `sandbox_no_net: true`. Codex's native cost is not read under the mode.
- Sessions record the mode: a session created with `--sandbox-provider-net` resumes with it or with `--sandbox-no-net`, and a session created with `--sandbox-no-net` cannot resume with `--sandbox-provider-net`.

### Changed

- The refusal of a resume that turns the network on for a session created without it now reads "cannot resume with the network on" and names the flag the session was created with.

## [2.1.0] - 2026-12-03

### Added

- `codemux session --resume <id> --rebind-cwd` resumes a session in a directory other than the one it was created in, for a workspace that moved. The flag must be typed and lifts the directory rule only; every other resume rule still applies, a recorded `--sandbox-block` path inside the old directory must also be named under the new one, and the flag is refused with `--experiment-project-settings`. `session_started` carries the new field `cwd_rebound_from` (the recorded directory, null when the session was not moved), and the registry record then holds the new directory. Claude, Z.AI, Codex, Copilot, Aider, OpenHands, OpenCode, Antigravity, Droid, and Cline sessions can move. Cursor, Gemini, Qwen, Pi, Kimi, and Goose bind a session to its creation directory: the flag is refused for them with exit 64 and the token `session_path_bound`. Codemux does not rewrite a harness's session store. A moved Cline session reports unknown usage on resumes after the one that moved it.

### Changed

- Every resumed Droid session turn now passes `--cwd` with the session's working directory. Droid otherwise restores the directory its session file recorded.
- The refusal of a resume from another directory now carries the token `session_cwd_mismatch` and names `--rebind-cwd`. The exit code is still 78.

## [2.0.10] - 2026-12-01

### Fixed

- A sandboxed run refused to start on a heavily loaded machine: the check of the installed `scode` version gave up after 5 seconds. The limit is 30 seconds, the same as a harness version check, and a timeout now reads "`scode --version` did not answer within 30000ms" instead of "agent timed out". `codemux doctor` waits the same 30 seconds for `scode --version` (it gave up after 10), so it does not report as broken a `scode` that a launch accepts.

## [2.0.9] - 2026-11-30

### Changed

- Droid calls no longer get a list-price cost estimate. Droid reports thinking tokens beside its output count, and no recorded sample shows whether the output count includes them, so an estimate could be too low. An estimate that 2.0.8 stored on a Droid ledger line is no longer shown by `codemux calls` or added by `--sum`; `--json` still prints the stored line unchanged. Codex, Agy, Cursor, and Kimi are estimated as before.

### Fixed

- `codemux calls --sum` did not count a successful call that measured zero tokens and had no price among the records that carry no estimate, so the list-price line could be missing. It is counted now.
- A failed call whose cost had overflowed kept its zero token counts as a measurement. The counts are recorded as unknown, as for every other failed call that reports zeros.

## [2.0.8] - 2026-11-30

### Added

- The call ledger stores a list-price cost estimate for calls whose harness reports token counts and no dollar cost, on Codex, Agy, Cursor, Droid, and Kimi, when the harness reported no cost and the call names a model in the price table and reports its input, cached-input, output, and total counts. The other harnesses are not estimated: they report their own cost, sum several models' tokens (Copilot), leave billed thinking tokens out of the output count (Gemini CLI), or never report a cached count (Qwen). A session is estimated from its turn records, not its closing record. Ledger lines written before 2.0.8 show no estimate. The new field `usage.cost_estimate_usd` sits beside a null `cost_usd`, which stays what the harness reported. A `--result-json` envelope carries the same figure as `codemux.usage.cost_estimate_usd`. `codemux calls` shows the estimate in the COST column with a leading `~`, and `calls --sum` prints `Totals list-price estimate ...` and one figure for all cost buckets together, `Totals all cost figures ...`. The prices are the providers' API list prices as of 2026-11-29 for the GPT-6, GPT-5.6, GPT-5.5, GPT-5.4, `gpt-5.3-codex`, Gemini 4, and Gemini 3.8 Flash models, plus the existing `codemux complete` table. The estimate is not a bill: it uses the short-context standard price and prices cache writes as cache reads. A call with no named model, a model outside the table, or a provider override has no estimate. See [estimated cost](https://github.com/bindsch/codemux/blob/main/docs/results-and-usage.md#estimated-cost).

### Fixed

- A failed call whose harness reported zero token counts was recorded as 0 tokens and $0. A Z.AI run that failed after minutes of requests then looked free. Such a call is now recorded with unknown usage for every harness, in the ledger and in the `codemux.usage` block of a `--result-json` envelope, a failed Claude or Z.AI session turn no longer adds its zeros to the session total, and a session's closing record of zero tokens is recorded as unknown. A positive cost beside the zeros is kept. A successful call's zeros stay zeros.

## [2.0.7] - 2026-11-24

### Fixed

- On macOS, a harness that codemux started with a private HOME could make macOS show the dialog 'A keychain cannot be found to store "<name>"'. A process finds its default keychain under `$HOME/Library/Keychains`, the private homes had no such entry, and a harness that stored a keychain item in that state raised the dialog. Every private home now holds `Library/Keychains` as a symbolic link to the account's keychain directory, and `Library/Preferences/com.apple.security.plist` as a link when the account has that file. This covers hermetic run and session homes (Codex, Kimi, Droid, Aider, OpenHands, Cline, OpenCode, both Antigravity login routes), the Qwen experiment home, `session --harness-home` directories, and the scratch homes of `check --hermetic` and `check --hermetic --session`. The link names a directory. It selects no login, and codemux still never opens, reads, or writes a keychain.
- Every process codemux starts for a harness is checked again at launch. The check reads the HOME of the child's environment and the HOME that `env` wrappers in its argv leave the program with (a later `HOME=<dir>` replaces an earlier one), links the keychain directory into both, and refuses the launch when a home cannot be linked, so an adapter that prepares no link is still covered. A test scans `src/` and `scripts/` and fails when a file starts a process any other way.
- The test preload links the keychain directory into the suite's temporary HOME, so the installed harness binaries that `make contracts` runs with `--help` start with a default keychain.

### Changed

- **Upgrade constraint, macOS:** a sandboxed launch requires scode 0.6.11 or newer and refuses older versions before any harness process starts (`scode <version> is too old; 0.6.11 or newer is required on macOS`). scode 0.6.9 and 0.6.10 are refused as well: 0.6.9 also denied `com.apple.SecurityServer`, and Codex could not load the system root certificates inside the sandbox; 0.6.10 declined the Keychain login for Antigravity with `--tools none`, in sessions and in hermetic runs. scode 0.6.11 denies the Mach services a keychain or authorization dialog is requested through (`com.apple.authd`, the security agent names, and `com.apple.securityd.xpc`) whenever the login-store grant is not applied, so a sandboxed harness whose keychain directory is blocked can no longer reach the dialog. `codemux doctor` reports an older scode as `SANDBOX-TOO-OLD`, and `codemux verify --show-scode` prints the refusal. Linux floors are unchanged, and no existing floor is lowered.
- A launch refuses when a HOME it would give a child holds its own `Library/Keychains` entry through which no `login.keychain-db` resolves: a non-empty directory, a file, or a link that leads elsewhere. This applies to a caller's `--harness-home` directory too. An empty directory is replaced by the link, and an entry that already resolves a login keychain is kept. A launch whose HOME is set to the empty string is refused on macOS for the same reason, unless the account itself has no default keychain (a service account): nothing can be linked then, and no HOME is worse than the real one.
- A launch also refuses when such a home's `Library/Preferences/com.apple.security.plist` records a default keychain that does not exist (`the recorded default keychain does not exist: <path>`). The file is read with `/usr/bin/plutil` (`DefaultKeychain.0.DbName`); a `.keychain` name stands for its `-db` file. A `DefaultKeychain` array whose first element names no keychain refuses too (`the preference file records no default keychain: <file>`), because macOS has no default keychain for an empty array, and codemux does not rely on the fallback macOS was observed to make for a malformed first element. The `LoginKeychain` key is held to the same rule. A recorded name with a control character, or one that is neither absolute nor `~/`-relative, and a file that cannot be read (`the preference file cannot be checked: <file>`) refuse as well. A file without either array, an empty or unparsable file, and a directory at that path are accepted.
- The account home is read from the directory service including a home path with spaces. If it cannot be established on macOS, a launch whose HOME does not already resolve `Library/Keychains/login.keychain-db` is refused instead of started without a link.
- The launch check reads a child's HOME from real wrapper positions only: argv[0] and the command after scode's `--`, parsed as env(1) reads it, including `env -S`. Words in a program's own arguments are never read as a HOME. An `env` or shell wrapper that cannot be read with certainty refuses the launch; any other wrapper program (`nice`, `timeout`) counts as the real program and is not read. An account whose own keychain preference file is broken or unreadable refuses every launch with a private HOME instead of leaving that home unlinked.
- On macOS the scode 0.6.11 floor is checked for every agent before a run starts its experiment server or probes the harness, not only for Antigravity. The same check now precedes the harness version probe of `tui` and `session` launches, and on macOS a missing scode is refused there too (elsewhere only for a harness with its own floor, as before). Every harness row of `codemux doctor` shows the floor.
- A `login.keychain-db` that is a directory, FIFO or socket no longer counts as a login keychain. A `Library` that is a symbolic link is refused, and a HOME spelled through `..` is resolved by the file system and refused when it names no existing directory; a relative HOME or `env -C` directory spelled through `..` is refused outright.
- A shell wrapper (`sh`, `bash`, `zsh`, `dash`, `ksh`, `csh`, `tcsh`, `fish`) with the name `HOME` in any argument other than as a read (`HOME+=`, `export HOME`, `${HOME:=x}`, a positional `HOME`) is refused, as `HOME=` already was. This is a text check; a program that changes HOME by other means is outside it.
- The keychain-home check runs before a launch re-verifies its executables, so no file work sits between that verification and the spawn.
- An `env -S` string is split at ASCII white space only, as env(1) splits it; a no-break space stays part of the HOME path.
- CI builds scode v0.6.11 (commit `932401a`) instead of v0.6.8.
- An account without `login.keychain-db` whose preference file records an existing default keychain is handled: a private home gets the Keychains and preference links and is accepted.
- An unsandboxed Antigravity session on an API key prints a notice that the Keychain is reachable from its private HOME. `session -a agy --harness-home <dir>` now replaces an empty `Library/Keychains` directory with the link instead of refusing it.
- With scode 0.6.11 the login-store grant is declined when the HOME scode runs with has a redirected `Library/Keychains`. This affects the Antigravity session canaries of `check --hermetic --session`, which run under a scratch HOME: they get no dialog and no Keychain login, and authenticate with the file token or an API key.
- An Antigravity private home on the API-key route now holds the `Library/Keychains` link as well. It still holds no link to the file token, and its sandbox still receives `--no-login-store`, so the key alone selects authentication.

## [2.0.6] - 2026-11-23

### Fixed

- With `--enable-playwright-mcp` on `claude` and `zai`, `read-only` and `low` deny every server tool named `browser_run_code*`, not only the two names known today, so a renamed variant of the code-execution tool is denied too. The rule is still by name.
- A Playwright socket directory whose setup fails after it is created is removed at once instead of when codemux exits.
- Codex 0.169.0 no longer warns about two ignored `-c` keys. `tools.view_image` moved to `features.view_image` (which `--disable view_image` already targets) and `multi_agent_v2.disable_native_tools` no longer exists. Launches that sent them before (no-tools and experiment runs, no-tools sessions, and the native cost read) still send them to a client below 0.169.0, where they are accepted, and neither is sent to a client 0.169.0 or newer; an unreadable version counts as below the ceiling. Each key is carried once per launch: a run that takes both the no-tools and the experiment branches no longer sends it twice, and the direct launch's native cost read is gated on the version the launch probed, so it no longer sends the removed keys on 0.169+.
- When a hermetic-session canary step fails on the answer text, its failure detail now carries a trimmed single-line copy (at most 200 characters) of the assistant's answer, so the next gate run records what the model actually returned. The answer keeps the detail's last entry — other lines cannot push it out of the ten-entry cap — and its control characters are escaped before printing.

## [2.0.5] - 2026-11-21

### Fixed

- A symbolic link planted at an agy session home's migration lock is refused by path instead of failing with a raw `ELOOP`.
- The 2.0.x agy home migration checks that `Library` is the home's own directory before it lists the private Keychains directory, so a planted link cannot make a refusal name the operator's Keychain files.
- The Kimi refresh-lock cleanup rechecks that the directory is the one it examined before removing anything, so a link swapped in between the check and the removal is not emptied. A swap during the removal itself is not excluded; only empty files and directories with Kimi's lock names are ever removed.
- A plain sandboxed agy session creates its conversations directory under the adapter's HOME, the one its links and grants use.
- Headless `claude` and `zai` runs with `--enable-playwright-mcp` can use the browser tools. Every call was refused before ("The user doesn't grant the permission to use mcp__playwright__browser_navigate"), and with the tools granted the browser still could not start inside the sandbox. A run now allows the server's tools at every `--auto` level, except that `read-only` and `low` deny the tools that run code in the server's own process (`browser_run_code_unsafe`, `browser_run_code`), and starts the server with `--isolated --headless --no-sandbox`. The sandbox allows a private per-launch socket directory (`/tmp/cmx-pw-<random>`, passed as `PWTEST_SOCKETS_DIR`, removed when the launch ends) and the Playwright browser install directory, read-only; the server's registry, which Playwright otherwise writes in its default cache directory, moves into the socket directory (`PWTEST_SERVER_REGISTRY`). The read-only grant needs scode 0.6.7 or newer. On these two agents `--no-web` cannot be combined with the option on `run`. A relative `PLAYWRIGHT_BROWSERS_PATH` is refused, and so is a relative `XDG_CACHE_HOME` on Linux when it would name the directory. The browser directory is judged by its resolved path, whatever names it: one that contains the home directory, overlaps a default-blocked path of scode other than the standard cache location, or overlaps a store the launch blocks is refused. `tui` and `session` launches get the same server settings and grants; `tui` keeps the browser window. A `--sandbox-block` that overlaps either directory is refused with exit 64. The other agents are unchanged.

## [2.0.4] - 2026-11-21

### Security

Native login-store access is off by default. On macOS, opt in for sandboxed Claude or agy with `--sandbox-login-store` or user/global config `sandboxLoginStore: true`. With this grant, every process inside the sandbox can read Keychain items whose access list trusts `/usr/bin/security` without a dialog. This includes the harness's own login and refresh token, and tokens other tools stored through `security`, for example a GitHub CLI token. Every process can read and copy `login.keychain-db`, which is encrypted with the account login password, and attack it offline. It can also create, modify, or delete files in `Library/Keychains`. The optional `Library/Preferences/com.apple.security.plist` is read-only when it exists, so the sandbox cannot change the default keychain or search list through that preference file. This is not per-item Keychain isolation.

`--sandbox-no-login-store` or `sandboxNoLoginStore: true` overrides any opt-in. Without the grant, codemux omits native login-store access and Claude's plaintext credential, staged-file, and refresh-lock grants. A Keychain login cannot then be used inside this sandbox; native file login or refresh that needs these grants also stops working. A supported API key or provider override can supply authentication instead. `--sandbox-trust untrusted`, provider overrides, and Z.AI never receive native login-store grants, even with opt-in; untrusted also disables networking and is refused for persistent sessions. With the grant, the harness can use and refresh its existing login in place: codemux does not read, copy, or change the macOS login and never runs `security`.

Staging conflicts now match uppercase and mixed-case hexadecimal names.

### Changed

- Native login-store access now requires `--sandbox-login-store` or user/global `sandboxLoginStore: true`; project config cannot enable it. Both default off. `--sandbox-no-login-store` and `sandboxNoLoginStore: true` always win. Every harness accepts both options on run, session, tui, and check; harnesses without native login grants receive no grant changes. Untrusted trust, provider overrides, and Z.AI never receive the grant.
- Scode 0.6.8+ receives `--login-store` when the grant is effective and `--no-login-store` otherwise; older scode receives neither flag. An opted-in macOS launch with an existing security preference file requires scode 0.6.7+ for read-only access; older versions refuse instead of granting writable preference access. Session records store `sandbox_login_store`. On resume the recorded grant applies: a configured `sandboxLoginStore: true` never refuses a resume and never widens a session recorded without the grant, `--sandbox-no-login-store` always tightens, and only a typed `--sandbox-login-store` on a Claude or agy session recorded without the grant is refused. For every other agent the option changes nothing and never refuses. Records written before 2.0.4 lack the field: those sessions had a Keychain-backed login, so the configured default or a typed flag applies when they resume.
- Session records now include `sandbox_login_store` and `sandbox_no_login_store`, and the first 2.0.4 write adds `sandbox_no_login_store` to every existing record. Older binaries reject the new record shape: a 2.0.3 or older codemux reading that registry treats it as corrupt, refuses every resume, and stops recording. Do not share a registry with an older codemux installation, and do not downgrade over one.
- Both login-store options apply to check canaries, including session and Agy isolation checks, with the same effective config and denial precedence. Other canary policy restrictions remain. Native-authentication live-gate probes opt in explicitly; provider-override probes do not.
- Upgrade from 2.0.3: codemux previously read the Keychain and copied a short-lived Claude access token on every launch. Version 2.0.4 never reads it. Sandboxed macOS Claude and agy need the explicit opt-in to use Keychain authentication. Without it, stderr reports an inaccessible login every launch, once per session, including when redirected; it does not claim logout. Native authentication advice repeats the denied-grant limitation. Grant notices remain TTY-only. A launch also never inspects, scrubs, or refuses over a login file on macOS (doctor and health reports still read `.credentials.json` to report a login state): a file-only or leftover `~/.claude/.credentials.json`, including one still holding a refresh token, is the harness's own file and the user's to remove (see the owner decisions in docs/isolation.md).

### Fixed

- The login-store decision follows the environment the child actually receives. A `GOOGLE_API_KEY` counts as agy authentication like `GEMINI_API_KEY` in the login-store policy, session login arms, and caller-owned homes, and a whitespace-only key counts nowhere. Under `--sandbox-scrub-env`, an ambient key the scrub removes is not authentication: the run keeps the operator-login route, the inaccessible-login notice explains the sandbox, and an explicit opt-in grants the store. Keys codemux injected ride the keep-env exemption and still count.
- Hermetic agy sessions created by 2.0.1 through 2.0.3 resume after upgrade. Those homes held a private login copy (a copied token file under marker `token`, a private `Library/Keychains` mirror under marker `keychain`). On resume codemux removes its own copies inside the private home, links the native login in their place, and rewrites the marker to `native`; a private Keychains directory holding anything but the mirror files refuses and removes nothing. Idle 2.0.x session homes the registry reports as free are migrated when a hermetic agy session opens, so a copied login does not stay on disk. Resume also links a login path the operator gained since the last turn.
- Sandboxed agy keeps its file-token login without `--sandbox-login-store`. The token `~/.gemini/antigravity-cli/antigravity-oauth-token` is agy's own state file, not the Keychain login store: every agy sandbox on the operator login is granted that one existing file by exact path, on every platform, including hermetic and `--tools none` runs and sessions whose private home links to it inside the blocked `~/.gemini`. `--sandbox-trust untrusted` and `--sandbox-no-login-store` withhold it, as does an API key that replaces the login; a withheld token that no other block covers is blocked by exact path, so a plain run cannot read it through the rest of `~/.gemini`. Without the login-store opt-in, a caller's `--sandbox-block` over it wins and the token is not granted; with `--sandbox-login-store`, a caller block over the token conflicts with the requested grant and the launch is refused. The inaccessible-login notice stays macOS-only and Keychain-only.
- Session records and resume probes carry the effective login-store grant, so a request under `--sandbox-no-login-store` or untrusted trust records no grant and the same flags compare equal on resume. The refusal for a typed `--sandbox-login-store` on a session created without the grant says to omit the flag.
- A `sandboxLoginStore` or `sandboxNoLoginStore` value from the user config no longer prints "sandbox policy flags require --sandbox" on every unsandboxed launch; a typed flag still does.
- A failed write-back of Kimi's native state after a run no longer turns a successful run or session into an error: it prints one warning line.
- An empty `CLAUDE_CONFIG_DIR` selects the default Claude directory for the login-store grants; it no longer resolves the lock and credential grants to the working directory.
- Cursor's sandboxed authentication remedy names the file-store login again (`AGENT_CLI_CREDENTIAL_STORE=file cursor-agent login`); the bare `cursor-agent login` stores the login in the Keychain the sandbox cannot read. The advice still follows Cursor's own authentication error.
- Kimi 2.6 keeps its login in `credentials/kimi-code-env-<id>.json`. Health and doctor inspect `kimi-code*.json` files there and report `unknown`, never a missing or expired login, when no file confirms one.
- Agy launches remove the unused login copy left beside call logs by 2.0.1 through 2.0.3: `agy-mirror-template.keychain-db` and its password and lock files. Cleanup uses plain file removal without credential commands.
- Agy uses its own native login across plain, sandboxed, hermetic, and caller-owned homes. Private homes link the native Keychain paths and file token; codemux no longer reads or copies agy credentials, creates private Keychains, or queries or changes Keychain defaults and search lists. Sandboxed Keychain access requires opt-in. Hermetic configuration remains private while permitted token refresh reaches the shared login.
- Plain sandboxed agy sessions prepare and clean the same temporary home as runs and block the operator's real `.gemini`, then re-allow the private home and, by exact path, each shared entry the private home links to (the existing entries of `.gemini` and `.gemini/antigravity-cli`, and the `conversations` directory). The link targets sit inside the blocked tree, so each needs its own grant; the rest of the real tree, other launches' private homes included, stays blocked. Native conversations remain in the operator's state directory for resume, including the first session. Caller-owned `--harness-home` sessions no longer require an API key solely because the home is private.
- Agy health checks report an unknown macOS Keychain login when no file token or API key is present. Doctor no longer claims NO-LOGIN, and the live gate does not skip that account before probing. `usage` includes agy by default. Codemux-owned usage and quota checks do not read Keychain credentials.
- macOS Claude keeps its native login when configuration is private: `CLAUDE_SECURESTORAGE_CONFIG_DIR` is empty for the default login, preserves the operator config directory for a profile, and keeps an explicit secure-storage value unchanged. Launch preparation reads, copies, and writes no login token. Provider overrides and Z.AI receive no operator-login binding. Linux private homes retain access-token-only copies without refresh tokens.
- With opt-in under trusted and standard sandbox policies, eligible Claude and agy receive read/write native Keychain-directory access and read-only access to the existing optional preference file. Untrusted grants neither. Claude's existing plaintext login file and fixed refresh-lock paths are granted individually while operator configuration stays blocked.
- Claude health remains unknown on macOS without positive evidence. Doctor and the live gate neither infer logout from an absent plaintext file nor recommend login without a native authentication error. Codemux does not snapshot Keychain defaults or search lists.
- A Kimi login is no longer revoked by concurrent token refreshes from private homes. Kimi serializes refresh across processes with its own lock under `KIMI_CODE_HOME/oauth`. Hermetic runs, sessions, and caller-owned homes run Kimi with a private `KIMI_CODE_HOME` that linked only `credentials` to the real brand home, so they shared the token file and not that lock: a private-home Kimi and any other Kimi could rotate the same refresh token at once, and the provider revoked the login. Every private Kimi home now links `oauth` to the real brand home's `oauth` directory as well (created with mode 0700 when absent): hermetic and `--tools none` runs, policy and project-settings homes, hermetic sessions, caller-owned `--harness-home` directories, and check canaries. A session home created by 2.0.3 or earlier gains the link on resume, and a caller-owned home's sandbox grants the directory beside the credential store. Kimi's own cross-process lock therefore covers every codemux launch and every native Kimi process. Codemux holds no lock of its own while a Kimi child runs: concurrent launches, a run beside an open Kimi TUI or session, and a Kimi agent that delegates to `codemux run -a kimi` start without waiting. Codemux never sets `KIMI_DISABLE_OAUTH_LOCK`. Private homes retain shared credentials, device identity, and region; the device-state copy holds a short lock for the copy only, reads the brand home as configured when `credentials` is itself a symlink, and never refuses a plain run. Health reports readable empty or expired token fields without inferring provider revocation or recommending login. Provider-side revocation remains outside codemux's control.
- Health and doctor no longer infer a missing login from a store that does not confirm one, for any harness. A missing or empty store now reports `unknown` (doctor `LOGIN-UNKNOWN`, a warning) where it reported `no-credential` (`NO-LOGIN`, broken): Codex's `auth.json`, the file stores of Cursor, OpenCode, and Pi, the environment-key harnesses, Gemini, Goose, and Copilot. The live gate therefore no longer skips those accounts before probing them. `NO-LOGIN` remains only for a missing or refused Z.AI key file. A readable Kimi store with empty token fields reports `LOGIN-UNKNOWN`: no Kimi credential file confirms a login, and only a Kimi run can. Doctor's `NO-LOGIN` and `LOGIN-EXPIRED` rows carry no sign-in remedy any more, except the Z.AI key-file command: codemux cannot tell which native login a harness would use, so it does not prescribe one.
- Scode older than 0.4.0 no longer receives `--no-credential-sync`. Scode added credential synchronization and that switch in 0.4.0; older versions refuse the unknown option, which failed every sandboxed launch on scode 0.2.0 through 0.3.4. Scode 0.4.0 and newer still receive it on every launch.
- The scode capability checks (`--allow-ro`, `--allow-staged`, `--login-store`) read the version string the same way; a build suffix such as `0.6.8+build.1` can no longer pass one check and fail another.
- Resuming a session no longer fails when `sandboxLoginStore: true` is set in the user config: the configured default no longer counts as a request to widen the session.
- A caller-owned agy `--harness-home` that holds its own file or directory where codemux links the native login no longer fails with a raw `EINVAL`. API-key sessions link no native login, in caller-owned and hermetic homes alike; a login session refuses with the path and leaves the caller's file in place.
- Kimi's native state is written back to the shared home when a session ends by abort, so the next resume of that private home is not refused as stale.
- A scrubbed macOS Claude launch (`--sandbox-scrub-env`, or `--sandbox-trust untrusted`) runs again on scode 0.2.0 through 0.5.x. `CLAUDE_SECURESTORAGE_CONFIG_DIR` selects a Keychain item and is not a credential: it no longer makes `--keep-env` required, so older scode omits the flag instead of refusing with a message about provider keys. Scode 0.6.0 and newer still receive it in `--keep-env`. Under untrusted trust, which never receives the login store, the selector is neither exempted nor passed to the child.
- A sandboxed agy run that authenticates with `GEMINI_API_KEY` or `GOOGLE_API_KEY` links no native login into its private home, the rule sessions already follow. The private home then holds no path to the operator's OAuth token or `Library/Keychains`, so the key alone selects authentication.
- The migration of a 2.0.x hermetic agy session home can no longer be steered by the session's own sandboxed child. The marker rewrite stages through a randomly named file created exclusively and never through a symbolic link; a marker that is a symbolic link is not read; and a legacy marker alone starts no migration, the home must also hold the copied token or the private Keychains directory. Linking the agy login into a home refuses when a directory on the way (`Library`, `.gemini/antigravity-cli`) is a symbolic link or a file, instead of creating the link outside the home.
- A session recorded with `--sandbox-no-login-store` refuses a resume without it only for Claude and agy. For every other agent the restriction changes no sandbox grant, and the resume is accepted.
- The live gate reports a quota SKIP only when the quota refusal is the final failure diagnostic of a run that exited nonzero: the last non-warning stderr line, optionally followed by codemux's own exact trailers about that refusal (the agy isolation check's summary and verdict when both probes failed, and agy's `--tools none` refusal listing only `error_message`). A refusal followed by any other line, a run that exited zero, and a run the gate stopped are failures.
- A resume of a 2.0.x hermetic agy session no longer fails when another codemux process migrates the same home at the same moment: one process migrates under a lock in the home, and the other waits for it.
- On macOS, a Claude launch that does not redirect configuration selects the login that matches the configuration the child reads. An exported `CLAUDE_CONFIG_DIR` that is not forwarded with `--pass-env` no longer selects that profile's Keychain item and login-store grants while the child reads `~/.claude`.
- Live-gate quota refusals survive trailing hermetic-check summaries and agy's tools-none diagnostic when every step it lists is `error_message`; a diagnostic listing any other step still fails. Probes D and E report SKIP with the provider's quota reason; unrelated errors still fail.
- The agy adapter and the live-gate runner build the tools-none refusal text from one helper, so a rewording cannot make probe E report FAIL instead of SKIP again.

### Verification

- Offline tests cover native-path preparation, zero codemux-owned security calls, zero macOS login writes, and unknown-login handling without unsupported login advice. External scode and native harness credential operations are outside that check. Tests do not certify the absence of OS prompts; that requires an owner-run live observation. On 2026-11-16, single-prompt live runs of Claude 2.1.325, agy 1.5.9, and Kimi 2.6.0 answered in plain, sandboxed, hermetic, and hermetic sandboxed modes (sandboxed Claude and agy with the opt-in). A process watcher saw no macOS dialog process during them; the watcher was never validated against a real dialog, and a token refresh inside a sandboxed run was not observed. The audited ceiling remains 1.5.3.
- Scode 0.6.8 is the minimum for zero scode-owned credential commands: it removed credential synchronization and added bounded `--allow-staged` grants. On macOS, codemux selects these grants for Claude's plaintext credential and refresh-lock owner files with scode 0.6.8 or newer; older versions retain exact `--allow` grants. Native refresh still requires an owner-observed check.
- CI builds scode v0.6.8 (commit `cc76ea3`) instead of v0.6.7.

## [2.0.3] - 2026-11-14

### Fixed

- Codex 0.167+ sessions detach an idle thread with `thread/unsubscribe` and wait for its reply before closing stdin. Live 0.167.1 probes exited 0 instead of reaching the silent 45-second exit-1 watchdog. Codex 0.166 and unknown versions keep EOF shutdown; nonzero child exits still fail. The app-server initialization notification now uses `initialized`. The audited ceiling remains 0.166.0 because experiment-MCP evidence is incomplete; see [the shutdown audit](https://github.com/bindsch/codemux/blob/main/docs/codex-shutdown.md).
- Codex sessions repair native rollout paths after moving a hermetic or provider-override home, including homes left by earlier versions. Resume preserves the selected history and excludes replayed historical usage from the new session's accounting.

## [2.0.2] - 2026-11-14

### Fixed

- Harness executable exceptions use exact-file `--allow-ro` grants with scode 0.6.7+, including executables in blocked stores or the account home under a synthetic `HOME`. Strict and untrusted executable checks accept these grants; strict and untrusted also permit resolved executables behind nested `env` wrappers outside system roots. Older scode keeps writable grants and strict refusals. Caller blocks and refusals for writable state covering code remain in force. The minimum scode version is unchanged.
- Sessions now end successfully when codemux must SIGTERM or SIGKILL a lingering child after caller-requested shutdown with no open turn. Exit 143 from a stopped wrapper follows the same rule. A warning names the kill; the raw child outcome and resume rules are preserved. Unrequested nonzero exits and deaths with an open turn still fail.
- Runs whose adapters need no stdin now spawn with closed stdin, so argv/file prompt carriers such as Kimi do not wait for EOF before contacting their provider. Prompt streams, protocol exchanges, and Aider's repeating declines retain their pipes.
- Live-gate provider quota refusals become SKIP with a reason even when earlier diagnostics fill the report's warning limit. This includes agy's `RESOURCE_EXHAUSTED (code 429)` response. Other failures remain FAIL.
- Gemini, Copilot, and Cline experiment recordings now emit `model_tool_result` and `result_comparison` once per verified call, after delivery and terminal checks pass. Probe G checks Gemini's opted-in untrusted-context wrapper; Copilot and Cline retain bare content. Goose remains unchanged because its stored ledger does not prove that a model request consumed the result.

### Changed

- CI builds scode v0.6.7 (commit `2e36094`) instead of v0.6.6.

## [2.0.1] - 2026-11-11

### Added

- `--sandbox-strict` on run, session, tui, and plain check passes scode's deny-default policy with explicit state grants. It refuses env-wrapped executables outside system read grants with exit 64 instead of granting writable access to code; nested wrappers follow the same rule. Runtime grants preserve launcher isolation blocks. Strict requires sandboxing, composes with trust presets, and is recorded for session resume. Resume refuses a strict-mode mismatch. Every harness has argv or refusal coverage, including Qwen's session preview. Live support is conditional; see the declared strict limitations before relying on a successful preview.

- Session records now include `sandbox_strict`. Older binaries reject the new record shape; do not share a registry with an older codemux installation.

- `--print-sandbox` preparation uses representative artifact paths without creating or sweeping harness state. This includes provider preflights, effort settings, private session homes, and TUI configuration. Strict runtime path canonicalization failures retain exit 64 in sessions.

- `codemux complete serve|once`: brokered raw chat completions for measurement harnesses that run their own agent loop. A loopback-only OpenAI chat-completions server with a per-run bearer token forwards to Anthropic (translated field for field, or refused), OpenAI, OpenRouter, or an OpenAI-compatible endpoint. The API key comes only from a named environment variable, and OAuth subscription tokens are refused; a `--base-url` off the provider's own host needs `--key-env`. Every `serve` request passes request and dollar caps priced from a dated table (`src/complete/prices.ts`, checked against the provider pages on 2026-11-10) and writes a ledger row of kind `complete`; an answer whose cost cannot be known stops the server. `once` sends one non-streaming request without a dollar cap. Ambient proxy variables are ignored; `--proxy` explicitly selects an HTTP(S) proxy for HTTPS upstreams. A stop signal exits 143, a cap 0 after accepted responses drain. See [complete](https://github.com/bindsch/codemux/blob/main/docs/complete.md).
- `codemux calls --kind <kind>` filters by record kind; `codemux calls --kind complete --sum` totals brokered completions, with the price-table estimate on its own line.

### Changed

- `codemux session --shutdown-grace` defaults to 30 s, up from 10 s. Claude Code 2.1.317 sometimes needs over 10 s to exit after a completed turn, and a SIGTERM in that window left it hung until SIGKILL, so the session ended as a harness failure.
- Version and capability probes preserve natural exit status until their configured deadline. Only a leader still running at that deadline can succeed from complete stdout, marked `stoppedAfterOutput: true`, before its whole process group is terminated. Cursor's version probe defaults to five seconds to bound its exit hang; other harnesses retain the 30-second default. Cursor model listings require their table footer. Incomplete output and capture errors remain failures. A leader's own signal or nonzero exit remains a failure when descendants retain its pipes.

- `codemux session --harness-home` refuses with exit 64 a `--pass-env` name the caller home sets or clears: `HOME`, `USERPROFILE`, the XDG roots, and the agent's own redirects and flags, such as `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and Goose's `GOOSE_DISABLE_KEYRING`. It used to replace the
  caller's value without notice. `codemux check --hermetic --session`
  refuses the same names before its first session.

### Fixed

- OpenCode experiment runs accept OpenCode's tool-free title request, which omits `tools`. Only a classified title turn may omit the array, and a failed title request no longer fails the run; main turns still require the exact tool inventory. A compaction or project-copy-name turn fails with a diagnostic that names the agent. OpenCode and Pi experiment recordings now include `model_tool_result` and `result_comparison`, which the live gate's experiment probe requires. OpenCode, Pi, and Qwen write both only once the run's checks pass, so a failed run never claims an unchanged result.
- `--harness-home` sessions can launch a harness whose executable sits inside its own blocked operator store, as OpenCode's `~/.opencode/bin/opencode` and Kimi's `~/.kimi-code/bin/kimi` do. The sandbox grants the executable file only, not its directory. The same grant covers an executable in the account home when the caller's `HOME` differs from it, because scode then blocks the account home.
- The live gate's session probe reports a failed session's own `error` and `session_ended` events instead of only quota warnings. Its OpenCode `--harness-home` arm seeds the caller home with the authenticated model preference, as a real caller home holds one; without it OpenCode chose a model the subscription did not include.
- Cursor provider overrides refuse before launch with exit 64 on run, check, session, and TUI. Cursor 2026.11.05 still sends its account credential to `DashboardService/GetMe` and has no carrier for a provider model request, so the override cannot isolate a run.
- Session IDs reject path separators and dot segments for every harness. Private-home creation, relocation, and cleanup enforce containment under the recorded parent.
- Stale-session cleanup preserves resumable homes when the freshness scan exceeds its entry limit or cannot read the whole tree.
- Droid, Qwen, Copilot, and Gemini session turns preserve structured error verdicts even when the harness exits zero or supplies no error text.
- Legacy `qwen-coder` refuses unsupported `--hermetic` and `--no-web` restrictions. Qwen's configured model is no longer reported as provider identity or used to verify provider overrides.
- Cline reports unknown input and total token counts when its cache counters exceed input. Budget help describes the enforced soft spend threshold.
- Goose sessions read the native startup banner and pretty JSON transcript, retaining the session identity and reported totals across turns.
- Adapter previews build argv and environment values without creating files, linking credentials, sweeping stale directories, or registering cleanup hooks. Pi budget and TUI previews follow the same rule. Copilot result previews show the RPC command used by execution.
- A staging-file permission failure closes the opened descriptor before returning the error.
- Result parsers clear earlier replies at new user turns. Pi and Cursor keep missing token measurements unknown, and Pi, Cursor, and Goose preserve unknown or overflowing usage sums.
- Session prompt delivery failures reach the fatal outcome even when a buffered write initially succeeds. Cursor sessions honor native result failures.
- Goose and OpenHands sessions drain accepted turns during spawn-time EOF or shutdown without writing prompts to stdin; their argv and task-file carriers already deliver the prompt.
- Captured runs terminate remaining process-group descendants after normal exit.
- Correct Qwen hermetic help, provider model restrictions, Antigravity effort handling, TUI Playwright isolation, and stale session cleanup references.
- Cline history reads reuse the session's pinned executable, environment, and sandbox. Executable trust checks follow nested `env` wrappers through to the harness.
- Cline, Gemini, and Copilot ignore asynchronous replies after their owning turn or session ends.
- Test preloads replace inherited ledger and state paths. Session registry defaults honor the current `HOME`.
- Monthly and other longer quota windows cannot trigger weekly warnings through a misleading label.
- Correct result-model attribution, Claude/Z.AI request-ID limits, Qwen override requirements, and shipped session capability evidence.
- Reject repository-local executables under names beginning with two dots, including symlink targets.
- OpenHands sessions clean up only their own turn's prompt file, including failed spawns. Conversation failures fail runs and turns; recovered tool errors no longer do.
- Pi and Cline MCP bridges accept tools without the optional description. Cline delivery evidence uses the same empty-string default.
- Gemini and Cline sessions preserve original ACP lines in `raw`. All session tool inputs remain objects; missing or non-object native inputs become `{}` with the native value retained in `raw`.
- Gemini and Copilot terminal errors fail even when their diagnostic message is missing.
- Copilot and Gemini sessions preserve accepted prompts and successful responses while caller EOF or `shutdown` drains the active turn.
- Gemini, Copilot, and Pi sessions reject prompts that exceed their serialized transport limits with `text_too_long`, leaving the session usable.
- Pi MCP cleanup waits for server termination after protocol or write errors and escalates to SIGKILL when needed.
- Pi MCP handles pipe errors, server notifications, and unsupported server requests without an unhandled stream error. Cleanup releases inherited pipes after the server exits.
- Codex termination during post-run cost collection stops the metadata child, records interruption, and exits 143 instead of reporting success.
- Plain Copilot experiments return answer text without JSON duplication; plain Qwen experiments discard partial answers after failure.
- Pi session model discovery advertises its provider-reported evidence. Correct capability, accounting, effort, provider, and persistence references.
- Agy stale-lock recovery observes its retry delay and deadline when a leftover reclaim file blocks recovery.
- Copilot RPC accepts valid consecutive frames and maximum-size headers regardless of transport chunk boundaries.
- Shared session drivers include served-model and alias fields on every session start and turn completion, including interruptions and synthesized failures.
- Codex native cost enrichment and Pi, Copilot, Gemini, and Qwen experiment metadata respect the final result-envelope size limit. Gemini and Qwen plain output preserve size-limit refusals.
- Pi delivers an accepted interrupt even when caller EOF arrives before the native prompt acknowledgment.
- `--sandbox-block` lists longer than 41 paths no longer fail with a false symlink-hop error.
- Correct prompt-transport, session lifecycle, preview, canary-count, and legacy cost-accounting references. Session capability and caller-home tests cover Cline and OpenHands.
- CI builds scode v0.6.6 (commit `9cbb7f8`) instead of v0.6.4.
- Strict runtime grants follow the adapter identity through executable resolution, including native Claude and Z.AI installs with version-named binaries. Codex provider resume previews reject untrusted parent directories without creating or sweeping state.

- `verify --show-scode` resolves executable paths before sandbox checks and reports unavailable commands per row. It also accepts `--sandbox-strict`. Resumed per-turn previews validate private homes without writing state.
- Session previews and credential preflights use separate sandbox policies, so representative directories cannot become grants on real turns. Resumed previews, including Aider, validate private homes and their parents without creating or sweeping state. Copilot project-settings previews apply policy to the session home after preparing per-turn artifacts.
- **Correction**: the 2.0.0 notes and the `check --session` reference called
  the refused `--pass-env` set "config-directory redirects". It also covers
  single-file and inline config variables such as `OPENCODE_CONFIG`,
  `OPENCODE_CONFIG_CONTENT`, and `CLINE_*_SETTINGS_PATH`.

## [2.0.0] - 2026-11-10

The curated list below names every user-visible change. The long
implementation narrative behind it is preserved in the
[2.0.0 detail notes](https://github.com/bindsch/codemux/blob/main/docs/archive/changelog-2.0.0-details.md).

### Breaking

- Every pre-launch refusal of a caller mistake exits 64 on every command
  (run, tui, check, session, calls, usage, verify); environment failures
  before a launch — the named agent not installed, a spawn path that
  cannot be resolved — still exit 1. It was 1 on run for the prompt
  refusals (no prompt, an unreadable or empty `-f` file, a malformed,
  empty, oversized, or terminal `-f -` read; tui and check take no caller
  prompt), and on run, tui, and check for the sandbox policy option
  rules (`--sandbox-block`, `--sandbox-account`, `--sandbox-account-id`),
  the capability and combination refusals (`--enable-playwright-mcp`,
  `--no-web`), `--print-sandbox` without `--sandbox` on `run`, and the
  `--timeout`/`--pass-env`/`--auto`/`--effort`/`--tools` value errors.
  Scripts that tested for 1 must test for 64.
- A pre-launch quota gate is on by default when usagemux is installed: run,
  tui, check, and session query usagemux about the client the agent spends
  from and refuse with exit 64 when the primary usage window — or a
  week-long tier window — is below the ceiling. Set `quota:
  false` or pass `--no-quota-gate` to disable it.
- `codemux usage` without `-a` now queries every default client except agy,
  and its exit contract changed: 0 for a parsed snapshot, 1 for a usagemux
  that exits nonzero (an unreadable query, whatever its stdout held), 69 for
  an absent or untrusted usagemux, 1 for parse failures (an
  untrusted binary used to surface as a generic 1).
- The redirect stubs `docs/HARNESS-COMPATIBILITY.md` and `docs/HERMETIC.md`
  are gone (refusals now name docs/harnesses.md and docs/isolation.md), and
  dated reports moved under `docs/archive/`; update any links to them.
- Source installs need Bun 1.4.4 or newer (was 1.3.14), the Bun CI now
  provisions and Homebrew installs. Bun 1.3 rejects TOML datetime values in
  Kimi configurations and answers the experiment MCP relay's chunked and
  reset connections differently.

### Added

- Parity (W1): Cline runs accept provider overrides, JSON results, stdin prompts, private hermetic settings, and selective web denial. Codex adds writable tool removal through its native model catalog. Zai accepts explicit provider overrides across run, TUI, and session paths. Synthetic tests cover the native settings and reporting contracts.

- Parity (XM): Qwen experiment MCP runs and paired checks use a private relay configuration, exact provider-log verification, and native call records. Agy and OpenHands now refuse with dated evidence of their native inventory and schema limitations. Qwen's tool exclusions cover its complete built-in registry.

- Sessions accept `--harness-home <dir>` for a persistent caller-owned home for all 16 session agents. Login hard links, resume checks, sandbox blocks, and synthetic canaries preserve caller settings and skills; `--final` keeps the directory. The registry pins caller-owned mode independently of its path. Older binaries that reject the new `caller_owned_home` field cannot resume these records.

- Parity (W2): Qwen runs deny every built-in tool through `--exclude-tools` and attach the Playwright server through inline `--mcp-config`; its sessions resume the minted `--session-id` ledger with a tested Playwright carrier. **Correction:** Qwen session tool selection remains refused by the CLI; the internal command builder's exclusion support is not a session CLI feature. OpenHands runs load a repository's own `.openhands` hooks under `--experiment-project-settings` and plant the Playwright server in a hermetic run's private `mcp.json`; its session driver, conversation identity, and resume carrier land in-tree pending registration. Agy prompts ride stream-json stdin and its sandboxed runs plant the Playwright server in the probe home's `mcp_config.json`. Every remaining Qwen, Agy, and OpenHands gap except experiment MCP is a recorded harness limitation with dated upstream evidence.
- Parity (W3): Copilot gains provider token caps, stdin prompts, and native token reporting; Gemini gains plain tool removal, web-tool denial, stdin prompts, output caps, and provider model evidence; Pi gains a verified soft USD cap and built-in web-tool denial. All three support TUI provider overrides and tested session lifecycles, experiment MCP on run and check, Playwright MCP on run and sessions, native session interrupt, session tools, and sandbox previews; Copilot and Gemini add experiment project settings, and Pi keeps plain provider-override sessions on its native session store.
- Parity (W4): Droid's TUI carries model, effort, and provider overrides through a private settings file, its runs deny the two web tools, and its session turns reapply the tools allowlist; Goose prompts ride stdin, its token caps ride environment aliases, and its session turns reapply `--no-profile` and can carry the Playwright server per turn; Cursor runs and sessions report usage from the stream-json per-call events, and its TUI carries provider overrides. Every remaining Droid, Goose, and Cursor gap is a recorded harness limitation with dated upstream evidence.
- Parity (W5): integrated Aider session interruption, tools, deny policy, and sandbox previews; OpenCode session homes, resume/final cleanup, tools, Playwright, TUI effort, and experiment MCP run/check. Ordinary OpenCode served-model reporting remains null because pure mode blocks response-observer plugins and native telemetry can report the requested model.
- Session drivers (cursor, droid, pi, qwen, gemini, copilot, goose) and hermetic aider
  sessions: the seven agents gain `codemux session` through one shared turn-per-process
  engine — one harness process per caller input, codemux-minted session ids where the
  harness has none of its own (cursor, pi, qwen, gemini, copilot, aider) and adopted
  native ids where it does (droid, goose), `--resume` under each agent's own id shape,
  and hermetic sessions on droid, pi, gemini, copilot, and goose through per-session
  private homes under each harness's state root (goose requires the provider override;
  qwen's safe mode is its whole hermetic claim, so it keeps no home; cursor runs plain
  sessions only), each home removed by `--final` or the stale sweep; aider sessions
  turn hermetic the same way, their chat history inside the private home. Aider, droid,
  pi, gemini, copilot, goose, and qwen accept provider overrides under each agent's own
  rules. Pi accepts the override's model in plain and hermetic sessions.
- Feature-parity gate: declare every adapter feature; check capability tables, refusals, docs,
  and probe applicability; fail release checks on undocumented limits and unresolved gaps.
- Uniform autonomy carriers and served model: `codemux autonomy` and `list --json`
  (`autonomyCarrier`) print what carries each level on a headless launch (native flag,
  harness default, fed stdin, env var, or scode alone); every `session_started` and
  `turn_completed` reports `model_served` and `model_served_source` — provider or harness
  on claude, zai, and codex, declared null on agy, kimi, opencode, and aider — and
  `model_alias`, the `-m` value as typed when it resolved through `config.models` (null
  otherwise), which also rides the run envelope, every call-ledger line (session turns
  gain the model that served them as `model_effective`), and the registry record;
  `list --json` gains `sessionServedModel` per agent; opencode sessions report the
  resolved model id on `session_started` while the per-turn argv keeps the
  provider-prefixed wire id; a provider quota refusal after the spawn closes its ledger
  line as `provider-quota-refused`.
- Run parity (gemini, copilot, cline, goose, openhands, aider): gemini, copilot, goose, and
  openhands gain `--result-json` over their json output wires (openhands and copilot report no
  token usage on the wire, so their envelopes carry null usage fields); gemini, copilot, goose,
  openhands, and aider gain `--hermetic` through private homes or XDG redirects, each with the
  clean-working-directory refusal for the instruction files its harness loads from the tree
  (goose and openhands require a provider override, since nothing rides into their private
  homes); gemini gains `--tools none` through a deny-all settings file in its private home and
  copilot through a sentinel `--available-tools` value (aider and cline keep their documented
  harness limitations); gemini and goose gain provider overrides (GOOGLE_GEMINI_BASE_URL with
  GEMINI_API_KEY, and goose's OPENAI_HOST/OPENAI_BASE_PATH pair); goose gains `--effort` over
  GOOSE_THINKING_EFFORT with none mapping to off (gemini and openhands have no effort carrier
  at their installed versions, so `--effort` stays refused there).
  **Correction:** Cline accepts provider overrides and maps `--effort` to `--thinking`.
- Run parity (cursor, droid, pi, qwen): cursor gains `--result-json` over its json result line,
  `--tools none` through the validated `--allowed-tools reflect_tool_call` allowlist, and a provider
  override over CURSOR_API_ENDPOINT/CURSOR_API_KEY (effort stays refused: bracket overrides are
  silently dropped server-side); droid gains `--hermetic` through a private HOME with a hard-linked
  login and `--result-json` over `exec --output-format json`; pi gains `--hermetic` through a private
  agent directory plus `--no-context-files` and `--result-json` over its `--mode json` event wire;
  qwen gains `--effort` over a per-run system settings file, a provider override over the
  OPENAI_API_KEY/OPENAI_BASE_URL/OPENAI_MODEL trio with an output-token cap, `--result-json` over
  `--output-format json`, and a `--hermetic` claim on its always-on safe mode.
- Approval channel: session capabilities report ask support and harness evidence; Codex asks above
  read-only with native file-request correlation. `--permission-policy deny` immediately denies
  Claude/ZAI/Codex requests and applies native rules to hermetic Kimi/OpenCode/agy sessions.
  `permission_response` aliases `permission_decision` with the same validation and autonomy ceiling.
- Hermetic sessions (core, claude, zai, opencode): `codemux session --hermetic` means the
  same thing on every agent whose hermetic run is verified — none of the operator's
  instructions, skills, hooks, MCP servers, or permission rules load, the harness's state
  lives in a per-session private home that persists across turns and `--resume`, and the
  home is reported as `session_started.private_home` and removed by `--final` (now the
  flag's own requirement, not the project-settings mode's) or the two-day sweep, widened to
  session keys that are not UUIDs; claude and zai run the hermetic argv inside a private
  `CLAUDE_CONFIG_DIR` keyed by the session id — the same directory both isolation modes
  share, carrying the credential copy, with the operator's real config root blocked for the
  session's children — and a resume whose home went missing is refused as policy (78),
  never silently remade; opencode rides the run path's hermetic environment prefix on every
  turn's argv, retains private data/state across resume with a linked login, and
  reports that directory as `private_home`. Under `--experiment-project-settings` it adds the
  repository's own config to that prefix and drops `--pure`; `--final` removes a codex,
  kimi, or agy home after the session's children settle, leaving the record to answer a
  later resume of a fresh session with the same 78 refusal.
- Hermetic sessions (agy): `codemux session -a agy --hermetic` uses a per-session
  private HOME under the probe root. The original credential mechanism was replaced
  in 2.0.4; see [authentication](https://github.com/bindsch/codemux/blob/main/docs/authentication.md#antigravity). The spawn carries
  the same `env HOME=… XDG_*=…` prefix a run carries,
  the home settles onto `session-<conversation id>` at a resumable end and is reported as
  `session_started.private_home`, and an abandoned fresh home is removed at a
  non-resumable end or swept once its owner process is gone.
- Hermetic sessions (codex, kimi): `codemux session --hermetic` runs codex and kimi
  sessions in a per-session private home that persists across turns and `--resume` —
  codex spawns its app-server with the home as HOME and CODEX_HOME, the private
  config.toml carrying the file login store (`codex app-server` 0.166.0 accepts `-c`
  overrides; the session passes none, the config file carries the setting), and kimi
  wraps every turn in the run path's env prefix over the private
  HOME and KIMI_CODE_HOME with an empty private `--skills-dir`, generating the private
  brand home's config.toml once at the first turn from the operator's allowlisted
  config, where a caller-placed config joins the merge with its `[[permission.rules]]`
  kept whole; the home settles onto `session-<id>` before the registry record is
  released, is reported as `session_started.private_home`, and is keyed in the
  registry's `harness_home` so a resume refuses a home that went missing.
- Hermetic session canary: `codemux check --hermetic --session -a <agent>` drives five
  sessions of the same build — a hermetic one-turn question over planted instruction
  files, a control without `--hermetic` that must leak the planted code word, the
  first session resumed with `--resume` and `--final`, whose end must remove the private
  home, and a caller-owned `--harness-home` session started and resumed, which must load
  a planted private skill — planting per harness the way the run canary does (kimi and agy through their
  redirected operator homes), and cleaning up every planted file and reported private
  home, failure included; the live gate runs it as probe K (label "hermetic session") on
  every harness with both a session driver and the hermetic capability, with a
  `5 × --timeout + 30` second outer deadline, and other harnesses keep an UNSUPPORTED
  cell naming the missing half.
- `codemux run --max-budget-usd <amount>` passes a spend threshold to a
  headless `claude` or `zai` run as Claude Code's own flag, and to a `pi` run
  through a private extension that caps pi's verified native USD estimates (a
  positive amount with at most ten integer digits and two fraction digits, so
  it reaches the harness as written; every other agent refuses the flag before
  launch, and so do tui and session, where upstream applies it to `--print`
  runs only). The
  threshold is soft: Claude Code stops the run once its client-side estimate
  of the spend, at Anthropic's prices, passes it, so the final cost can exceed
  the amount and a Z.AI run's estimate is not its provider's billing. `list
  --json` reports the new `budgetLimit` capability.
- Experiment MCP on Codex and Kimi through an authenticated loopback HTTP
  relay, with explicit result-header opt-ins (`codex-wall-time`,
  `kimi-wall-time`), a per-run model catalog override for Codex, and held
  tool calls served over SSE after two seconds. Codex needs CLI 0.165.0 or
  later; Kimi needs 2.3.2 or later.
- Hermetic Kimi runs: private homes, a filtered config keeping
  `default_provider`, shared credential refreshes, project-customization
  refusals, and a paired home-instruction canary; every hermetic Kimi child
  also turns off the startup update check and the repeat breaker.
- `run --experiment-project-settings` (claude, zai, opencode) applies a
  fixture repository's own rules inside a hermetic run while the operator's
  user memory, settings, skills, plugins, and hooks stay out;
  `session --hermetic --experiment-project-settings` (claude, zai) gives a
  resumable session the same isolation, keyed by the native session id, and
  `--final` removes the directory when that session ends.
- `session --permission-policy deny` answers every permission request with an
  immediate deny recorded as `permission_denied`, so a session with no human
  on the input never waits. Every deny a session sends carries Claude Code's
  own rejection text, and a caller decision may supply its own denial
  message.
- **Correction:** `run --print-sandbox` and `session --print-sandbox` run the version
  preflights, skip the quota gate, then print the scode argv the launch would
  exec, one argument per line with control characters escaped, and exit 0
  without starting the harness run or recording anything.
- `run --sandbox-block <path>` and `session --sandbox-block <path>`
  (repeatable, absolute) pass extra scode `--block` paths through to the
  sandbox, on top of the blocks codemux attaches itself.
- Plain Kimi runs record usage: every kimi headless run launches with
  `--output-format stream-json` and unwraps reply and usage, while stdout
  keeps the plain-reply contract.
- `--result-json` for OpenCode, built over the same `--format json` stream
  plain runs already fold: reply, summed usage, and costs, with a null total
  when any component is unknown.
- `list` and `doctor` print `result-json` and `sessions` capability labels,
  and doctor reports a version-contract verdict per installed harness from
  the local version probe.
- The live gate probes every verified capability of every installed harness
  (result JSON, hermetic checks, tools-none, one session turn, one
  experiment run, an opt-in provider override) plus a zero-quota
  version-contract column and a `codemux usage --json` check.
- `make installed-layout` (part of `make release-gate`) verifies the
  Homebrew-shaped symlink tree: `--version`, `list`, and `--help` through
  the prefix symlink, and every installed docs link resolving inside the
  keg.

### Changed

- The audited ceilings move to the versions the 2026-11-06 to 2026-11-08
  live gates passed on: agy 1.5.3, claude and zai 2.1.317, codex 0.166.0,
  kimi 2.5.2 (docs/harnesses.md records the evidence per harness). droid 0.221.0 stays at
  0.186.0 for lack of credentials on the release machine.
- The live-gate report has one row per harness and probe with
  PASS/FAIL/SKIP/UNSUPPORTED, keeps harness `Warning:` lines in the row
  note, stamps the binary's `--version`, and fails the release on a stale
  version contract unless `--allow-stale-contracts` is passed.
- CI installs scode on both runners, fails the macOS runner when the sandbox
  contract skips, echoes the `[contracts] exercised` summary, and pins bun to
  the `packageManager` version in `package.json`.
- `doctor` probes every installed harness's version in parallel with a
  ten-second bound per probe instead of serially.
- The coverage floor is per file (at least 80 percent line and function over
  `src/` and `scripts/`, with evidence-based waivers), and
  `tests/file-size.test.ts` fails on any `.ts` file over 500 lines.
- `codemux tui -a pi` passes `--no-approve` at every autonomy level, as
  the headless path does: the flag is pi's project-trust switch (it ignores
  project-local files such as `.pi/SYSTEM.md`), not an approval grant.
- Codex autonomy flags changed shape on `run`, `tui`, and `session`: the
  approval policy now rides the `-c approval_policy="never"|"untrusted"`
  config override instead of `-a never|untrusted`, because codex's root
  parser drops `-a` before `exec` and `untrusted` was never a valid `-a`
  value. The sandbox mode flags (`-s read-only` and friends) are unchanged.
- A run's answer is now every assistant message the agent wrote after the
  prompt, in order, with a blank line between messages, on every harness
  (parity feature `run.answer-complete`). It used to be the final message
  only on most harnesses, so findings written before a later tool call were
  lost: a zai run returned only the tail of its answer, and a cursor run
  that ended on a tool call printed an empty line. Plain runs print the
  complete answer; `--result-json` puts it in the answer field.
- New `--result-json` block fields: `codemux.final_message` (the last
  assistant message alone, or an empty string when the run ended on a tool
  call) and `codemux.truncated` (the harness reported a
  max-tokens or length stop on the last message; stderr then carries one
  line). Agy's stream-json carries no intermediate text, so its answer stays
  the result response (a declared limitation).
- Plain runs of Gemini, Qwen, Copilot, Droid, Goose, Pi, and OpenHands now
  launch on the harness's structured stream and print the assembled answer
  instead of the harness's text output (OpenHands: its terminal UI, tool
  output included). Plain runs still print once, when the run ends. Plain runs of
  Claude and Z.AI move from `--output-format json` to
  `--output-format stream-json --verbose`; they printed at the end before
  and still do.
- Session turns carry every message of the turn: the Cline and Gemini ACP
  drivers split text at tool calls, the Codex driver keeps commentary
  messages, the Aider driver keeps reflected replies, and Droid turns read
  `stream-json`.

### Fixed

- Empty or whitespace-only answers fail on every agent: zero-exit runs become exit 1, report `Error: <agent> exited 0 with an empty answer`, mark JSON envelopes with `codemux.empty_answer: true` and `codemux.finish: "empty-answer"`, and record `finish: "empty-answer"` in the call ledger. Successful session turns without assistant text complete as `failed` with reason `empty answer`. There is no opt-out.
- The launcher starts on Ubuntu 26.04, whose `/usr/bin/stat` is uutils coreutils: its `--version` names "uutils coreutils", which the dialect check read as BSD, so every `stat` candidate was refused with `no trusted stat found`.
- `codemux check --hermetic --session` on claude and zai: the code word now
  also sits in a scratch operator `CLAUDE_CONFIG_DIR` that the hermetic,
  control, and resumed sessions all pass through. Claude Code sessions load
  the user setting source only, so the planted cwd files never reached the
  control, which answered from the operator's own instructions and failed
  the check as proving nothing. The hermetic sessions must swap the passed
  directory for their private home and keep the code word out.
- `codemux check --hermetic --session` on every agent refuses with exit 64
  a `--pass-env` name the canary itself sets or clears in any of its
  sessions (`HOME`, every config redirect and inline config variable it
  clears, such as `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `OPENCODE_CONFIG`,
  `OPENCODE_CONFIG_CONTENT`, and `CLINE_*_SETTINGS_PATH`, and zai's
  `ZAI_API_KEY`). It used to replace the caller's value without notice.
- Test helpers read a fake harness's record file only once it is complete,
  fixing a Linux CI race that read it mid-write.
- Live gate probe B passes when the shell output is the answer's last line.
  Since runs print every assistant message, a model's sentence before the
  tool call failed the exact-output compare even though the shell ran.
- `codemux check --hermetic` scans every event of a structured stream for
  the planted marker, tool results and tool inputs included, on every
  harness whose plain run prints an answer assembled from that stream
  (Claude, Z.AI, Codex, Cursor, Gemini, Qwen, Copilot, OpenCode, Cline, and
  OpenHands, as Droid, Goose, Pi, and Kimi already did). A marker that
  reached the model only through a tool result used to vanish with the
  shed event, and the check could certify a leaking run clean.

Earlier 2.0.0 fixes are preserved in [part 1](https://github.com/bindsch/codemux/blob/main/docs/archive/changelog-2.0.0-fixes-1.md), [part 2](https://github.com/bindsch/codemux/blob/main/docs/archive/changelog-2.0.0-fixes-2.md), [part 3](https://github.com/bindsch/codemux/blob/main/docs/archive/changelog-2.0.0-fixes-3.md).

### Upgrade notes

- The session registry gains `sandbox_block`, `project_settings`, and `final` (all three
  new in 2.0.0). Version 2.0.0 reads older records; a
  pre-2.0.0 binary's stricter validator reads a whole 2.0.0-written registry
  as corrupt, backs it up beside the registry, and starts empty, so every
  recorded resume disappears from the active registry. Upgrade every
  co-installed binary before running a 2.0.0 session; the backup copy
  survives beside the registry.
- Scripts that branch on exit codes: pre-launch refusals are 64 everywhere,
  and `codemux usage` exits 69 only for an absent or untrusted usagemux.
- Wrappers around kimi plain runs see `--output-format stream-json` in the
  child argv; stdout is unchanged.
- Operators who do not want the quota gate: set `quota: false` in the config
  file or pass `--no-quota-gate`.
- Links to `docs/HARNESS-COMPATIBILITY.md`, `docs/HERMETIC.md`, or the dated reports must be retargeted to docs/harnesses.md, docs/isolation.md, and docs/archive/.

## Earlier releases

[Earlier release notes](https://github.com/bindsch/codemux/blob/main/docs/archive/changelog-pre-2.md).
