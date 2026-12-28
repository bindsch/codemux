---
read_when: Starting, controlling, or resuming a live agent session.
---

# Sessions

`codemux session` is the persistent, bidirectional interface.
Send JSONL on stdin and read JSONL events on stdout. Diagnostics use stderr.
Use [the protocol reference](session-protocol.md) when writing a client.
For one prompt and one captured result, use `codemux run` instead.

## Supported agents

These are session-specific minimum versions. A version floor admits a
binary; it does not promise every optional capability or a working login.

| Agent ID | Minimum version | Mid-turn user input | Steer | Interrupt / turn timeout | Permissions | Deltas | File changes | Usage stream |
|---|---|---|---|---|---|---|---|---|
| `claude` | 2.1.280 | queued | by interrupt | yes | yes | yes | derived | yes |
| `zai` | 2.1.280 | queued | by interrupt | yes | yes | yes | derived | yes |
| `codex` | 0.159.3 | queued | yes | yes | yes | yes | native | yes |
| `agy` | 1.2.14 | queued | by interrupt | yes | no | no | derived | no |
| `opencode` | 1.18.18 | queued | by interrupt | yes | yes | override | derived | yes |
| `aider` | 0.86.2 | queued | by interrupt | yes | yes | no | derived | override |
| `kimi` | 2.5.2 | queued | by interrupt | yes | yes | override | derived | override |
| `cursor` | 2026.11.05 | queued | by interrupt | yes | no | no | derived | no |
| `droid` | 0.221.0 | queued | by interrupt | yes | yes | override | derived | override |
| `pi` | 0.85.1 | queued | by interrupt | yes | yes | yes | derived | yes |
| `qwen` | 0.24.0 | queued | by interrupt | yes | yes | override | derived | override |
| `gemini` | 0.60.0 | queued | by interrupt | yes | yes | yes | derived | override |
| `copilot` | 1.0.85 | queued | by interrupt | yes | yes | yes | derived | yes |
| `goose` | 1.50.1 | queued | by interrupt | yes | yes | override | derived | override |
| `cline` | 3.0.74 | queued | by interrupt | yes | yes | yes | derived | override |
| `openhands` | 1.16.0 | queued | by interrupt | yes | yes | no | derived | override |

All sixteen report `live_input: true` and `resume: true`. All sixteen queue a `user` line sent while a turn runs: codemux acknowledges it, echoes it as `user_message` without a turn id, and runs it as the next turn when the current one completes, whatever that turn's `finish` is. Codex holds the line itself; for the other fifteen codemux holds it, up to 256 lines or 32 MiB, and answers `busy` past that. End of input waits for the held lines. A `shutdown`, or a session that ends first, drops them with a `warning` that names their `input_seq`. `derived` file changes come from the tool calls on Claude and ZAI and from the working directory on the other thirteen: see [file changes](#file-changes). Read the capabilities on `session_started`; unsupported operations receive `input_rejected`. A first interrupted Kimi turn can continue only after its id is known or recovered from its private session index. Qwen, Goose, and OpenHands are interrupted by stopping the turn's process: the turn completes as `interrupted`, work in flight is lost with the process, and the next turn resumes the native session. OpenHands names a session only when a turn ends, so interrupting the first turn of a new OpenHands session ends that session; Goose prints its session id in a startup banner, and a first turn interrupted after the banner keeps its session; Goose runs an interrupted tool call again when the session continues. Droid is interrupted the same way; its stream names the session in an init event before the model is called, so a first turn interrupted after that event keeps its session. Antigravity keeps one process for the whole session and its input accepts user messages only, so an interrupt stops that process and starts another on the same conversation (`--conversation=<id>`); the turn completes as `interrupted` and work in flight is lost. The conversation id comes from the first result or, on a first turn, from the init event `agy` prints at start: a first turn interrupted before that event (about 20 seconds after a cold start) ends the session.
ZAI uses the Claude binary. Cline opens one ACP connection (cli-v3.0.74 `cline --acp`) per caller input and reloads the native session with `session/load` between turns. Its per-turn usage is the change in the cumulative usage that `cline history --json` reports.

Cursor, Droid, Pi, Qwen, Gemini, Copilot, Goose, and OpenHands run one process per caller input, as Aider, OpenCode, and Kimi do. The harness's own store or a codemux-owned history file carries state between turns. OpenHands supports caller-owned homes and hermetic sessions.
All eight agents accept `--hermetic`. The [hermetic section](#hermetic-sessions) describes private-home behavior.

See [harness compatibility](harnesses.md) for harness-specific limits.

## Steer

A `steer` line changes the turn that is running. Codex takes the text into
the running turn. For the other fifteen agents the Steer column reads
`by interrupt` (`steer: "interrupt"` on `session_started`): codemux
acknowledges the line, echoes it as `user_message` without a turn id,
interrupts the running turn through the same path as an `interrupt` line,
and runs the text as the next turn of the same conversation, ahead of
every queued `user` line. The interrupted turn completes as
`interrupted`.

- What the interrupted turn had done, and how much of it the harness keeps
  in the conversation, follows the harness's interrupt rule described
  under the [agent matrix](#supported-agents): a harness whose turn is one process loses
  the work in flight with that process.
- Steer lines sent before the next turn starts join into one turn, in the
  order sent, separated by a blank line. That turn carries the author of
  the first one; each line keeps its own acknowledgement and echo.
- Without a running turn a steer is refused with `no_active_turn`.
- An `interrupt` that arrives after the turn's harness process has already
  exited with its answer stops nothing: the turn completes with that answer
  and its usage, not as `interrupted`.
- If the driver refuses the interrupt, a `warning` says so and the text
  runs when the running turn ends.
- In the first turn of a session, codemux interrupts for a steer on Aider,
  Claude, Goose, Pi and ZAI only. On the other agents an interrupted first
  turn ends the session or leaves no stored conversation to resume, so a
  steer sent in the first turn waits: its text runs as the next turn when
  the first one completes. From the second turn on every agent is
  interrupted.

No live Antigravity or Cursor session has shown this yet, so the
[harness table](harnesses.md) lists steer as a gap for both.

## Deltas and the usage stream

`assistant_delta` events carry the answer's text as it is generated on
Claude, ZAI, Codex, Gemini, Cline, Pi (each RPC `message_update` text
delta) and Copilot (each RPC `assistant.message_delta`). The other agents
print whole messages, and their sessions emit `assistant_message` only.

`override` in the table means: on a [provider override](provider-overrides.md)
only. There codemux's provider meter stands between the harness and the
override's endpoint for the whole session and reads each model response as
it arrives. It emits the streamed text of a response as `assistant_delta`
(Droid, Goose, Kimi, OpenCode, Qwen Code) and each response's token counts
as one `usage` event (Aider, Cline, Droid, Gemini, Goose, Kimi, OpenHands,
Qwen Code). Three limits apply:

- Deltas come only from model requests that offer tools. A harness also
  sends requests of its own (Goose and OpenCode ask for a session title),
  and their text is not part of the answer. A `--tools none` session
  therefore gets no deltas from the meter and reports `deltas: false`.
- The meter is a loopback proxy. With `--sandbox-no-net`,
  `--sandbox-provider-net` or `--sandbox-trust untrusted` it does not run,
  and `session_started` reports both capabilities as the driver's own.
- The deltas are the model's text as sent. `assistant_message` stays the
  harness's own statement of the answer.

The meter keeps no token cap and no spend limit in a session.

`usage` events report token counts while a turn runs on Codex (its usage
notifications), Claude and ZAI (one event per model request, from the
partial message stream), Pi (one per assistant message), Copilot (one per
`assistant.usage` event) and OpenCode (one per step). Each event is the
usage of that one request or notification. `turn_completed.usage` is the
turn's own figure: do not add the events to it.

## File changes

Every session reports the files a turn changed as `file_change` events.
Codex reports them itself (`native`). Claude and ZAI derive them from the
turn's own write and edit tool calls. For the other thirteen agents codemux
compares the working directory with its state when the turn started, after
a tool result (at most once a second) and before `turn_completed`, and
reports each changed path once per turn with `derived: true` and an
absolute path.

The comparison is a walk of the working directory that lists and stats
files and reads none: it skips `.git` and `node_modules`, does not follow a
link to a directory, compares each file's kind, size and modification time,
and stops at 20,000 files or 20,000 directories with a `warning`. A
repository is walked like any other directory. codemux does not run git
for it and honors no ignore file, because the scan runs outside the
sandbox on files the harness can write, and git runs the commands a
repository's configuration names (`core.fsmonitor`, filters). So a file
that `.gitignore` lists is reported when it changes, a file that was
already modified when the turn started is reported only when it changes
again, and a commit made in the turn is reported through the files it
changed.

The comparison sees the directory, not the harness: a file another process
changes there during the turn is reported too, and a change the harness
makes outside the working directory is not.

## Start, finish a turn, and shut down

Prerequisites: Bun, codemux, scode, and a logged-in supported harness on PATH.
Run from a project directory, not your home directory or `/`: the registry
must be outside both the working directory and the harness state directory.
The example below makes a real model request when you run it.

This shell function sends one prompt, keeps stdin open until the turn
finishes, then requests shutdown. It also denies any permission request.
Waiting for `turn_completed` avoids using the shutdown grace period as a
deadline for the model's answer.

```sh
session_once() {
  bun -e '
    import { createInterface } from "node:readline";
    const args = ["codemux", "session", "-a", "claude", "--auto", "read-only", "--timeout", "120"];
    if (process.env.SESSION_ID) args.push("--resume", process.env.SESSION_ID);
    const child = Bun.spawn(args, { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    const send = (message) => { child.stdin.write(JSON.stringify(message) + "\n"); child.stdin.flush(); };
    const { Readable } = await import("node:stream");
    const lines = createInterface({ input: Readable.fromWeb(child.stdout) });
    let ended = false;
    send({ type: "user", text: "Reply with one short greeting. Do not use tools.", author: "example" });
    for await (const line of lines) {
      console.log(line);
      const event = JSON.parse(line);
      if (event.type === "permission_request") send({ type: "permission_decision", request_id: event.request_id, decision: "deny" });
      if (event.type === "turn_completed") send({ type: "shutdown" });
      if (event.type === "session_ended") { ended = true; child.stdin.end(); }
    }
    const code = await child.exited;
    process.exit(code || (ended ? 0 : 1));
  '
}

unset SESSION_ID
set -o pipefail
session_once | tee session-events.jsonl
```

A clean end has `session_ended.exit_code: 0`. Its `harness_exit` preserves
the observed child exit. Keep reading through `session_ended`, then collect
the OS exit code; a failed final stdout flush can make the OS exit nonzero.
Do not treat `shutdown_requested: true` as evidence of success.

## Resume

`--sandbox-login-store` is accepted for every session agent and defaults off; user/global `sandboxLoginStore: true` opts in. `--sandbox-no-login-store` or `sandboxNoLoginStore: true` wins over any opt-in. Both change no sandbox grant for harnesses without native login grants (every agent except Claude and agy), but every session agent records them the same way. A session records `sandbox_login_store` and `sandbox_no_login_store`. The recorded grant is the effective one: a request under `--sandbox-no-login-store` or `--sandbox-trust untrusted` records no grant. On resume the recorded grant applies, whatever the user config says: resume cannot enable a grant absent from the original session, but can tighten access. A configured `sandboxLoginStore: true` never refuses a resume; a session recorded without the grant resumes without it, and one recorded with it keeps it. Only a typed `--sandbox-login-store` on a Claude or agy session recorded without the grant is refused (exit 78); for every other agent the flag changes nothing and never refuses. `--sandbox-no-login-store` always removes the grant. Records written before 2.0.4 lack the field: those sessions ran with a Keychain-backed login, so the configured default or a typed flag applies when they resume, and that resume records the result. Resume can add the restriction; a Claude or agy session recorded with `--sandbox-no-login-store` refuses a resume without it (exit 78). For every other agent the restriction changes no sandbox grant, so resuming without it is accepted. Older binaries reject the new record fields. Without the grant, the inaccessible-login notice appears once per session, including with redirected stderr; it does not claim logout. See [native login-store exposure](isolation.md#native-login-store-exposure).

Goose and Cline session IDs reported by Codemux have the form
`<agent>-<uuid>--<native-id>`. The UUID distinguishes separate homes even
when the harness assigns the same native ID. Pass the full reported ID to
`--resume`; Codemux sends only the native part to the harness. Existing
registry entries with native IDs remain resumable. The registry refuses
to replace a record belonging to another agent or home. A private-home
settlement failure fails the session. When settlement runs between turns,
it also fails the current turn; a persistent child's home settles at shutdown.

Extract a usable ID only after the first command has ended successfully:

```sh
export SESSION_ID="$(bun -e '
  const rows = (await Bun.file("session-events.jsonl").text()).trim().split("\n").map(JSON.parse);
  const end = rows.findLast((row) => row.type === "session_ended");
  if (!end || end.exit_code !== 0 || !end.resumable || !end.session_id) process.exit(1);
  console.log(end.session_id);
')"
test -n "$SESSION_ID" && session_once
```

The function passes `--resume "$SESSION_ID"` on the second invocation.
Keep the same agent, working directory, harness home, provider, and
containment flags. `resumable` is a hint: the trusted registry entry and
usable harness state must still exist. A copied ID alone is insufficient.

Registry locations:

- macOS: `~/Library/Application Support/codemux/live-sessions.json`.
- Other platforms: `~/.local/state/codemux/live-sessions.json`.

The registry is user-owned, mode 0600, outside the session's writable roots.
Its parent must be user-owned and not group- or other-writable. Neither leaf
may be a symlink. System symlink ancestors are resolved. It contains at most
1000 entries and 4 MiB. Resume claims ownership before spawning; an entry
with a live owner cannot be resumed concurrently.

Codemux versions can share one registry. A release reads a record with a
key it does not know as a corrupt registry, and its next new session backs
the file up as `live-sessions.json.corrupt-<time>` and starts an empty one.
Since 2.2.0 the record keys are therefore fixed, and state a later release
adds for a session goes in a separate file in the same directory
(`session-native-ids.json`). Releases before 2.2.0 do not know
`sandbox_provider_net`, which 2.2.0 writes for a session created with
`--sandbox-provider-net`: do not share a registry that holds such a
session with a release older than 2.2.0.

A session created with `--sandbox-provider-net` (see [provider-only
network](autonomy-and-sandboxing.md#provider-only-network)) resumes with it
or with `--sandbox-no-net`; a session created with `--sandbox-no-net` cannot
resume with `--sandbox-provider-net`.

Resume checks the agent, canonical working directory, resolved harness home,
provider identity, hermetic provenance, project-settings mode, autonomy,
sandbox trust, network and environment containment, blocked paths, passed
environment names, and Playwright access. It cannot add a passed name, enable
Playwright, remove existing containment, drop a recorded `--sandbox-block`
path, or increase reach. Provider
identity excludes URL query and fragment. Changing the model is not itself
a resume refusal.

The harness home of a plain session is the directory the harness process
keeps its sessions in, as that process resolves it from the environment it
receives: the XDG roots always, and a redirect such as
`FACTORY_HOME_OVERRIDE`, `GOOSE_PATH_ROOT`, `OPENHANDS_PERSISTENCE_DIR`,
`OPENHANDS_CONVERSATIONS_DIR`, `CLINE_DIR`, `CURSOR_CONFIG_DIR`,
`GEMINI_CLI_HOME`, `QWEN_HOME`, `QWEN_RUNTIME_DIR`, or `PI_CODING_AGENT_DIR`
only when `--pass-env` names it. For Goose this is its data directory
(`$XDG_DATA_HOME/goose`, or `data` under `GOOSE_PATH_ROOT`), and for OpenHands
its conversations directory. A resume whose redirect differs from the one the
session was created with is refused, because the session id would be read
from another store. A session refuses `--pass-env` for a variable that moves
only a part of the store (`CLINE_DATA_DIR`, `CLINE_SANDBOX_DATA_DIR`,
`CLINE_SESSION_DATA_DIR`, `CLINE_DB_DATA_DIR`, `CLINE_TASKS_DB_PATH`,
`GOOSE_DATA_DIR`, `GOOSE_STATE_DIR`), and for a relative redirect other than
Qwen's, which Qwen resolves against the working directory.

For Claude, ZAI, and Codex, the reach order is
`read-only < medium < high < low`: a low session's caller can approve more
than a high session's fixed grants. Other agents use
`read-only < low < medium < high`. Thus a Claude session created at high
cannot resume at low. Trust can tighten from trusted to standard, but cannot
loosen from standard to trusted.

### Droid without a Factory login

`droid exec -s <id>` fetches the session from Factory's service before the
turn and accepts only a 404 answer (Droid 0.221.0). Without a Factory
login that request fails, so no second turn could run. When the session's
`.factory` directory has no `auth.json` and `FACTORY_API_KEY` is unset,
which is the case for a provider override used without a Factory account,
every resumed turn runs as `droid exec --fork <id>` instead. Droid copies
the transcript on disk under a new id and runs the turn in the copy.

The codemux session id does not change. Codemux records the newest copy's
id in `session-native-ids.json` beside the registry, and the next turn or
resume forks that copy. Each such turn leaves one more session file in
Droid's store; codemux does not remove them. With a login every resumed
turn is `exec -s`, as before. An older codemux resumes such a session from
its first Droid id, without the turns made since.

### Gemini CLI 0.60.0 and resumed sessions

Gemini CLI 0.60.0 has two defects on `session/load`, the call every turn
after the first and every resume makes. Both are Gemini's, and codemux
works around them:

- Before it loads the session, Gemini starts a new recording in the file
  `session-<UTC minute>-<first 8 characters of the id>.jsonl`. In the clock
  minute the session was created in, that file is the session's
  transcript, so the load overwrites the history and then fails with
  `No previous sessions found for this project.` Codemux waits until that
  minute has passed before a load, up to 60 seconds, and says so in a
  non-fatal `error` event. An interrupt sent during the wait takes effect
  after it.
- In a later minute the load leaves a file with no messages. At its next
  start, Gemini's session cleanup deletes every file that shares those 8
  characters with a file it cannot resume, which includes the transcript.
  The second resume then finds no session. Codemux turns that cleanup off
  (`general.sessionRetention.enabled: false`) in the settings it writes
  for a session: hermetic sessions, strict sessions, and provider-override
  sessions.

A session that runs on the operator's own Gemini settings is not changed
by codemux. There, a resume whose store holds such an empty file while the
cleanup is on is refused before Gemini starts, with a message that names
the setting to change; a session whose transcript is already gone is
refused with a message that says so. The cleanup matches the 8 characters,
not the session id, so a resume is refused the same way while any other
file in the project ends in the session's 8 characters, `.json` or
`.jsonl`: a file of another session whose id starts the same way, or one
that names no session. Gemini would delete the transcript with that file
once the file is broken or expired, and codemux does not predict when.
A store that exists and that codemux
cannot scan is refused the same way while the cleanup is on: an unreadable
project list, chats directory, or session file, or more than 10,000 files
with the session's 8 characters. Starting Gemini CLI yourself in the
same project between two resumes still runs that cleanup.

A failed `session/load` now reports Gemini's detail text, not only
`Internal error`. After a load, Gemini replays the stored history as
updates; codemux sends the prompt after the replay, so the replay is not
part of the turn's answer.

### Moving a session to another directory

A resume in a directory other than the recorded one is refused with exit 78
and the token `session_cwd_mismatch`: a resumed transcript can carry
injected content, so it gets no tree the caller did not name. When the
workspace itself moved (a restore at another path, another machine), pass
`--rebind-cwd` with `--resume` and the new `--cwd`:

```sh
codemux session -a codex --resume "$SESSION_ID" --cwd /new/workspace --rebind-cwd
```

- The flag is typed on the command; no configuration turns it on.
- It lifts the directory rule only. Every other resume rule above still
  applies, and the sandbox root is the new directory.
- Every recorded `--sandbox-block` path is still required. For a recorded
  path at or inside the recorded directory the resume must also name the
  same path under the new directory (`/old/.env` and `/new/.env`), since
  the file may have moved with the workspace and the old tree may still
  exist. The refusal names the missing path.
- It cannot be combined with `--experiment-project-settings` (exit 64): a
  project-settings session's private config trusts the creation directory
  only.
- The recorded directory need not exist.
- `session_started` reports the new directory as `cwd` and the recorded one
  as `cwd_rebound_from` (null on every session that was not moved).
- The move is recorded when the resume claims the session, before the
  harness starts. Later resumes in the new directory need no flag; going
  back needs the flag again. A rebound resume that fails at startup has
  therefore already moved the record: the retry needs no flag and reports
  `cwd_rebound_from: null`.
- The transcript is not rewritten: earlier tool calls and results still
  name the old paths.
- Without `--resume` the flag is a usage error (exit 64). When the two
  directories are equal it does nothing.

Codemux never changes the content of an existing file of a harness's own
session store to make a move work. The one file it renames is an older
copy of the same session, in a directory the session moves back to (Pi
and Qwen Code, below). Claude, Z.AI, Codex, Copilot, Aider, OpenHands, OpenCode, Antigravity,
Droid, and Cline find a session by its id from any directory, so their
sessions can move. Every resumed Droid turn names the session directory
with `--cwd`, because Droid otherwise restores the directory its session
file recorded. Pi finds a session among the current directory's sessions
only, so the first turn after a move passes `--fork <old session file>`
with the same `--session-id`: Pi copies the history into the new
directory under that id and leaves the old file as it was. Until a turn
has made that copy, codemux keeps the old directory in
`session-native-ids.json` beside the registry: if the first turn fails
before Pi forks, or the session ends before a turn runs, the next turn or
resume in the new directory forks from the old directory again. A turn is
refused when neither directory holds the session's file, because Pi would
start an empty session under the same id.

A file of the session in the new directory does not by itself count as
the moved session. After a move from A to B and a move back to A, A still
holds the file the session left there, without the turns made in B. The
recorded directory decides which file is the session. A file in the new
directory is resumed as it is only when it holds every entry of the
recorded directory's file. Any other is an older copy: codemux renames it
beside itself to `<name>.jsonl.codemux-stale-<milliseconds>`, which Pi
does not list, and Pi forks the recorded directory's file. The renamed
file is not changed; renaming it back restores it.

Goose and Gemini CLI keep a session in the directory it was created in,
and each can copy one. On the first turn after a move codemux has the
harness make that copy in the new directory, and the copy has a new id of
the harness's own:

- Goose: `goose session export`, then `goose session import` of that
  document with the new directory as its working directory. The document
  is written to a file (mode 0600) in a directory codemux creates (mode
  0700) for the length of the import and removes afterward. That directory
  is inside the session's private or caller-supplied home, or else inside
  Goose's own data directory (`$XDG_DATA_HOME/goose`, by default
  `~/.local/share/goose`), where Goose already stores the conversation. It
  is never in the working directory.
- Gemini CLI: `gemini --session-file <old session file> --list-sessions`,
  run in the new directory. Gemini copies the user and model messages
  into the new directory's project; info and error records are not
  carried. With a signed-in account, listing may make one small model
  request to summarize the previous session. The old session file is the
  one file with the session's id that holds a message Gemini would
  resume. The files a `session/load` left beside it, which hold only
  metadata and the setup message, are not copied, as Gemini itself skips
  them. The move is refused when two files with the id hold such
  messages, or when one of several cannot be read.

Qwen Code reads a session only from the current directory's project and
has no export, no import, and no fork that crosses projects. On the first
turn after a move codemux writes the copy itself: a new file
`projects/<new directory name>/chats/<id>.jsonl` under the same session
id, in the Qwen runtime directory the session already uses (the
operator's, a strict session's own, or a `--harness-home` one).

- The copy is the old file with one change: the top-level `cwd` of every
  record that named the old directory is the new directory. Qwen checks
  that field against the current directory; the records carry no hash.
- The old file is read and never written. The side files
  `<id>.runtime.json`, `<id>.worktree.json`, and `<id>.pr.json` are not
  copied.
- A different file already under that id in the new directory's project is
  an older copy. This happens after a move back to a directory the
  session was in before. Codemux renames that file beside itself to
  `<id>.jsonl.codemux-stale-<milliseconds>`, which Qwen does not list, and
  writes the new copy from the directory the session is in. The renamed
  file is not changed; renaming it back restores it.

The codemux session id does not change. Codemux keeps the harness's id of
the copy, and the directory the harness has the session in, in
`session-native-ids.json` beside the registry, and every later turn and
resume addresses the harness by that id. The old native session is left as
it was. If the copy fails, the session ends with an error that names the
step, and the next resume in the new directory tries the copy again.

The registry file itself is unchanged by a move: its records keep the shape
the 2.2.0 release wrote, so an older codemux installed beside this one, or a
downgrade, keeps reading the registry. An older codemux does not read
`session-native-ids.json`. It resumes a moved Goose or Gemini session
under the session's first native id, which is the copy the harness left in
the old directory, so resume a moved session with this release or a later
one. A moved Qwen session keeps its id, and the file records only its
directory. A `session-native-ids.json` that cannot be read refuses the resume of
a Goose, Gemini, Pi, Qwen, Kimi, or Droid session (exit 78) and affects no other harness.
An invalid entry refuses only the resume of the session it belongs to; the
entries of other sessions are read past it and kept as written.
A file that cannot be read as a whole is covered [below](#a-native-session-file-that-cannot-be-read).

Kimi Code resumes a session only in the workspace of the directory it was
created in. On the first turn after a move codemux writes a copy modeled
on `kimi fork`: a new session directory under a new Kimi id in the new
directory's workspace, with `state.json` naming the new id and directory.
The old session, `session_index.jsonl`, and `projects.json` are never
written; the native-session file maps the codemux id to the new Kimi id.
Earlier tool results in the copy still name old paths.

Cursor opens a resumed chat only from `chats/<md5 of the current
directory>/<id>` and has no export or import. On the first turn after the
move codemux copies the chat directory into the new directory's hash under
the same id: the store files as they are, and a `meta.json` that names the
new directory. The old chat directory is not written. An older copy in a
directory the session was in before is renamed beside itself
(`<id>.codemux-stale-<milliseconds>`), so a move back never resumes it.
A harness with no way to move a session would refuse `--rebind-cwd`
before anything starts, with exit 64, the token
`session_path_bound`, and the reason; no harness does today. [Harness
limitations](harnesses.md#harness-limitations) quotes the code that shows the binding.

A moved Cline session keeps its creation directory in Cline's history
row. The resume that moves it reads usage from that row; later resumes
report unknown usage, because a Cline id is not unique across directories
and a row from another directory may be another session.

Checked with live sessions on this release (2026-12-03): on Claude
2.1.325 and on Z.AI, a session moved to a new directory ran its tools
there and kept its conversation. On Codex 0.172.0 the thread resumed from
the new directory under the same id; a model turn after the move was not
run. The other seven are supported from a reading of the harness's own
code and have not been run after a move.

The registry prevents accidental replay under different settings. It is not
an authorization boundary against other processes running as the same user.
Launch flags always come from the current command, never from registry data.

#### A native-session file that cannot be read

A new session never fails on the file's content. When the file is not JSON,
has another shape, or is too large, the next new session of one of these
harnesses keeps it as `session-native-ids.json.corrupt-<milliseconds>` beside
the registry and writes a new file. The entries of the old file are not lost
silently: the new file's `unrecovered` key names the kept file and lists the id
of every session the registry held at that moment, because any of them may
have had an entry in it.

```json
{ "version": 1,
  "unrecovered": { "files": ["session-native-ids.json.corrupt-1797077413119"], "sessions": ["<session id>", "..."] },
  "sessions": {} }
```

A resume of a listed Goose, Gemini, Pi, Qwen, Kimi, or Droid session keeps
failing (exit 78) with an error that names the kept file, until one of these
happens:

- You restore the session's entry. Copy it from the kept file into `sessions`
  of `session-native-ids.json` under the session's id (`cwd`, and `native_id`
  when the session had one). A session with an entry resumes, listed or not.
- You remove the session's id from `unrecovered.sessions`. Do this for a
  session that never moved: it had no entry, and it resumes under its first
  id in its recorded directory. For a session that did move, this resumes the
  copy the harness left in the old directory.
- A new session starts under the same id, or the session leaves the registry.

Codemux drops the `unrecovered` key when its list is empty. Other harnesses'
sessions never read the file and are not affected. The session a write was
made for is not listed: that write is its own entry, or its start as a new
session.

## Options

Common selection flags are `-a/--agent`, `-m/--model`, `--effort`, `--auto`,
`--cwd`, `--pass-env`, and the sandbox options. Autonomy defaults to
`read-only`; sandboxing defaults on and requires scode. Disabling it with
`--no-sandbox` requires `--auto high`. Sandboxed sessions accept
`--sandbox-trust trusted` or `standard`; `untrusted` is refused because it
denies persistent harness state. Sandbox policy flags without sandboxing
are warned about and ignored.

| Flag | Default | Behavior |
|---|---|---|
| `--resume <id>` | fresh session | Resume a registry-backed harness session |
| `--rebind-cwd` | Off | With `--resume`: move the session to this command's `--cwd` when it differs from the recorded directory. See [Moving a session to another directory](#moving-a-session-to-another-directory) |
| `--harness-home <dir>` | Off | Persistent caller-owned config and runtime home; every session agent (Cline, Copilot, Goose, and OpenHands require a provider override); absolute canonical path, no symlinks, incompatible with `--hermetic` |
| `--timeout <seconds>` | none | Whole-session deadline; expiry ends with a nonzero exit |
| `--turn-timeout <seconds>` | none | Claude/ZAI/Codex/Aider/OpenCode/Copilot/Gemini/Pi/Cline; first expiry interrupts, second expiry on that same turn ends the session. Kimi stops its turn child through the shutdown grace. Qwen, Goose, OpenHands, Droid, and Cursor stop the turn's process. Antigravity restarts its process on the same conversation |
| `--permission-timeout <seconds>` | 300 | Deny an unanswered permission request |
| `--shutdown-grace <seconds>` | 30 (scaled on [throttled hosts](harnesses.md#throttled-hosts)) | Grace before SIGTERM, then another grace before SIGKILL. Claude Code can take over 10 s to exit after a completed turn |
| `--no-author-prefix` | prefix enabled | Preserve attribution events without prepending `[author] ` to harness text |
| `--permission-policy <policy>` | `default` | `deny` immediately denies Claude/ZAI/Codex requests, and Gemini, Cline and Copilot requests beside their native rules (Gemini's need `--hermetic`); Kimi/OpenCode/agy use native rules with `--hermetic`; OpenHands plants a PreToolUse hook that blocks every tool but `finish` and `think` in its hermetic home (refused with `--experiment-project-settings`). Aider sends negative stdin confirmations and suppresses yes-always grants. Pi loads a codemux extension that blocks every tool call, Goose runs every turn in chat mode, and Qwen and Droid remove their tools on every turn (Qwen with `--exclude-tools`, no `--mcp-config`, and an `--allowed-mcp-server-names` filter that no MCP server passes, so a deny session has no Playwright browser and no server from a caller-owned home; Droid with `--only-tools ToolSearch`), in plain and hermetic sessions. Cursor removes its tools the same way (`--allowed-tools reflect_tool_call`, the `--tools none` carrier, and no `--approve-mcps`). See [permissions](#permissions-and-attribution). Pass the flag again on resume; the registry does not store it |
| `--hermetic` | Off | Accepted by Claude, ZAI, Codex, Agy, OpenCode, Aider, Kimi, Droid, Pi, Qwen, Gemini, Copilot, Goose, Cline, OpenHands, and Cursor. Cline requires a provider override; Goose and OpenHands require one or stored settings of their own, whose provider every turn carries into the private home as a hermetic run does. Private-home behavior and isolation conditions are described [below](#hermetic-sessions) |
| `--experiment-project-settings` | Off; requires `--hermetic` | Hermetic plus the repository's own settings in place of the operator's (claude/zai; opencode keeps the project's config; openhands loads the working directory's `.openhands`; droid, goose, agy, pi, and qwen load the working directory's own project files); see [below](#hermetic-project-settings-sessions) |
| `--final` | Off; requires an isolation mode | Remove a hermetic session's private home and transcript. A caller-owned `--harness-home` is always preserved |
| `--sandbox-block <path>` | none | Repeatable; pass an extra scode `--block` for this session's children (absolute paths only), an operator-side extra on top of the project-settings blocks. Canonicalized once at flag parse (symlinks dereferenced, then deduplicated and sorted), and that same spelling is recorded and enforced by every child; a resume must carry every recorded block path and may add more |
| `--print-sandbox` | Off; requires `--sandbox` | Available for Agy, Aider, Claude, Cline, Codex, Copilot, Cursor, Droid, Goose, Gemini, Kimi, OpenCode, OpenHands, Pi, Qwen, and ZAI. Print scode argv, one argument per line with control characters escaped (a newline prints as `\n`), and exit 0 without starting a session. Aider, Kimi, and OpenCode show a representative per-turn command with a prompt placeholder; Cline, Copilot, Cursor, Droid, Gemini, Goose, OpenHands, Pi, and Qwen print the representative first turn's command, since their session children spawn per turn. Fresh private homes and generated files use representative paths that need not exist. Previews create no directories or files, copy no credentials, modify no existing state, and run no stale-directory sweep; their finalizers are no-ops. The one exception is the macOS keychain link into a HOME that is not the account home, made before the harness `--version` probe ([isolation](isolation.md#private-homes-and-the-macos-default-keychain)). Resumed previews validate existing private homes and their parents without modifying them. Preview and credential-preflight grants never enter the policy used by real turns |
| `--quota-ceiling <percent>` | config `quota.minRemainingPercent`, initially 10 | Refuse the session when a bounding usage window is below this percent remaining; overrides the config ceiling for this one session |
| `--no-quota-gate` | gate on | Skip the pre-launch usagemux quota check for this session |

Every timeout accepts finite positive seconds up to **86400**, including
fractions, and rounds upward to whole milliseconds. Zero disables nothing:
omit an optional timeout to have no cap. A turn timeout that successfully
interrupts leaves the session available for another turn.

The first command of a session and every resume pass the
[quota gate](quota.md#quota-gate) — after every request check and
resume guard, before anything spawns, records a fresh session, or creates a
home — so a refused session (exit 64) spends nothing. A refused fresh session
records nothing; a refused resume has already written its ownership claim to
the registry (the claim precedes the gate), and the refusal releases it, so
the record stays resumable for the next attempt.

Aider and OpenCode accept `--tools default` and `--tools none` on every turn and resume. OpenCode requires hermetic mode without project settings for `none`. Copilot names an unavailable-tool sentinel that empties the registry, Gemini writes empty core tools into its per-turn settings, and Pi passes `--no-tools`; each is reapplied on every resumed turn and `default` restores discovery. Qwen sends the run path's `--exclude-tools` list on every turn. OpenHands requires hermetic mode for `none`: every turn rewrites the agent settings in the session's private persistence directory (no default tools, and a tool filter that matches nothing), and a `default` turn removes them; a tools-none turn whose event stream shows an action fails, as a run does. Antigravity requires hermetic mode for `none`: the session's process carries a deny rule for every action family in `--settings`, as a tools-none run does, and a resumed process carries the rules again. Kimi binds an empty native allowlist on the first tools-none turn; resume restores it and refuses a different tool selection. Other session tool selections remain agent-specific. `--max-budget-usd` on a session: see "Spend limit and provider token limits" below.
`--hermetic` is accepted by Claude, ZAI, Codex, Agy, OpenCode, Aider, Kimi, Droid, Pi, Qwen, Gemini, Copilot, Goose, Cline, OpenHands, and Cursor. A Cursor session keeps the run path's private HOME under `~/.cursor/.codemux-hermetic/session-<id>`; the home holds the chat store and no login file, and every turn receives the saved session token in its environment ([isolation](isolation.md)).
`--effort none` uses the native value where supported: Codex sends `effort: "none"`
and Pi sends `--thinking off`. Claude and Z.AI send `--thinking disabled` on a verified model; on the rest they send no effort setting and print one warning line, as on run. Gemini and OpenHands sessions carry a level in a private settings file, as their runs do
(Gemini: `modelConfigs.customOverrides`; OpenHands: the agent's `llm.reasoning_effort`). A plain session's turn builds the run's
private directory for that turn. A session with a home of its own (hermetic, a strict Gemini session, `--harness-home`) gets the
level written into that home before every turn, and a resume with another level, or with none, removes the earlier one. On other agents without a native `none`, codemux
omits effort configuration. A Cursor session carries a level in the model id, as a Cursor run does (`--model grok-4.7 --effort low` passes `grok-4.7-low` on every turn). `--enable-playwright-mcp` is supported
for Claude/ZAI/Cline/Codex/Kimi/OpenCode/Copilot/Cursor/Gemini/Goose/Pi/Qwen/Agy/OpenHands/Droid/Aider, never combined with either
isolation flag except on OpenHands and Droid (which require `--hermetic`: each turn rewrites the server file in the session's private home, and a resumed session without the option removes it), and requires `--sandbox`; Claude, ZAI, Codex, Kimi, Gemini, Goose, Pi, Qwen, Agy, OpenHands, and Aider
require `--auto low`, Copilot, Cline, and Droid require `--auto medium` or `high`
(the server is not attached at low), Cursor requires `--auto high` (below it a headless Cursor turn rejects the tool call itself; each turn writes the server into a private file under `~/.cursor/.codemux` and removes it when the turn ends), and OpenCode accepts any level.
A Claude or ZAI session runs the browser headless with an in-memory profile and
gets the same socket and browser directory grants as a run ([cli](cli.md));
the caller still answers every browser tool request. On every agent a session turn follows the run's rule for the server's code-execution tools (`browser_run_code*`): at `read-only` and `low` codemux's MCP tool filter runs in front of the server and removes them, and at `medium` and `high` the server is attached with them ([cli](cli.md#shared-launch-options)).

### Spend limit and provider token limits

`--max-budget-usd <amount>` is a spend limit for the whole session. It covers
every turn and every resume: codemux records what each session process spent
in `session-spend/<session id>.json` beside the session registry, and a resume
starts from that amount. Pass the flag again on each resume; a resume without
it runs without a limit and adds nothing to the record. A resume whose recorded
spend has reached the limit is refused (exit 64) until the limit is raised.
A resume whose record exists and cannot be read, or is not codemux's shape,
is refused too (exit 64): the message names the file to remove to count the
session's spend from zero. A record that cannot be written when a session
process ends is reported on stderr, and the next resume starts from the last
recorded amount.

A session process whose spend is not fully known marks the record, on every
harness alike: codemux says so on stderr, and a later resume with
`--max-budget-usd` is refused (exit 64), because what is left of a limit
cannot be computed from an unknown spend. The session can be resumed without
a limit. The spend is unknown when the provider meter stopped on a model
response it could not price, when Claude Code ran a turn and ended without
reporting a cost, when Pi's budget evidence holds a failure or a charge
without a valid total, and when Cursor's chat record could not be read, names
a model without a list price, or holds no model request for the turns that
ran. A Cursor chat record that stops being readable keeps the spend codemux
had already read from it.

| Harness | How the limit is kept |
|---|---|
| Codex, OpenCode | codemux's [provider meter](provider-overrides.md#provider-meter), on the harness's own login and on a provider override |
| Claude Code | The harness's own `--max-budget-usd`, which the session process applies as a run does. Each process gets what is left of the limit, and the cost it reports at its end is added to the record. A process that ran a turn and ended without reporting a cost leaves the spend unknown (above) |
| Antigravity, Cline, Copilot, Droid, Gemini, Kimi, Qwen | The provider meter, on a provider override whose model has a price (stated, or in codemux's table). On the harness's own login the flag is refused (exit 64) |
| Aider, Goose, OpenHands | The provider meter, on a provider override, and on the harness's own login where its own configuration names the endpoint, as on a run ([provider overrides](provider-overrides.md#provider-meter)). With any other provider the flag is refused (exit 64) with the cause |
| Z.AI | The provider meter, in front of a provider override's endpoint or of Z.AI's own. Claude Code's own flag is not passed: it prices Anthropic's models only. On Z.AI's own key the model's price has to be stated (`CODEMUX_ZAI_PROVIDER_INPUT_USD_PER_MTOK` and `CODEMUX_ZAI_PROVIDER_OUTPUT_USD_PER_MTOK`) |
| Pi, Cursor | Refused (exit 64) until a live run has shown the carrier. Each has one: Pi's budget extension loaded by every turn, and Cursor's chat record read while the session lives, which ends the session with an error event at the limit. `CODEMUX_TRY_UNPROVEN=1` in codemux's environment lets the session start with it |

With the provider meter the rule at the limit is the one `codemux tui` has
([cli](cli.md)). The response that takes the total to the limit is delivered,
and every later model request is answered by the meter with an error, which the
harness reports as a failed turn. A model response that cannot be priced stops
the session's requests the same way. When the session process ends codemux
prints one line on stderr with the number of model requests and the spend
against the limit. A session with a meter is refused with `--sandbox-no-net`,
`--sandbox-provider-net`, and `--sandbox-trust untrusted`, which leave no route
to the meter.

The session record keeps the operator's provider URL as the session's
identity. Each session process starts its own meter on a new loopback port and
hands the harness that address through the carrier the session already uses
(environment, per-turn settings, launch arguments), so a resume finds the same
record and the same Codex provider home whatever port the meter has.

The same meter keeps the provider token limits a harness has no setting for,
where a live session has shown it to: the output limit on Codex, OpenHands, and Antigravity, and the context limit on Aider, Droid, Gemini, OpenHands, and Antigravity. A model
request above the context limit is answered with HTTP 400 and not sent; the harness reports it as a failed turn.

## Caller-owned session homes
`--harness-home <dir>` selects one persistent directory across turns and session restarts. Pass the same path with `--resume <id>`; a changed path or missing transcript directory refuses resume. Codemux creates absent directories with mode 0700, sets that mode on existing ones, and requires ownership by the invoking user. The directory must be separate from the working directory and all real harness stores. It must also neither contain nor lie inside one of scode's default-blocked paths, such as `~/Library`, `~/.ssh`, or `~/.config/gh`: a sandbox grant beneath one would reopen it. Symlinks and symlink ancestors are refused. The directory is not bound to one agent. A session on a provider override removes the login links and copies that codemux recorded there for an earlier session of any agent, and refuses an unrecorded entry that leads to the operator's login of any agent ([isolation](isolation.md#caller-owned-session-homes)). Neither `--final` nor failed-launch cleanup removes it; the caller owns retention and cleanup.

Codemux seeds dedicated file logins and checks linked files before every child launch, after sandbox preflight. A login a harness rewrites in place is hard-linked; use a directory on the login's filesystem. A replaced or missing real login refuses stale private credentials; remove the private login entry after restoring the real login, then retry. On macOS, Claude selects its existing native login through `CLAUDE_SECURESTORAGE_CONFIG_DIR`, independently of the caller config directory; codemux reads and copies no token. Linux Claude and Qwen receive access-token-only copies on every launch and resume. A Qwen access token at or near expiry refuses the launch; run Qwen once outside codemux to refresh it. Kimi renames token files, so `.kimi-code/credentials` is a symlink to the real credential directory, and the sandbox grants that directory. Kimi keeps the signed-in provider and its model list in `config.toml`, not beside the tokens, so a caller home without a `.kimi-code/config.toml` gets one holding the operator's `default_provider`, `default_model`, `providers`, and `models` tables and no other operator setting; without it a fresh home fails with `No model configured`. The file is rebuilt field by field from a fixed list (a provider's `type`, `base_url`, empty `api_key`, `oauth` pointer to the token store and model defaults; a model entry's provider, model name, display name, efforts, capabilities and context size; either spelling Kimi reads). An operator config that holds anything else is not copied: a non-empty `api_key`, `custom_headers`, `env`, a URL with a user name, password, query string or fragment, or a field outside the list. The caller home then gets no `config.toml`, and the caller writes one. A `config.toml` the caller wrote is never changed. A key in the environment replaces the login only where the harness is certain to use it; otherwise the login is linked if there is one ([which key counts](isolation.md#caller-owned-session-homes)). Codemux does not export a Keychain login, and Kimi's login tables above are the only operator settings it copies.

All paths below are relative to `<dir>`. HOME, USERPROFILE, and XDG roots move inside it. Claude on macOS is the exception: `HOME` and `USERPROFILE` stay the operator's real home, because Claude's native login selector resolves the Keychain item against it, while `CLAUDE_CONFIG_DIR` and the XDG roots still move into `<dir>`. See [caller-owned session homes](isolation.md#caller-owned-session-homes). A `--pass-env` name the caller home sets or clears is refused with exit 64, because the home would replace it without notice. That covers these roots and each agent's own redirects, cleared config variables, and flags, such as `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `OPENCODE_CONFIG`, `GOOSE_DISABLE_KEYRING`. Place trusted settings and skills at the listed paths; caller content remains enabled. Cline, Copilot, and OpenHands require a configured `CODEMUX_<AGENT>_PROVIDER_*` override because their native login or provider files mix settings with credentials. Goose requires one as its hermetic runs do: the installed binary does not establish that `secrets.yaml` is rewritten in place. Agy links its native login paths and does not require an API key solely because HOME is private. On macOS codemux also links `Library/Keychains` in `<dir>` to the account's keychain directory for every agent whose HOME moves, so the child finds a default keychain; a `<dir>` that holds its own non-empty `Library/Keychains` without a `login.keychain-db` is refused. See [private homes and the macOS default keychain](isolation.md#private-homes-and-the-macos-default-keychain).

| Agent | Native root and caller content | Login files or condition |
| --- | --- | --- |
| Claude / ZAI | `CLAUDE_CONFIG_DIR=.`; `settings.json`, `skills/` | macOS Claude selects its native login through `CLAUDE_SECURESTORAGE_CONFIG_DIR`, with sandbox access requiring opt-in, and keeps the operator's real `HOME` so that selector resolves; Linux receives access-token-only `.credentials.json` per launch; ZAI uses its gateway token |
| Cline | HOME and `CLINE_DIR=.cline`; `.cline/data/settings/`, `.cline/skills/`; requested options go to overlay files under `.cline` | Provider override; never links the provider settings file |
| Codex | `CODEX_HOME=.codex`; `config.toml`, `skills/` inside it | `.codex/auth.json` |
| Agy | HOME; `.gemini/antigravity-cli/settings.json`, `.gemini/skills/` | Native file-token link, granted to the sandbox without opt-in; macOS Keychain access requires opt-in: linked `Library/Keychains` is read/write, existing optional `Library/Preferences/com.apple.security.plist` is read-only; a key in the environment does not replace the sign-in |
| Aider | HOME; `.aider.conf.yml`; use its `read` setting for instruction files | `.aider/oauth-keys.env` |
| Copilot | `COPILOT_HOME=.copilot`; `settings.json`, `skills/` inside it | Provider override; never links `config.json` |
| Cursor | `CURSOR_CONFIG_DIR=.cursor`; `cli-config.json`, `rules/`, `skills/` inside it | `.cursor/auth.json` on macOS; `.config/cursor/auth.json` on Linux |
| Droid | `FACTORY_HOME_OVERRIDE=.`; `.factory/settings.json`, `.factory/skills/` | `.factory/auth.json` |
| Gemini | `GEMINI_CLI_HOME=.`; `.gemini/settings.json`, `.gemini/skills/` | `.gemini/oauth_creds.json`, optional `google_accounts.json` |
| Goose | `GOOSE_PATH_ROOT=.`; `config/config.yaml`, `.agents/skills/` | Provider override; never links `secrets.yaml`; file storage enabled |
| Kimi | `KIMI_CODE_HOME=.kimi-code`; `config.toml`, `skills/` inside it | `.kimi-code/credentials` symlink to the real nonempty credential directory, and `.kimi-code/oauth` symlink to the real refresh-lock directory |
| OpenCode | XDG roots and `OPENCODE_CONFIG_DIR=.config/opencode`; `opencode.json`, `skills/` inside it | `.local/share/opencode/auth.json` |
| OpenHands | `OPENHANDS_PERSISTENCE_DIR=.openhands`; `agent_settings.json`, `microagents/` inside it | Provider override; never links `agent_settings.json` |
| Pi | `PI_CODING_AGENT_DIR=.pi/agent`; `settings.json`, `skills/` inside it | `.pi/agent/auth.json` |
| Qwen | `QWEN_HOME=.qwen`; `settings.json`, `skills/` inside it; runtime stays in the root | Access-token-only `.qwen/oauth_creds.json`, rewritten per launch |

With scode, real harness stores are blocked and the caller directory receives writable state access. Resolved command executables installed inside a blocked store receive exact-file grants; their parent directories stay blocked. When the caller's `HOME` differs from the account home, scode blocks the account home wholesale, so an executable installed there receives the same exact-file grant.

With scode 0.6.7 or newer, these grants use `--allow-ro`: read and execute access, never writes. Strict and untrusted executable checks accept them. Strict and untrusted also use exact-file read-only grants for resolved executables behind `env` wrappers outside system read roots, including nested wrappers. This removes the wrapped-executable limitation for agy and isolated OpenCode launches where their runtime dependencies are accessible. Writable harness state that covers executable code still causes a strict refusal. Persistent sessions retain their separate refusal of untrusted mode because they need writable state.

With older scode, which has no read-only grant, a session whose harness executable is inside a blocked store is refused with exit 64 at every trust level: codemux never grants the executable writable. Strict and untrusted modes also refuse wrapped executables outside system read roots. Caller-supplied blocks remain authoritative on both versions. `--print-sandbox`, where supported, shows the selected policy without creating the home. See [isolation](isolation.md#caller-owned-session-homes).
## Hermetic sessions

Session IDs must be single path components: separators, dot segments, whitespace, and NUL bytes are refused for every harness. Private-home operations check containment and the recorded parent's identity before accessing a child.

`--hermetic` applies the harness's run isolation to session turns; see [isolation](isolation.md) for each harness's conditions and unresolved limits. Flag acceptance alone does not promise a session-lifetime private home.
On macOS, every private home that becomes a child's HOME holds a `Library/Keychains` link to the account's keychain directory. A home made by a release before 2.0.7 gains the link when the session is resumed. See [private homes and the macOS default keychain](isolation.md#private-homes-and-the-macos-default-keychain).
Fifteen agents keep a session-lifetime private home: Claude, ZAI, Codex, Kimi, Agy, Aider, OpenCode, Droid, Pi, Gemini, Copilot, Goose, Cline, OpenHands, and Cursor. The home is reported on `session_started.private_home` and removed by `--final` or the two-day stale sweep. Qwen keeps none: its sessions live in the real data directory, and it reports `private_home: null`. A Gemini session under `--sandbox-strict` keeps such a home without `--hermetic` too, because strict grants nothing under `~/.gemini`: the home inherits the operator's `settings.json` and receives an access-token-only copy of an OAuth login before every turn (see [strict filesystem access](isolation.md)). Its resume needs `--sandbox-strict` again and is refused when the home is gone. A sandboxed Qwen session under `--sandbox-strict` or with `--experiment-project-settings` is the exception to the first half: it runs from a private Qwen home under `.codemux-hermetic/strict-sessions/<id>`, and the home stays for a resume. Under `--experiment-project-settings` that home is without the operator's settings file, and the turns drop `--safe-mode`. A session cannot gain or lose hermetic mode on resume. A missing home on resume is refused as policy (exit 78), never silently remade, because its transcript would be gone.

Per agent:

- **claude/zai** run the `run` path's own hermetic argv (`--safe-mode`, `--setting-sources user`, `--strict-mcp-config`) inside a private `CLAUDE_CONFIG_DIR` under `~/.claude/.codemux-hermetic/session-<id>/` (a redirected config root is honored the same way). macOS Claude keeps its native login through the secure-storage environment binding; Linux receives an access-token-only copy. ZAI uses its gateway credential. The operator's real config root stays blocked except for an existing individual Claude plaintext credential file; native macOS login paths are granted separately.
- **codex** runs with `HOME` and `CODEX_HOME` pointed into the private home under `~/.codex/.codemux-hermetic/` (`CODEX_HOME` redirects are honored), holding the login link (or the override's provider config under `CODEMUX_CODEX_PROVIDER_*`, whose key is the credential). The home is keyed by the thread id once the harness mints it. A hermetic session's threads skip AGENTS.md discovery (a thread config carries `project_doc_max_bytes: 0` and an empty fallback list, start and resume alike); a plain session sends no thread config, so project documents load exactly as a plain codex run's do.
- **kimi** runs each turn with `HOME` and `KIMI_CODE_HOME` pointed into its managed private home, sharing the credential directory and Kimi's `oauth` refresh-lock directory through links and retaining a filtered `config.toml` plus copies of `region` and `device_id`; the session store lives inside the home. Kimi's own refresh lock, shared through the `oauth` link, serializes token refresh with every other Kimi process; codemux holds no lock while a turn runs, so other Kimi launches start without waiting. A home created by 2.0.3 or earlier gains the `oauth` link on resume.
- **agy** runs with HOME and XDG variables pointed into its managed private home, sharing the live native login through Keychain-path and file-token links while keeping configuration private. When the operator's home has agy 1.6's empty sign-in method file (`~/.gemini/antigravity-unified-session`), the private home gets its own empty file at that path; without it agy 1.6 does not read the login. A regular file already at that path in a reused home is kept; a link or a directory there refuses the launch. When the operator's home does not have the file, an empty one left in the private home is removed, and a file with content, a link, or a directory there refuses the launch. In a caller-owned `--harness-home`, only a file codemux recorded as its own is removed; any other entry there refuses the launch and stays. The first result supplies the conversation ID and triggers `session_started`. Its reported `private_home` is the final `session-<id>` path; the live child uses the temporary path until session settlement. The reported directory exists for caller configuration only after that settlement or on resume.
- **opencode** keeps login and the native session database in private data/state directories across turns and resume. The login is a hard link to the real `auth.json`, which OpenCode rewrites in place, so a token refresh during the session reaches the real login. HOME, configuration, and cache remain fresh per turn. The first completed turn settles the private directory under the native session ID; later sandbox allowances follow that path. `--final` waits for child settlement before removal; failed removal keeps the session resumable. Project-settings mode adds the project's config and drops `--pure`.
- **aider** keeps `history.md` in its session private home and redirects HOME on every turn. In a working directory that holds Aider configuration, every turn starts through [codemux's entry point](isolation.md#aider-entry-point), which reads none of it; `--experiment-project-settings` passes the allowlisted `.aider.conf.yml` keys as flags, read again before each turn. With `--enable-playwright-mcp`, one tool loop and one sandboxed browser server serve all turns, so pages stay open between turns. `--final` removes the private home after child settlement. Interruption removes only the canceled turn's history delta; later turns retain completed history.
- **droid** keeps a managed private home whose `.factory/auth.json` hard-links the real login. Each turn unsets the Factory override, disables self-update, and redirects HOME. A provider override rewrites the BYOK entry each turn. The first native session ID settles the home onto `session-<id>`.
- **pi** keeps a home under `~/.pi/agent/.codemux-hermetic/` (a
  passed-through `PI_CODING_AGENT_DIR` redirects it) and points
  `PI_CODING_AGENT_DIR` there on every turn; under a provider override
  the home's `models.json` carries the routing entry and a selected model is
  required, from `--model` or `CODEMUX_PI_PROVIDER_MODEL`. Plain Pi override sessions keep the native session directory
  stable with `--session-dir`, independently of per-turn provider settings.
- **gemini** keeps a home under `~/.gemini/.codemux-hermetic/` whose
  `.gemini/` holds hard links to the OAuth login files (skipped under an
  API-key override); `GEMINI_CLI_HOME` never routes a session.
- **copilot** keeps a home under `~/.copilot/.codemux-hermetic/` holding
  the hard-linked `config.json` login; `COPILOT_HOME` never routes a
  session.
- **goose** keeps a home under `~/.config/goose/.codemux-hermetic/` that
  never receives the operator's goose config, which carries the system
  prompt. A hermetic goose session requires the provider override or
  stored settings (exit 64 with neither). On stored settings each turn
  carries Goose's provider, model, and endpoint in the environment and
  the provider's one key entry into the home. Each turn sets
  `GOOSE_PATH_ROOT` and the XDG trio at the home.
- **openhands** keeps a home under `~/.openhands/.codemux-hermetic/` and requires the provider override or stored settings (exit 64 with neither), because the operator's `~/.openhands` holds the whole agent spec. On stored settings every turn plants the stored `llm` block in the home and nothing else of them. Each turn sets `HOME`, `OPENHANDS_PERSISTENCE_DIR`, and `OPENHANDS_CONVERSATIONS_DIR` at the home, so the conversation store that `--resume` reads lives there; the first turn's Conversation ID settles the home onto `session-<id>`. The working directory must be explicit and hold no `.openhands`. `--permission-policy deny` writes a PreToolUse rule to the home's `.openhands/hooks.json`; a resume applies the policy its own command names.
- **qwen** keeps no session-keyed home for `--hermetic`: safe mode is
  the whole hermetic claim, the native sessions stay in the real data
  directory, and `private_home` reports null. A sandboxed session under
  `--sandbox-strict` or `--experiment-project-settings` is the exception,
  with or without `--hermetic`: it runs from
  `.codemux-hermetic/strict-sessions/<id>` under the Qwen home, which
  holds its transcript and stays for later turns and `--resume`.

`--final` removes the home when the session ends. On the claude family, agy, cline, opencode, droid, pi, gemini, copilot, goose, and openhands, the driver's end path retries a failed removal before stamping the record. If both attempts fail, it keeps the home, exits 1, and leaves the record resumable. If the home was removed and the record could not be stamped, the session exits 1 on every agent. Deferred homes settle onto the session-keyed name so the reported resume path exists (the project-settings section below spells this out).
On codex, kimi, and aider the CLI removes the home after the session's children settled; a fresh session's record keeps its resumable stamp (the harness's own id never reaches the CLI), so a later resume of it answers the missing-home refusal, exit 78.
Without `--final`, the home persists for the next `--resume`, and the stale sweep removes it once it has been quiet for two days and its registry record is free: ended without a final stamp, gone, or an unended record whose owner process is dead. A session that ended normally or crashed and was never resumed therefore loses its home after two quiet days, and a later `--resume` answers the missing-home refusal, exit 78.
The sweep retains a resumable home if its freshness scan cannot finish, including when it exceeds 4,096 entries or cannot read a subtree. A free registry record alone does not establish inactivity.

## Hermetic project-settings sessions

`--hermetic --experiment-project-settings` on Claude or ZAI gives a
persistent session the same isolation `run` gives the flag (see
[isolation](isolation.md)): a private Claude config directory,
`--setting-sources project,local`, `--disable-slash-commands`, and no
`--safe-mode`, so the repository's own permission rules, hooks, and
project memory apply while the operator's user memory, settings, skills,
plugins, and hooks stay out. It requires scode and `--auto low` or
`--auto high`. The session high is codemux's own — `--permission-mode
default` plus the Edit/Write/NotebookEdit/Bash grants, never
`--dangerously-skip-permissions` — so the repository's deny rules still
bind; a run keeps the low-only rule because its high is the bypass flag.
The run path's refusals apply unchanged: no `--pass-env CLAUDE_CONFIG_DIR`
or `CLAUDE_CODE_PROJECT_DIR_NAME`, and no ancestor of the working
directory may carry `CLAUDE.md`, `CLAUDE.local.md`, `.claude/CLAUDE.md`,
or `.claude/rules` (a home normally carries `~/.claude/CLAUDE.md`, so
place the working tree outside the home).

The private directory is created at the first command under
`~/.claude/.codemux-hermetic/session-<session id>/` — the same directory a
plain `--hermetic` session of this family uses, so a resume keys either
mode onto one home — and holds the
session's own transcript and trust record, so every `--resume` of that
session reuses it. The operator's harness state is unreachable from the
session's children: every spawn (the long-lived child and each turn's)
runs under scode with the real config root and the `~/.claude.json`
beside it blocked and only this session's own directory re-allowed, so
the operator's transcripts, history, and every other run's and session's
`.codemux-hermetic` directory are out of reach, read and write (see
[isolation](isolation.md)). A resume whose directory is missing — removed
by `--final` or the stale sweep — is refused as policy (exit 78), never
silently remade: the transcript it exists to continue would be gone.
Three lifetimes:

- Without `--final`, the directory persists after the session ends, for
  the next `--resume`.
- `--final` on a session command removes the directory when that session
  ends, any copied access token with it, and that command's `session_ended`
  reports `resumable: false` — but only once the removal succeeded. The
  end path tries the removal twice (one attempt, a pause, one retry); if
  both fail, the directory is kept, two stderr lines name the kept path
  and the reason (one per attempt), the command exits 1, and the record
  stays ended and
  resumable with no final stamp — so a later `--resume --final` or the
  stale sweep can retry.
- The stale sweep removes a directory that has been quiet for two days
  and whose registry record is free (ended without a final stamp, gone, or
  an unended record whose owner process is dead); a held or unreadable record spares it.

The mode is containment provenance: a resume must carry the same flags,
and a session cannot gain or lose the mode on resume. A project's
PreToolUse and PostToolUse hooks fire for every tool call on every turn
under this mode — Claude Code runs hooks per call, not per turn — which
is the observable the mode exists to provide. A macOS Claude session without a
provider override keeps its native login through `CLAUDE_SECURESTORAGE_CONFIG_DIR`.
Linux Claude receives an access-token-only copy inside the directory; ZAI and
override sessions carry no operator login ([authentication](authentication.md)).

On OpenHands the mode is the hermetic session without the clean-working-directory rule: every turn runs in the empty private home and loads the working directory's own `.openhands` (1.16.0 reads `{working_dir}/.openhands/hooks.json` before the home's). It requires scode and `--auto low`, and refuses `--permission-policy deny`, whose rule in the home that file would replace.

Provider overrides via `CODEMUX_<AGENT>_PROVIDER_*` are supported on session spawns for Aider, Antigravity, Claude, Cline, Codex, Copilot, Droid, Goose, Gemini, Kimi, OpenCode, OpenHands, Pi, Qwen, and ZAI. Cursor sessions refuse overrides.
The adapter validates overrides as on `run`; the selected provider must match on resume. Qwen requires a non-legacy binary. A Pi override session supports both plain and hermetic mode; plain mode preserves the native session directory while private provider settings are prepared per turn. A hermetic Goose session requires an override because its private home contains no operator configuration. See [CLI reference](cli.md).

Claude/ZAI account redirects use `CLAUDE_CONFIG_DIR`, Codex uses `CODEX_HOME`,
and Kimi uses `KIMI_CODE_HOME`, only when included in `--pass-env`. Values
must be absolute; Claude/Codex reject whitespace padding, and Kimi and
Codex reject an empty value. OpenCode uses its resolved XDG data directory.
Aider keeps history in `~/.aider`; Agy uses `~/.gemini/antigravity-cli`.
Cursor keeps state in `~/.cursor`, droid in `~/.factory`, Pi in
`~/.pi/agent` (a passed-through `PI_CODING_AGENT_DIR` redirects it), Qwen
in its brand home (`QWEN_HOME`-aware), Gemini in `~/.gemini`, Copilot in
`~/.copilot`, and Goose in `~/.config/goose`. `GEMINI_CLI_HOME` and
`COPILOT_HOME` never route a session: their adapters refuse the
pass-through, because isolation owns the variable.

## Permissions and attribution

An accepted `user` or `steer` produces `user_message` with the original text
and optional author. This event is the attribution record. The default
`[author] ` prefix is only a display aid and is not an identity check.

The Permissions column means an ask channel, independent of native deny rules.
`codemux autonomy` reports the same fact and the reason when no channel exists.
`--permission-policy deny` uses ask channels for Claude/ZAI/Codex and native
rules for hermetic Kimi/OpenCode/agy/OpenHands sessions, whose deny turns
run in print mode. Gemini, Cline and
Copilot have both: the policy answers every request they send, and their
native rules stay as before (a hermetic policy file on Gemini, automatic
approval off on Cline and Copilot). Aider answers native stdin confirmations negatively in plain and hermetic sessions. Pi blocks every tool call through an extension, Goose runs in chat mode, and Qwen and Droid remove their tools, in plain and hermetic sessions. The policy cannot be combined with `--enable-playwright-mcp` on any agent (exit 64): a deny session carries no MCP server.

| Agent | Ask channel | `--permission-policy deny` |
|---|---|---|
| Claude/ZAI | `can_use_tool` requests over stdio | Immediate wire denial |
| Codex | App-server command, file-change, and permission requests | Immediate wire denial |
| Gemini | ACP `session/request_permission`, sent where the approval mode asks (`--auto low`) | Immediate wire denial, and a hermetic private policy file (`--hermetic` required) |
| Cline | ACP `session/request_permission`, sent where automatic approval is off (`--auto low` and `read-only`); at `low` codemux answers a read inside the working directory itself | Immediate wire denial; automatic approval off at every level |
| Copilot | RPC `permission.requested` events, sent for what the session's grants leave open (`--auto low`: everything but reads) | Immediate wire denial; no automatic grants |
| Kimi | ACP `session/request_permission` from `kimi acp`, which a turn at `--auto low` runs over (2.10.0): the manual mode asks before a shell command, and before a write or a web call where the session has a private Kimi home | Hermetic private `config.toml`, wildcard deny rule, in print mode, where `--prompt` forces auto mode and configured denies run first |
| OpenCode | ACP `session/request_permission` from `opencode acp`, which a turn at `--auto low` runs over (1.19.5): OpenCode's own `permission.asked` questions, with `edit`, `bash`, `webfetch` and `websearch` set to ask | Hermetic per-turn config, in `run` mode, which answers `permission.asked` itself; project-settings mode refused |
| agy | None in a default launch: print mode soft-denies confirmations it cannot show. An ACP driver for `agy acp` (1.6.3) exists and runs only with `CODEMUX_TRY_UNPROVEN=1`: no live session has shown a request | Hermetic private settings plus native `--settings` deny overlay |
| OpenHands | ACP `session/request_permission` from `openhands acp`, which a turn at `--auto low` runs over (1.16.0): the always-ask mode asks before the agent's actions; codemux answers a request for reads inside the working directory itself | In headless mode, which selects NeverConfirm: hermetic home `.openhands/hooks.json` PreToolUse rule that exits 2 for every tool but `finish` and `think`; project-settings mode refused |
| Pi | A codemux extension's `tool_call` handler asks through pi's RPC dialog (`extension_ui_request`), at `--auto low`, for every tool call but `read`, `grep`, `find` and `ls` | Extension `codemux-deny.js` in a directory of the session's own beside the session registry (`pi-deny/session-<random>/.codemux/`), granted to that session's sandbox alone, written again before every turn, and named with `--extension`: its `tool_call` handler blocks every tool call and gives the model the decline text |
| Goose | ACP `session/request_permission` from `goose acp`, which a turn at `--auto low` runs over (1.50.1): the approve mode asks before every tool call; codemux answers `tree` inside the working directory itself | `GOOSE_MODE=chat` on every turn of `goose run`: Goose executes no tool in that mode |
| Qwen | `can_use_tool` control requests on the stream-json input wire, which a turn at `--auto low` runs on (0.24.0) | `--exclude-tools` with every built-in tool on every turn, the `--tools none` carrier |
| Droid | `droid.request_permission` requests on the JSON-RPC wire (`--input-format stream-jsonrpc`), which a turn at `--auto low` runs on (0.221.0) | `--only-tools ToolSearch` on every turn, the `--tools none` carrier: the model has no tool that could ask |
| Cursor | None in a default launch: the headless loop answers interaction queries itself. An ACP driver for the hidden `cursor-agent acp` (2026.12.23) exists and runs only with `CODEMUX_TRY_UNPROVEN=1`: no live session has run it | `--allowed-tools reflect_tool_call` on every turn, the `--tools none` carrier; the Playwright server is not approved |
| Aider | Aider's own yes/no confirmations (0.86.2), read from its output at `--auto low` and answered on its stdin | Repeating negative stdin answers and `AIDER_YES_ALWAYS=false`; no `--yes-always` flag |

For a `permission_request`, send `permission_decision` with its `request_id`
and one of its `options`. `permission_response` is an alias with the same
fields, validation, and autonomy ceiling.
A caller decision produces `permission_resolved`. Timeout, interrupt,
completion, and shutdown deny pending requests; a late answer receives
`unknown_request`. The permission timeout defaults to 300 seconds.
An allow beyond the launch autonomy is denied with `autonomy_escalation`.

Claude/ZAI denials accept a `message` of 1–2000 UTF-16 code units, without
NUL or control characters except newline. Omission uses Claude's native
rejection text. Denial events record the text sent. Codex has no wire
denial text and rejects `message` and `updated_input` as `unsupported`.

Pi has no permission prompt of its own. At `--auto low` codemux loads an
extension whose `tool_call` handler asks the caller, through the dialog
pi's RPC mode offers extensions, before every tool call that is not one of
pi's reading tools (`read`, `grep`, `find`, `ls`): `edit`, `write` and the
shell tool ask, and so do the tools of the Playwright extension and any
tool pi adds later. The turn offers pi's whole tool set at `low`. `tool` is pi's tool name and `input` its arguments. A
deny gives the model the text pi sessions use for a declined call. The
prompt is sent only after pi reports the extension loaded; a turn without
it is not started. `read-only` keeps its tool list and asks nothing, and
`medium` and `high` allow every tool. `message` and `updated_input` are
rejected as `unsupported`.

Qwen Code asks an outside program only in its SDK mode. A turn at
`--auto low` (`--approval-mode default`) therefore runs with
`--input-format stream-json --output-format stream-json`: codemux sends
the SDK handshake and the prompt as input messages, answers each
`can_use_tool` control request with the caller's decision, and closes the
input when the result message arrives. `tool` is Qwen's tool name
(`run_shell_command`, `write_file`) and `input` its arguments. Qwen
cancels a request after ten minutes at most, so a longer
`--permission-timeout` ends there. Turns at the other levels, `--tools
none` turns and deny sessions keep the json wire and ask nothing.
`message` and `updated_input` are rejected as `unsupported`.

Aider has no request protocol. At `--auto low` a turn runs with
`--no-fancy-input`, and codemux reads each of aider's own confirmations
from the end of its output: `Create new file?` and `Allow edits to file
that has not been added to the chat?` (`tool` `write` or `edit`,
`input.path`), `Add URL to the chat?` (`fetch`, `input.url`) and `Run
shell command?` (`shell`, `input.command`) go to the caller. `Add file to
the chat?` inside the working directory is answered yes by codemux, and
aider's other questions are answered no. A question is recognized only as
the whole unterminated last line of the output, in aider's exact wording,
after it has stayed the end of the output for 250 ms. A yes/no question
outside aider's known list is not answered: the session emits a `warning`
and the turn waits for an interrupt or `--turn-timeout`. A session never
shows `Run shell command?`: codemux starts aider with
`--no-suggest-shell-commands` at every level, so aider executes nothing.
`message` and `updated_input` are rejected as `unsupported`. Turns at the
other levels and deny sessions answer aider's confirmations themselves, as
before.

Droid asks an outside program only on its JSON-RPC wire. `droid exec` with
the stream-json output, which every other turn runs, fixes its autonomy at
spawn. A turn at `--auto low` therefore runs as `droid exec --input-format
stream-jsonrpc --output-format stream-jsonrpc`: still one process per
turn, with the same settings file and home. codemux opens the session with
`droid.initialize_session` or reopens it with `droid.load_session`, sends
the prompt as `droid.add_user_message`, and answers each
`droid.request_permission` with the caller's decision (`proceed_once` or
`cancel`). The session runs at Droid's autonomy level `off`, its normal
mode: a file creation, an edit and a command ask, and its reading tools
run by themselves. Droid's own `low` would allow file edits without a
request. `tool` is Droid's tool name (`Create`, `Edit`, `Execute`) and
`input` its arguments. A request that names several calls becomes one
`permission_request` per call, and one deny declines the whole request.
Droid ends its turn at a canceled request, so a denied turn can complete
`failed` with the reason `empty answer`. `droid.load_session` reopens a
session without a Factory login, so an asking turn makes no copy of the
session, unlike a print turn ([Droid without a Factory
login](#droid-without-a-factory-login)). `message` and `updated_input` are
rejected as `unsupported`. Turns at the other levels, `--tools none` turns
and deny sessions keep the stream-json wire and ask nothing.

Antigravity and Cursor have an ACP server too (`agy acp`, and the hidden
`cursor-agent acp`), and codemux has a driver for each. Neither has been
shown by a live session: the test host's Antigravity account is at its
quota limit, and Cursor is not installed there. Both drivers therefore run
only when codemux's environment sets `CODEMUX_TRY_UNPROVEN=1`; without it
a low session keeps the print mode, asks nothing, and reports
`permissions: false`. With the variable:

- An Antigravity session at `--auto low` runs one `agy acp` process, sets
  the mode `default`, sends the model as `session/set_model`, and bridges
  `session/request_permission`. A provider override, `--tools none` and
  deny sessions keep the print mode, because `agy acp` takes no
  `--settings`.
- A Cursor turn at `--auto low` runs `cursor-agent --trust acp`,
  authenticates with `cursor_login` (the stored login), and asks for
  edits, shell commands, web calls, MCP tools and reads outside the
  working directory. An ACP session is stored apart from the chats
  `--resume` reads, so a session started this way continues only at `low`,
  and `--rebind-cwd` is not offered.

In both, codemux answers a read inside the working directory itself.

Kimi, OpenCode, Goose and OpenHands ask an outside program only over ACP,
the protocol their `acp` command serves. Their headless print mode, which a
session turn otherwise runs, decides alone: Kimi's `--prompt` forces its
auto mode, `opencode run` answers its own questions, OpenHands's headless
mode confirms nothing, and `goose run` refuses a call its approve mode
would ask about. A turn at `--auto low` therefore runs as one ACP
connection: still one process per turn, the session reopened by its native
id (`session/resume` where the harness offers it, else `session/load`), the
prompt sent as `session/prompt`, and each `session/request_permission`
answered with the caller's decision. The session's store is the one the
print mode uses, so a session can be resumed at another level. What is
asked follows [the asking rule](session-protocol.md#what-a-session-asks-at-low):

- Goose (`GOOSE_MODE=approve`) asks about every tool call. codemux answers
  its directory listing (`tree`) inside the working directory itself, and
  the caller gets every other request. Goose reads files through its shell
  tool, which asks.
- OpenHands (always-ask) asks about the agent's pending actions in one
  request. codemux answers it when every pending action is a `file_editor`
  `view` inside the working directory or a thought. In every other request
  `tool` is the first action's tool and `input` its arguments, or
  `{ "actions": [...] }` when several wait.
- Kimi (manual mode) asks about a shell command and whatever else that
  mode holds for approval. In a session with a private Kimi home
  (`--hermetic`, `--enable-playwright-mcp`, a strict sandbox) codemux adds
  ask rules for `Write`, `Edit`, `Bash`, `WebSearch` and `FetchURL` to that
  home's `config.toml`. A plain session runs in the operator's home, where
  codemux writes no rule: there a file write inside a Git working directory
  and a web call run without a request.
- OpenCode (the `build` agent) allows edits and shell commands by itself.
  The turn's environment carries `OPENCODE_PERMISSION` with `ask` for
  `edit`, `bash`, `webfetch` and `websearch`. OpenCode's own rules still
  ask for a tool reaching outside the working directory, reading an
  environment file, or repeating a call. A rule the operator or the
  project sets for one agent (`agent.<name>.permission`) still wins.

`tool` is the tool's name where the harness gives one (`write`, `Bash`,
`terminal`) and `input` is the harness's own request object; on Kimi and
OpenCode a request that names no arguments carries those of the call's
announcement as `rawInput`. The answer is one of the harness's own
options: an allow approves that one call, never a permanent approval.
`message` and `updated_input` are rejected as `unsupported`. OpenCode ends
its turn at a rejected call, as its `run` mode does, so a denied turn can
complete `failed` with the reason `empty answer`.

Turns at the other levels, `--tools none` turns and deny sessions keep the
print mode and ask nothing. Every other session at `--auto low` asks.

A session with `--enable-playwright-mcp` runs over ACP too, and a call of
the server's tools asks like any other call that reaches the network. The
server reaches the ACP process the way each harness takes it: Kimi reads
the `mcp.json` of the session's private home, OpenCode the turn's
`OPENCODE_CONFIG_CONTENT` (with `playwright_*` set to ask), OpenHands the
MCP file of its private home, and Goose, whose `acp` command has no
`--with-extension`, gets it as `mcpServers` of `session/new` and
`session/load`. Below `medium` the server's command is codemux's tool
filter, as in print mode.

A hermetic Kimi session in a project that has a `.kimi-code/skills` or
`.agents/skills` directory asks too. `kimi acp` takes no `--skills-dir`,
the option that keeps a project's skills out of a hermetic print turn. The
sandbox of a hermetic turn hides `.kimi-code` and `.agents` from the turn's
process instead, and Kimi skips a skill directory it cannot read.

An ACP turn differs from a print turn in four ways:

- Goose and OpenHands emit `tool_call` and `tool_result` events, which
  their print mode does not. On Kimi and OpenCode codemux renders the ACP
  turn in the print wire the driver reads, so their events are the print
  mode's, and the `raw` of such an event is the rendered line, not an ACP
  frame. A `permission_request` carries the ACP frame as `raw` on all four.
- Usage: Kimi's is read from its wire log and OpenHands's from the saved
  conversation, as in print mode. Goose's is read from its session store,
  else it is the sum of the provider meter's readings on a provider
  override. OpenCode's is read from its store's session totals and
  reported as one `usage` event for the turn; without a readable store it
  is the last model response's, the only one the ACP result names.
- OpenHands reads no model settings from the environment over ACP
  (1.16.0). A selected model or a provider override is written to the
  `agent_settings.json` the ACP agent loads: in the hermetic session's
  private home, else in a private persistence directory for the turn
  (mode 0700, the file 0600), removed when the turn ends.
- The prompt is bounded by the 1 MiB ACP frame on Goose and OpenHands,
  not by the 32 KiB argument bound.

On Gemini, Cline and Copilot the request's `tool` is the kind the harness
names (`edit`, `execute`, `write`, `shell`), `input` is the harness's own
request object, and `request_id` is `permission-<n>`, counted by codemux
per session. The answer is one of the harness's own options: an allow
approves that one call (never a permanent approval), and a deny rejects
it. `message` and `updated_input` are rejected as `unsupported`. Copilot
gets a fixed denial text with a rejection, because without one it ends the
turn at the rejected call. A `read-only` session never grants: an allow is
answered to the harness as a deny and rejected with
`autonomy_escalation`. At `medium` and `high` these harnesses approve by
themselves and send no request.

For Claude/ZAI/Codex and for Gemini/Cline/Copilot, the deny policy emits
`permission_request`, answers immediately, then emits `permission_denied`.
It creates no pending request or timer. No `permission_resolved` follows;
later answers get `unknown_request`. Codex, Gemini and Cline omit
`permission_denied.message` because their decline carries no text.

Claude/ZAI read-only approves no tool; medium allows scoped editing outside
executable configuration; high grants editing and Bash; low lets the caller
decide. Edit, Write, NotebookEdit, and Bash arguments must fit their schemas.
Operator allow rules can bypass requests; scode enforces containment.
Codex allows requests at low, scoped file changes at medium, and commands
and file changes at high. Read-only denies every allow. Above read-only,
Codex uses `approvalPolicy: "on-request"`; low and medium use its native
read-only sandbox as well as scode so writes require approval. Ordinary
read-only commands need not ask. High keeps native full access; read-only
keeps `never`. Codex 0.166.0 rejects the old public `untrusted` config value.

Kimi adds `{decision="deny", scope="user", pattern="*"}` to the private
config before each deny-policy turn. Existing rules and values remain;
the insertion can normalize TOML formatting. The generated rule denies all
tools, including reads. It persists on disk across default resumes; remove
it explicitly before resuming without that restriction. OpenCode requires
plain `--hermetic`: project agent permissions can override global denies.
agy preserves consumer settings and applies the deny overlay before spawn.
These three agents emit no permission events for native denials. Read the
harness tool error or result instead. Aider answers no at read-only and low,
and uses `--yes-always` at medium and high; it has no machine approval wire.

## End conditions and failures

`shutdown` or stdin EOF begins orderly draining. A signal, absolute timeout,
or fatal failure also ends the session. Pending turns receive a completion
when possible, and `session_ended` is the final event. Turn-per-process
agents drain a child still being spawned on orderly shutdown; a hard end
stops it when it arrives. That wait is bounded by the stop grace for every
end (review round 110): a spawn that outlasts it fails the session, and
that spawn refuses to create its process when it resumes, so no child
starts after the CLI's run cleanup. Grace expiry with a turn still open fails
the session. After all turns complete, an idle child killed by codemux during
caller-requested shutdown ends with reason `shutdown` and exit 0. A `warning`
event names SIGTERM, SIGKILL, or a SIGTERM wrapper's exit 143. The raw
`harness_exit` and resume rules remain unchanged. This applies to shutdown
input and caller EOF, not a timeout or a signal that stops codemux itself.

A second SIGINT/SIGTERM/SIGHUP while the first signal's end still runs
SIGKILLs the whole child tree at once, for every agent: the first signal
starts the graceful end, a later one skips the grace. A child that did not
exist yet — a turn's spawn still in flight — is killed the moment it lands.
A second signal with no child alive only latches and changes nothing.

The descendant capture samples the process tree every five seconds while a
session runs, so the end path's SIGKILL reaches processes whose parent exited
long before. The sampling continues through a stop's grace period, and one
extra asynchronous sample follows the stop signal itself, so a cleanup helper
the harness starts while handling SIGTERM is remembered before the harness
exits. A descendant that forks and exits between two samples, or before
the first one, or a harness that starts its helper and exits at once after
the stop signal, leaves a process the reaper owns and no walk can attribute;
that is a known limit, and closing it needs kernel help the sandbox boundary
does not provide. After the harness exits, the process-group address is
used only while the sampler still lists a member of that group other than
the leader slot: the exited harness's pid may have been recycled into
another process's group leader, and that group takes no signal, while a
descendant that still carries the group id keeps the address alive. Two
residuals: a pid recycled between the last sample and the kill delivery, and
a host that denies process enumeration, where the table cannot be read and
the group signal fires after the exit as it always did, keeping its reach.

On Windows codemux has no process table reader and no process groups, so a
tree-scoped termination reaches the immediate child only; descendants the
harness created survive it. This is a known limit of the Windows build, and
the paths that spawn process trees of their own (the experiments) are
refused there.

| Exit | Meaning |
|---|---|
| 0 | Clean session end |
| 1 | Runtime/protocol/I/O failure or timeout; registry unavailable; unsupported installed harness version; Commander syntax error such as an unknown flag or missing value |
| 64 | Explicit session usage/validation refusal, including unsupported agents, flags, timeout values, or containment settings |
| 66 | No recorded entry for the requested resume ID |
| 75 | The harness version probe timed out twice, so the session floor was not checked and no session started: a slow or throttled machine, not an unsupported harness. Run again; see [throttled hosts](harnesses.md#throttled-hosts) |
| 78 | Resume policy/trust refusal, including a corrupt or untrusted registry or a live owner |
| 143 | Codemux's signal-stop convention |

When a registry file is corrupt, the recovering write keeps the live file in
place until its replacement lands, and leaves a hard-linked
`<registry>.corrupt-<timestamp>` backup beside it, keeping the newest five
only after a successful replacement write. A failed replacement keeps the
corrupt file, and a resume still exits 78.

The exit status is the `exit_code` that `session_ended` reported. A signal
that stops a session is reported in that event and exits 143. A signal that
arrives after the event was written, while it is still being flushed, stops
nothing: the session had already ended, so the status stays what the event
said, 0 after a clean end. Only a failed delivery of the event changes the
status, to at least 1. Every agent follows this rule.

Kimi, OpenCode, and agy learn a fresh session's id from the first turn's output and record it beside the stream: the session never waits on the registry lock mid-turn. A session that ends with that record still unwritten — the lock stayed busy until the end — ends as a crash: the fatal error `cannot record the session in the registry` is the verdict, the exit is nonzero (1, or the signal's 143 when a signal ended it), the registry holds no entry, and the session is not resumable. A resumed session is tracked by the record the CLI claimed before the spawn, so the verdict applies to fresh sessions only. The same holds when the lock stays busy past the whole retry budget while a resumed session is live: the exhausted record is a lost refresh of a record that exists, so the session prints one stderr line naming the spent budget and the claim that stays the record, announces `session_started`, and keeps running.

Child failures can preserve another nonzero code. A nonzero child exit or signal changes the final reason to `harness_failed`, except for the idle shutdown kill described above and the supported turn-interrupt cases below. A harness that exits nonzero on its own still fails. A Gemini turn whose process exits 0 before the stream's `result` event counts the same way: the turn is `failed`, and the session ends with `harness_failed` and exit code 1. A caller must inspect both exit status and events. Malformed caller JSON receives a rejection and does not itself end a session.

Aider's stdout is a human transcript: non-JSON lines become `unknown`. Its assistant message is extracted from persistent history. History is checked before each turn, reads are bounded per turn, and the accumulated file has no codemux size cap. An explicit interrupt stops the turn child and removes only that turn's history delta after the child settles. The session can continue; its end event retains the raw signal. Other unanswered failed turns end the session because a resume would replay them. The test is what aider itself restores: a reply that is only a reasoning block counts as a reply, and a reply made only of `> `, `# `, or `#### ` lines does not, because aider writes its tool output and the user's text in those shapes and restores none of them as assistant text. Local analytics report native output tokens, which Aider may estimate, and known cost; input, cache, and total counts stay null. Aider refuses text beginning with `/` or `!`; Kimi refuses `/goal` followed by whitespace or end, and `!`; OpenCode refuses a message that is empty after trimming, which its wire exits 1 on. These checks apply after the author prefix. An OpenCode `error` event, and a Kimi roleless `{type:"error",message}` frame, fail their turn even when the turn's process exits 0 — the failed turn's reason is the error message — while the session itself continues with the next turn.

Usage is described in [results and usage](results-and-usage.md). Token
totals belong to this driver instance, including after resume. Claude/ZAI
cost instead adopts the harness's latest lifetime figure; do not sum it
across resumes.
