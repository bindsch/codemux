---
read_when: "Saving or reading a headless run's event stream with --events-out."
---
# `codemux run --events-out`

`codemux run --events-out <path>` saves the event stream of a headless run
while the run goes. It writes two files:

| File | Contents |
| --- | --- |
| `<path>` | Normalized events: one JSON object per line, the same schema on every harness. |
| `<path>.native` | The harness's standard output, line for line, as codemux read it. |

Both files are created by codemux right before the harness starts, with mode
0600. Each line is written with one write call when its newline arrives. A run
that is killed, times out, or fails leaves every finished line on disk. When
the harness itself ends in the middle of a line, the cut line is written too,
as the last line of both files.

```bash
codemux run -a droid --auto medium --sandbox-strict --result-json --events-out ~/runs/42.jsonl -p "Fix the failing test."
```

The option changes nothing else about the run: standard output, the exit
code and the `--result-json` envelope are what they are without it, except
for the report described under [What the run reports](#what-the-run-reports).

## Normalized schema

Every line has these fields, in this order:

| Field | Value |
| --- | --- |
| `type` | One of the types below. |
| `timestamp` | When codemux read the line (ISO 8601, UTC). It is not a time the harness reported. |
| `harness` | The agent id (`claude`, `codex`, ...). |
| `raw` | The native line this event was read from, as a JSON value; the text of the line when it is not JSON; `null` for an event codemux wrote itself. It is the last field. |

The fields between `harness` and `raw` depend on the type:

| `type` | Fields | Meaning |
| --- | --- | --- |
| `message` | `role` (`assistant`), `text`, `delta` (optional) | Text the model wrote. `delta: true` marks a streamed piece that a later event carries whole. `source: "codemux"` marks the final answer codemux read itself, for a stream that names no message. |
| `tool_call` | `call_id`, `name`, `input` | The harness started a tool. |
| `tool_result` | `call_id`, `output`, `is_error` | A tool finished. `call_id` is the one of its `tool_call`. |
| `usage` | `usage` | Token counts, as the harness printed them or as codemux's reader for that harness normalizes them. The field names differ between harnesses. |
| `error` | `message` | The harness reported an error. |
| `output` | none | A line of standard output that is not a JSON object: a line of a terminal transcript, a status line. |
| `other` | `truncated` (optional) | A native event with no normalized meaning: an init frame, a turn marker, reasoning, a lifecycle event. `truncated: true` marks a line longer than 16 MiB, which is written to the native file and not parsed. |

One native line can give several events (an assistant frame with text and two
tool calls gives three), and each of them carries the same `raw`. A field whose
value the native line does not name is absent. New fields and new types may be
added; a reader should ignore what it does not know.

## Per-harness coverage

`contents` is what the normalized file holds: `full` (messages, tool calls and
tool results as the run goes), `messages-only` (no tool events), or
`final-only` (the final answer alone, written when the run ends). No harness
is `messages-only` today. `codemux list --json` reports the value as
`capabilities.eventsOut`, and the report of a run names it too.

"Live" is the day a run through codemux showed the two files with a message, a
tool call and a tool result (for Aider: the transcript lines and the answer).
A harness with no such run refuses the option; see
[Harnesses with no live proof](#harnesses-with-no-live-proof).

| Harness | Native file | Contents | Notes | Live |
| --- | --- | --- | --- | --- |
| agy | `--output-format=stream-json` lines | full | A tool step names no call id: `call_id` is `step-<index>`. A tool with no running step in the stream has a `tool_result` and no `tool_call`. Usage is in the final `result` line. | no |
| aider | The terminal transcript | final-only | Aider has no event stream. Each transcript line is an `output` event; the answer is one `message` written at the end, read from the run's chat history. | 2026-12-24 |
| claude | `--output-format stream-json --verbose` lines | full | A frame with another session id (a subagent's) is read like any other. Hook frames and rate-limit frames are `other`. | 2026-12-24 |
| cline | `--json` lines | full | Text arrives in pieces (`delta`); the whole answer is the `message` of the last line. | 2026-12-24 |
| codex | `exec --json` lines | full | A command, a file change, an MCP call and a web search are tools: `item.started` is the call and `item.completed` the result. Codex prints a configuration warning as an item of type `error`, so it is an `error` event. | no |
| copilot | `--output-format json` lines | full | With `--result-json` on an unrestricted network, the run uses `--headless --stdio` and the native file holds its Content-Length JSON-RPC frames. Their session events are read like the lines; no live run has shown that carrier with this option. | 2026-12-24 (lines) |
| cursor | `--output-format stream-json` lines | full | The tool's name is the member of the line's payload that holds the call (`editToolCall`, `shellToolCall`); `input` is its `args` and `output` its `result`. `is_error` is true when the result has no `success` member (a refused write). Thinking lines are `other`. | 2026-12-24 |
| droid | `exec --output-format stream-json` lines | full | | 2026-12-24 |
| gemini | `--output-format stream-json` lines | full | Text arrives in pieces (`delta`). | 2026-12-24 |
| goose | `run --output-format stream-json` lines | full | Goose prints an answer in pieces, and each piece is one `message`. | 2026-12-24 |
| kimi | `--output-format stream-json` lines; for a prompt from a file, the JSON-RPC lines of `kimi acp` | full | Usage is not in Kimi's stream; it is in the run envelope. No live run has shown the `kimi acp` carrier with this option. | 2026-12-24 (stream-json) |
| opencode | `run --format json` lines | full | A tool's call and result arrive on one line, when the tool has finished. | 2026-12-24 |
| openhands | `--headless --json` lines, with status text between them | full | Usage is not in the stream; it is in the run envelope. | 2026-12-24 |
| pi | `--mode json` lines | full | | 2026-12-24 |
| qwen | `--output-format stream-json` lines | full | The legacy `qwen-coder` binary prints text; such a run reports `final-only`. | 2026-12-24 |
| zai | `--output-format stream-json --verbose` lines | full | The same reader as claude. | 2026-12-24 |

A run reports `final-only` in place of `full` when its stream held at least
one line that is not JSON (an `output` event) and no event of another type
than `output` and `message`: no tool call, tool result or usage. A stream
without a single line keeps the declared level.

### Harnesses with no live proof

On agy and codex the recorder is implemented and tested against recorded
lines, and no live run has shown a message, a tool call and a tool result in
its files yet: on 2026-12-24 both accounts were at their usage limits, and each
run wrote the two files and ended in the provider's refusal. `--events-out`
is refused there with exit code 64. Setting `CODEMUX_TRY_UNPROVEN=1` in
codemux's environment lets the launch through and prints a notice; that is how
the live run is made. `src/unproven-carriers.ts` lists the command for each.

## What the run reports

Every run with the option prints one line on standard error:

```
codemux: events written to <path> and <path>.native (full)
```

With `--result-json`, the envelope's `codemux` block has an `events` member:

| Field | Value |
| --- | --- |
| `path`, `native_path` | The two files, as absolute paths. |
| `contents` | `full`, `messages-only` or `final-only`, for this run. |
| `counts` | The normalized events written, by type. |
| `native_bytes` | The bytes of the native stream after redaction. This is the size of the native file, except with `write_error`: the count goes on after the failed write, and the file does not. |
| `write_error` | Present when a write failed (a full disk). The files end there; the run itself is not failed for it. |

## Redaction

Each line passes through codemux's secret redaction before it is written to
either file. A known secret is replaced by `[codemux: provider key removed]`.
The known secrets of a run are:

- the API key of the harness's provider override;
- the credential values in the query string of the override's base URL;
- the value of every variable of codemux's environment whose name is a
  secret name and whose value has at least eight characters. A secret name
  is one of the harnesses' own credential variables listed in
  `src/credential-env-names.ts` (including `CURSOR_AUTH_TOKEN` and the
  `CODEMUX_*_EXPERIMENT_TOKEN` relay tokens), or any name, in either case,
  that ends in `_TOKEN`, `_SECRET`, `_PASSWD`, `_PASSPHRASE`, `_API_KEY`,
  `_APIKEY`, `_ACCESS_KEY`, `_SECRET_KEY`, `_PRIVATE_KEY` or `PASSWORD`:
  `GH_TOKEN`, `HF_TOKEN`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`,
  `PGPASSWORD`. A name that ends in another word is not one
  (`GITHUB_TOKEN_FILE`, `AWS_ACCESS_KEY_ID`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS`).
  This rule only decides what is removed from output. Which variables a
  scrubbing sandbox must keep is decided by the narrower list of harness
  credentials;
- every secret of at least eight characters that codemux itself gives the
  child, on every harness and route, whether or not it is in codemux's own
  environment: each credential variable of the environment the child is
  started with (the saved login token a hermetic Cursor run receives as
  `CURSOR_AUTH_TOKEN`, an experiment relay's token), the override's key
  wherever the harness receives it (a variable, an argument, a settings
  file), the stand-in key of a provider meter that holds the real key, and
  the access token codemux copies into a private home for Claude, Gemini
  or Qwen. Each of these is registered at the one point in
  `src/run-secrets.ts` when codemux makes or reads it, and the redaction
  reads that list on every line, so a value registered after the files
  were opened is removed from everything written afterward.

The `--result-json` envelope of the run passes through the same redaction,
with the same secrets, on every harness and with or without `--events-out`
([results and usage](results-and-usage.md)). The registered secrets are also
removed from every line codemux itself writes to stderr (the harness's
captured stderr included) and from the event lines a `codemux session`
writes to stdout. That removal keeps state between writes, so a secret split
across two writes is removed as well. When a write ends with the start of a
registered secret, those last bytes wait for the next write, for at most
100 ms, and are written at exit at the latest. A secret whose two parts are
written more than 100 ms apart is not removed.

A login file that codemux links into a private home without reading it (a
Codex `auth.json`, a Kimi credential file) is not on the list: codemux does
not know its contents.

So the native file is the harness's output byte for byte, except where one of
these values stood. A secret codemux does not know is not removed: the content
of a file a tool read, a token the model printed, a key the harness loaded from
its own login store. Treat both files as sensitive as the run's working
directory.

## Path rules

- The directory of `<path>` must exist.
- Neither `<path>` nor `<path>.native` may exist. codemux creates both with
  `O_EXCL` and `O_NOFOLLOW`, so a file or a link planted at either name fails
  the launch.
- Under the sandbox (the default), the option requires the strict sandbox:
  `--sandbox-strict`, or `--sandbox-trust untrusted`, which implies it.
  Without it the launch is refused with exit 64, on every harness and on
  both platforms. The harness runs as the same user, so the file mode does
  not protect the files; only the sandbox's path rules do. The default
  sandbox allows every write it does not name: on macOS its profile starts
  from "allow default", and on Linux it binds the home directory read-write.
  Under it the harness could rewrite, truncate or replace the two files
  wherever they are.
- Under the strict sandbox, a path the sandboxed harness can write is
  refused: a path inside the working directory, inside the temporary
  directory, or inside a dot-directory of the home directory, where harnesses
  keep their state. Name a path outside these directories.
- Under the strict sandbox, the path is also checked against the writable grants of
  the launch's own sandbox command, once that command is built and before the
  harness starts: every `--allow` and `--allow-staged` path codemux passes to
  scode (a harness state directory outside the home's dot-directories, a
  login path, the Playwright socket directory, a strict runtime grant), a
  staged grant's `<path>.tmp.*` names, and the `-C` working directory of a
  read-write launch. A path inside one of them, or whose `.native` file is,
  is refused with exit 64 and the grant's path, and the two empty files
  codemux created are removed. Read-only grants (`--allow-ro`) do not count.
  The same check refuses a sandbox command that is not strict.
- With `--no-sandbox` nothing stops the harness from writing the files, and
  the path is accepted wherever it is.
- `--print-sandbox` creates no file.
