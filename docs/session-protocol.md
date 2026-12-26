---
read_when: Implementing or debugging a codemux session JSONL client.
---

# Session protocol

This specifies `codemux-live-session/1`. See
[sessions](sessions.md) for commands, capability availability, and resume.
The implementation is [protocol.ts](../src/session/protocol.ts), the
[drivers](architecture.md#sessions), and [process.ts](../src/session/process.ts).

## Framing and acknowledgments

Each stdin message is one UTF-8 JSON object followed by LF. CRLF is accepted;
the trailing CR is removed. Blank or whitespace-only lines are skipped and
consume no input sequence number. A final nonempty line at EOF is processed.
Invalid UTF-8, oversized lines, invalid JSON, arrays, and scalar JSON receive
`input_rejected` with `reason: "malformed"`. An oversized physical line is
discarded through its newline before reading resumes.

Codemux assigns `input_seq` starting at 1 to each processed nonblank line.
It answers once with `input_accepted` or `input_rejected`. An acknowledgment
means acceptance by codemux, not completion by the model. Codex may park
input until its handshake completes or queue an accepted user message.
During shutdown draining, new lines are rejected `shutting_down`. Nothing
is emitted after `session_ended`. Delivery guarantees end when the caller
stops reading or stdout fails; even acknowledgments can be lost then. Once a
pending-event bound breaches, ordinary events are refused for the rest of the
session; only the terminal events the end path needs (the crash notices and
`session_ended`) are still delivered, so the stream never resumes a
normal-looking continuation after the gap it acknowledged.

Input objects reject unknown keys. Optional means omitted, not `null`.
Validation depends on capability and lifecycle state, so a disabled
operation can return `unsupported` before its fields are inspected.

## Input schema

| `type` | Required fields | Optional fields | Meaning |
|---|---|---|---|
| `user` | `text: string` | `author: string` | Open a turn, or follow `user_during_turn` while busy |
| `steer` | `text: string` | `author: string` | Adjust an active turn: inside the turn on Codex, by interrupt and a next turn elsewhere ([sessions](sessions.md#steer)) |
| `interrupt` | none | `reason: string` | Interrupt the active turn; supported idle interrupt is an acknowledged no-op |
| `permission_decision` | `request_id: string`, `decision: "allow" \| "deny"` | `updated_input: object`, `message: string` (deny only) | Resolve one pending request within the launch ceiling |
| `permission_response` | Same as `permission_decision` | Same as `permission_decision` | Alias with the same validation and autonomy ceiling |
| `shutdown` | none | none | End the session with the configured grace period |

The parser normalizes `permission_response` to `permission_decision` before
driver dispatch. Both spellings resolve the same pending request.

`text` may be empty, cannot contain NUL, and is at most 16 MiB of UTF-8.
Parsing accepts empty text; Claude, ZAI, and Agy reject an empty harness-bound
prompt as `unsupported` before acknowledging or opening a turn, as the shared
turn driver already does. An enabled author prefix counts as prompt text.
The whole input line is at most 17 MiB, measured on the delivered payload:
the carriage return of a CRLF-terminated line is stripped before delivery
and does not count against the cap. Transport wrapping and escaping can
make a smaller text undeliverable and produce `text_too_long`. Gemini and
Cline ACP frames have a 1 MiB limit; Copilot RPC bodies have a 16 MiB limit.
Pi RPC prompts must fit the 17 MiB harness write limit after JSON escaping.
Aider, Goose, Kimi, and OpenHands impose a stricter 32 KiB limit on
harness-bound text, including the author prefix. Aider and OpenHands use
private prompt files; Goose and Kimi use argv in sessions. A Goose or
OpenHands turn that runs over ACP (`--auto low`,
[sessions](sessions.md#permissions-and-attribution)) is bounded by the
1 MiB ACP frame instead.

An author has 1–64 Unicode code points. It cannot contain `[` or `]`, an
unpaired surrogate, or characters in Unicode categories Cc, Cf, Zl, or Zp
(controls, format characters, line and paragraph separators). An interrupt
reason has at most 4096 UTF-16 code units and no NUL. A native Codex string
request ID has 1–128 UTF-16 code units and no NUL; its `request_id` is the
JSON spelling and may be longer (up to 770 code units).
Claude and Z.AI request IDs are raw strings of 1–770 UTF-16 code units
with no NUL. `updated_input` must be a non-null JSON
object, not an array. It substitutes Claude/ZAI tool arguments and is
checked against the ceiling; Codex rejects it as `unsupported`.

A denial `message` has 1–2000 UTF-16 code units, no NUL, and no control
characters other than newline. It is valid only with `decision: "deny"`:
with `allow`, or outside those rules, the line is rejected `malformed`.
Claude/ZAI send it to the harness as the rejection text the model sees.
Codex rejects it as `unsupported`, since its decline carries no text. When
no message is given, every deny codemux sends — a caller deny, the session
permission policy, the autonomy ceiling, the permission and turn timeouts,
supersession, and shutdown — uses the text Claude Code itself gives the
model when the user rejects a prompt (it begins "The user doesn't want to
proceed with this tool use."), so the agent reads the denial as its own
harness's answer, never as an outside wrapper's.

```json
{"type":"user","text":"Explain the failing assertion.","author":"reviewer"}
{"type":"steer","text":"Focus on the parser."}
{"type":"interrupt","reason":"Change of task"}
{"type":"permission_decision","request_id":"request-1","decision":"deny"}
{"type":"shutdown"}
```

These illustrate individual message shapes, not a sequence to send at once.
Copy a real request ID from `permission_request` before answering it.

### Rejection reasons

| Reason | Meaning |
|---|---|
| `malformed` | Invalid framing/JSON/object shape, extra key, or invalid field type/value |
| `unknown_type` | Unrecognized string `type` |
| `invalid_author` | Author fails its type, character, or length rules |
| `text_too_long` | Text, argv text, or serialized harness frame exceeds its bound |
| `text_nul` | Text contains NUL |
| `reason_too_long` | Interrupt reason exceeds 4096 code units |
| `unsupported` | Capability, decision payload, or command-shaped prompt is not supported |
| `busy` | The queue of user input held for the next turn is full |
| `no_active_turn` | Steer has no active turn |
| `unknown_request` | Permission ID is unknown, expired, or already resolved |
| `autonomy_escalation` | An allow decision exceeds the launch ceiling; harness receives deny |
| `shutting_down` | The session is ending or delivery failed while ending |

## Output envelope

Every stdout line is one JSON object. The first five keys are serialized in
this order; event-specific fields follow. Clients should parse keys rather
than depend on order.

| Key | Type | Contract |
|---|---|---|
| `seq` | positive integer | Starts at 1; increases for each generated event in this invocation; delivery failure can create observed gaps |
| `ts` | string | UTC ISO 8601 timestamp; not a monotonic clock |
| `session_id` | string | Stable adopted ID; may be empty before a harness supplies one or on an early failure |
| `type` | string | Event name below |
| `raw` | string or null | Original mirrored harness line without LF, or null for codemux-originated events |

One harness line can produce several events sharing `raw`. JSON key order,
duplicate keys, and spacing inside `raw` are preserved. Aider extracted
assistant text has `raw: null`. Synthetic turn completions also have null
raw. Treat session IDs and turn IDs as opaque; counters and local turn IDs
restart in a resumed invocation.

ACP events preserve the complete JSON-RPC line, including its method and
session envelope. A Kimi or OpenCode turn that runs over ACP is the
exception: codemux renders it in the harness's print wire for the driver,
and the `raw` of its events is the rendered line. Its `permission_request`
still carries the ACP frame. `tool_call.input` is the native object when available;
missing, null, array, or scalar inputs become `{}`. The original value
remains in `raw`, including incomplete tool arguments from streaming updates.

## Output event fields

Fields below are additional to the envelope. Unless marked optional, every
field is present. `JSON` means any JSON value, including null. Strings have
no extra length guarantee beyond the framing and queue bounds below.

| `type` | Fields |
|---|---|
| `session_started` | `agent: string`; `model: string \| null`; `model_served: string \| null`; `model_served_source: "provider" \| "harness" \| null`; `model_alias: string \| null`; `autonomy: "read-only" \| "low" \| "medium" \| "high"`; `cwd: string`; `cwd_rebound_from: string \| null` — the recorded directory a `--rebind-cwd` resume moved the session from, null on every other session; `sandboxed: boolean`; `sandbox_trust: "trusted" \| "standard" \| "untrusted"`; `capabilities: object` below; `protocol: "codemux-live-session/1"`; `private_home: string \| null` — always present, never omitted: the caller-owned `--harness-home` directory, or the hermetic session's private home directory named by its settled session-keyed path (the spelling a `--resume` reopens), which for an agent that mints its session id later is not yet the live run-shaped directory the child writes while the session runs; null without either home, including an agent whose hermetic mode keeps no session-keyed home (qwen). Agy additionally emits `hermetic: boolean` on this event |
| `input_accepted` | `input_seq: positive integer` |
| `input_rejected` | `input_seq: positive integer`; `reason: string` from the rejection table; optional `message: string` — the denial text sent to the harness, present on `autonomy_escalation` |
| `user_message` | `input_seq: positive integer`; `text: string`; optional `author: string`; optional `turn_id: string` |
| `turn_started` | `turn_id: string` |
| `warning` | `message: string`; `raw: null` — a codemux diagnostic, including the signal used to stop an idle child after requested shutdown |
| `assistant_delta` | `delta: string`; `turn_id: string \| null` |
| `assistant_message` | `text: string`; `turn_id: string \| null` |
| `tool_call` | `call_id: string`; `name: string`; `input: object` |
| `tool_result` | `call_id: string`; `output: JSON`; `is_error: boolean` |
| `file_change` | `path: string`; `action: "add" \| "edit" \| "delete"`; optional `derived: true` |
| `usage` | `turn_id: string \| null`; `usage: Usage` below |
| `permission_request` | `request_id: string`; `tool: string`; `input: object`; `options: ["allow", "deny"] \| ["deny"]` |
| `permission_resolved` | `request_id: string`; `resolution: "allow" \| "deny" \| "timeout" \| "superseded"`; optional `message: string` — the denial text sent to the harness, omitted when none was (an allow, or a Codex decline, whose wire answer carries no text) |
| `permission_denied` | `request_id: string`; `tool: string`; optional `message: string` — the denial text sent by Claude/ZAI or Copilot, omitted on a Codex, Gemini or Cline decline (Kimi, OpenCode, Goose, OpenHands, Pi, Qwen, Droid and Aider never emit this event: their deny sessions ask nothing); the `--permission-policy deny` record of a request answered immediately; it never joins the pending set, so a caller decision receives `unknown_request` and no `permission_resolved` follows |
| `turn_completed` | `turn_id: string \| null`; `finish: "end" \| "interrupted" \| "failed"`; optional `reason: string`; `usage: Usage`; `model_served: string \| null`; `model_served_source: "provider" \| "harness" \| null`; `model_alias: string \| null` |
| `unknown` | No additional fields; `raw` carries the unmapped line |
| `error` | `fatal: boolean`; `source: "codemux" \| "harness"`; `message: string` |
| `session_ended` | `reason: "shutdown" \| "stdin-close" \| "signal" \| "timeout" \| "crash" \| "harness_failed"`; `exit_code: integer`; `harness_exit: {code: integer \| null, signal: string \| null} \| null`; `shutdown_requested: boolean`; `usage: Usage`; `resumable: boolean` |

An asynchronous failure while delivering a prompt to the harness's stdin is a fatal codemux error, even if the initial write was accepted into a buffer. The session fails and stops the child. Pending prompt writes settle before process completion, with a one-second limit after child exit. Repeating decline input may stop quietly when the harness closes its input.

The process exit code is the `exit_code` `session_ended` reported, unless
the event's delivery failed (the sink rejected or stalled), which ends the
process nonzero instead: a signal or a failure that lands while the final
event is still being flushed no longer changes the exit code, because the
session had already ended and reported its verdict.

A `request_id` is the harness request's id as codemux presents it, and the
decision echoes it back verbatim. Claude and ZAI present the raw id string.
Codex presents the JSON-RPC id's JSON spelling: numeric ids as their digits
(`42`), string ids with their quotes (`"appr-1"`), so two Codex requests
whose ids differ only by JSON type never collide. A numeric id must be a
safe integer (review round 110): a number JSON serialization corrupts —
`1e400` folds to Infinity and back to `null`, an unsafe integer rounds,
`-0` renders as `0` — so such an id never joins the pending set; two
requests differing only by the corruption would have collided on one
answer. A `permission_request`
never carries an id a decision cannot answer (empty, over the request-id
bound, containing NUL, or an unsafe number): the same predicate guards both
sides, and a Claude/ZAI `can_use_tool` with such an id is answered by the
driver itself
with the control protocol's error response instead of joining the pending
set.

`model` is the requested/resolved selection, or null when none was selected;
it is not a guarantee of the model actually served. `model_served` on
`session_started` and `turn_completed` is that guarantee when the wire
names one: `model_served_source` says which side named it — `"provider"`
when the model's own wire named what served the turn (Claude and ZAI's
per-message model and usage keys, Codex's reroute notice), `"harness"`
when the harness named what it configured (Claude's init frame, Codex's
thread response) — and null with the model when no machine-readable
naming exists on the recorded wire (kimi's print wire, opencode's run
wire, agy's and aider's transcripts name none). A turn that ended without
a single model naming it reports null too. `model_alias` is the `-m`
value as typed when it resolved through `config.models`, else null; it
rides the same events and every call-ledger line. Session CLI launches
currently refuse sandboxed untrusted trust. The envelope retains the wider
trust enum used by the registry and drivers.

Tool and file events do not include `turn_id`. There is no permission
`summary` field: inspect `tool` and `input`. `user_message.turn_id` is omitted
until known, while assistant and usage turn IDs can explicitly be null.
`assistant_message` contains completed text blocks when the harness reports
them; it is not guaranteed to be exactly one message per turn. Never assume
a failed turn produced an assistant message.

### Capabilities

All nine fields are present:

| Field | Type |
|---|---|
| `live_input` | boolean |
| `user_during_turn` | `"inject" \| "queue" \| false` |
| `steer` | `true \| "interrupt" \| false` |
| `interrupt` | boolean |
| `permissions` | boolean: Claude, ZAI, Codex, Gemini, Cline, Copilot, Pi, Qwen, Kimi, OpenCode, Goose, OpenHands, Droid and Aider ask the caller |
| `deltas` | boolean |
| `file_changes` | `"native" \| "derived" \| false` |
| `usage_stream` | boolean |
| `resume` | boolean |

No shipped driver reports `inject`. Every agent reports `queue`: Codex
holds the line itself, and codemux holds it for the others
([sessions](sessions.md#supported-agents)). Codex reports `steer: true`
and the others `"interrupt"`: codemux interrupts the running turn and runs
the steer text as the next turn ([sessions](sessions.md#steer)). Only
Codex reports native file changes. The remaining values are listed in
[the agent matrix](sessions.md#supported-agents).

### Usage

`Usage` always has five fields, each `number | null`: `input_tokens`,
`output_tokens`, `cached_input_tokens`, `total_tokens`, and `cost_usd`.
It can carry one more, optional field: `cost_source: "harness-estimate"`,
a string, present only beside a non-null `cost_usd` that the harness
itself called its own estimate and not a charge the provider reported
(Goose `costSource: "estimated"`; see
[usage fields](results-and-usage.md#usage-fields)). The field appears on
the `usage` of `turn_completed`, and on `session_ended` when the closing
cost includes such a turn: a sum with one estimated part is an estimate.
It is absent otherwise, never null. Accept it when you validate a usage
object.
Null means unreported, never zero, with one exception: a Claude or Z.AI
turn that ends in an error result with zero token counts reports those
counts as null ([failed calls](results-and-usage.md#failed-calls-that-report-zeros)). Input excludes cache-served tokens;
cached input includes cache reads and writes. A derived total requires all
token parts; a known native total can remain available when the input/cache
split is unknown (for example, Gemini ACP).
An unknown or overflowing count is null: token counts are whole non-negative
safe integers, and a count past that range — or a fold whose sum would
leave it — reports null in the event and in the ledger's closing summary,
never a rounded number.
See [results and usage](results-and-usage.md) for normalization details.

`usage` events exist where `usage_stream` is true: Codex, Claude, ZAI, Pi,
Copilot, and OpenCode, and on a provider override eight more
([sessions](sessions.md#deltas-and-the-usage-stream)). Each is the usage of one notification (Codex) or one
model request (the others), not
an additional charge to add to `turn_completed.usage`. A late notification
for a closed turn has `turn_id: null` and updates the session aggregate.
The latest 1024 closed Codex turns remain recognized for late events.
`session_ended.usage` token counts aggregate this driver instance, including
after resume, not the entire stored conversation. Known component values
survive missing later values; derived `total_tokens` becomes null if a
contributing turn omits a component.

Claude/ZAI turn cost is null. Their session cost adopts the latest reported
harness-lifetime cost, which can include earlier invocations. Aider reports
output tokens and positive cost from local analytics; input, cache, and total
remain unknown. Kimi reports turn token deltas from its wire log; cost remains
null. Missing native measurements remain null. Do not add turn totals, usage events, and session
totals together.

## What a session asks at `low`

One rule holds for every harness with `permissions: true`:

> At `--auto low` the caller is asked before every tool call that writes,
> executes or reaches the network. A read inside the working directory is
> not asked.

A write is a file edit, creation or deletion. An execution is a shell
command or another process the tool starts, whatever the command does. A
network call is a web fetch, a web search, or a tool of an attached MCP
server. A read outside the working directory may be asked. `read-only`
grants nothing and asks nothing; `medium` and `high` allow by themselves
what their level names.

Each harness follows the rule through its own permission setting where it
has one. Where a harness asks about every call, codemux answers a read
inside the working directory itself, and no `permission_request` is
emitted for it. The table is `ASKING_RULE` in
[asking-rule.ts](../src/session/asking-rule.ts).

| Harness | What carries the rule | Runs unasked |
|---|---|---|
| Claude, Z.AI | `--permission-mode manual` with the stdio prompt tool and no allow rule | Read, Grep, Glob and LS inside the working directory, and the shell commands the harness itself classifies as read-only |
| Codex | Approval policy `on-request` in a read-only sandbox without network | Every command that fits the read-only sandbox (see below) |
| Gemini | `--approval-mode default` | Its reading tools |
| Cline | `--auto-approve false`; codemux answers a request of kind `read` or `search` that names at least one path, all inside the working directory | `read_files`, and a search that names its paths, inside the working directory. A request that names no path codemux recognizes (`path`, `paths`, `files[].path`) is asked |
| Copilot | `session.permissions.configure`: read requests approved, tool requests not, paths and URLs restricted | Reads inside the working directory |
| Pi | The `codemux-ask` extension asks before every tool but its reading tools | `read`, `grep`, `find`, `ls` |
| Qwen | `--approval-mode default` on the stream-json input wire | Its reading tools |
| Kimi | Manual mode of `kimi acp`, with ask rules for `Write`, `Edit`, `Bash`, `WebSearch`, `FetchURL` in the session's private home | `Read`, `Grep`, `Glob` and its other tools that change nothing |
| OpenCode | `OPENCODE_PERMISSION` asks for `edit`, `bash`, `webfetch`, `websearch` | `read`, `glob`, `grep`, `list` |
| Goose | `GOOSE_MODE=approve`; codemux answers `tree` inside the working directory | `tree` with a path inside the working directory (without a path it asks); Goose reads files through its shell tool, which asks |
| OpenHands | Always-ask mode; codemux answers a request whose pending actions are all reads inside the working directory or thoughts | `file_editor` `view`, `think` |
| Droid | Autonomy level `off` (Droid's normal mode) in `droid.initialize_session`, on the JSON-RPC wire | Its reading tools |
| Aider | Aider's own confirmations, read from its output; codemux answers `Add file to the chat?` inside the working directory | Adding a file inside the working directory to the chat; aider executes nothing in a session |

Two harnesses do not follow the rule in every session, and the parity
cell `session.permission-channel.same-asking-rule` is open for them:

- Kimi: a session without a private Kimi home (no `--hermetic`, no
  `--enable-playwright-mcp`, no strict sandbox) runs `Write` and `Edit` in
  a Git working directory, `WebSearch` and `FetchURL` unasked. The ask
  rules are settings of Kimi's `config.toml`, which codemux writes only in
  a home the session owns.
- Codex: a command that fits the read-only sandbox executes unasked. It
  can write nothing and reach no network, and a write, a patch or a
  network call asks. No live session has shown what Codex asks.

Antigravity and Cursor sessions have no proven permission channel and ask
nothing in a default launch
([sessions](sessions.md#permissions-and-attribution)).

## Ordering and lifecycle

A normal turn has `turn_started`, content/tool/permission events, then
`turn_completed`. `session_started` is not necessarily the first event:
some harnesses only reveal their identity after the first accepted prompt.
Clients must be able to send that prompt before seeing `session_started`.
`input_accepted` and `user_message` may therefore precede it. A queued
message is echoed on acceptance without a turn ID, and the turn it opens
later emits `turn_started` with no second `user_message`.

A successful turn must emit non-whitespace assistant text. If an otherwise
successful turn has no such `assistant_delta` or `assistant_message`,
codemux emits `turn_completed` with `finish: "failed"` and
`reason: "empty answer"`. Tool events alone do not count as an answer.
The shared rule applies to every session agent and has no opt-out;
interrupted and already failed turns keep their original completion.

A driver that defers `session_started` also defers the session's registry
record beside the stream. A session that ends with that record still
unwritten — the registry lock stayed busy until the end — ends as a crash: a
fatal `cannot record the session in the registry` error, `reason: "crash"`,
a nonzero summary exit, and `resumable: false`. A resumed session is the
exception: the resume claim wrote its record before the spawn, so a lock
that stays busy past the whole retry budget mid-session costs one stderr
notice, not the crash, and the session keeps running; a resumed session
whose record is still pending at the end ends cleanly and silently.

A successful derived Claude/ZAI file change follows its matching successful
tool result. Its raw line is the earlier tool-call line. A candidate whose
result never arrived is dropped when its turn completes, so no later turn's
reused or delayed call id can confirm it. Native Codex file
changes omit `derived`. Permissions are resolved once, including expiry and
supersession on completion, interrupt, or shutdown. Requests arriving during
the shutdown drain are denied immediately. On Claude/ZAI every deny — a
caller's, the policy's, the ceiling's, a timeout's, a supersede's, the end
path's — carries the same default rejection text unless the caller's
decision supplied `message`, so the model cannot tell which side refused.

Pending unacknowledged input is rejected when shutdown starts. Previously
accepted input that cannot run gets a nonfatal error rather than a second
acknowledgment. A driver may synthesize a failed/interrupted turn completion
if the harness closes without one, preserving available turn usage. An
OpenCode `error` event, and a Kimi roleless `{type:"error",message}` frame,
are nonfatal for the session but fail their turn even when the per-turn
process exits zero, the plain-run rule; the first error message is the
completion's `reason`, and the session continues with the next turn. A Kimi
error event that names no message fails the turn the same way, with a fixed
reason.

`session_ended` is last. `harness_exit` is the last observed child's raw
outcome, or null if no outcome was observed. An unexpected nonzero child exit or
signal forces `reason: "harness_failed"` and a nonzero summary exit.
On Codex 0.167.0 and later, a successful idle shutdown first requests
`thread/unsubscribe` and waits up to `--shutdown-grace` for its reply before
closing stdin. This avoids the observed 0.167.1 shutdown watchdog exit;
it does not excuse nonzero exits. Earlier or unknown versions keep EOF
shutdown. See the [binary, protocol, and live evidence](codex-shutdown.md).
When all turns have completed and the caller requests shutdown (including
EOF), a codemux-initiated SIGTERM/SIGKILL or its exit-143 wrapper instead
ends with `reason: "shutdown"`, `exit_code: 0`, and a preceding `warning`
naming the kill. `harness_exit` retains the raw outcome; resumability follows
the existing registry and private-home rules. A death with an open turn,
an independent nonzero exit, or another session failure is not excused.
An expected interrupted turn in Aider, OpenCode, or Kimi may retain its raw
signal while a later orderly session end reports success. `shutdown_requested` records stdin
close, shutdown input, or a signal to codemux. It does not excuse failure.
Absolute timeout is a failure; a first turn timeout can interrupt and leave
the session running. A second expiry on the same turn ends it. A second
signal to codemux while the first signal's end still runs SIGKILLs the
child tree at once, so the end lands with no additional event and the
summary exit stays the signal convention's.

## Unmapped and invalid harness output

For the strict JSON transports (Claude/ZAI, Codex, Agy, OpenCode, Kimi):

1. A valid unrecognized event is emitted as `unknown`; the stream continues.
2. A recognized lifecycle event that violates identity or turn grammar is
   mirrored as `unknown`, then a fatal harness `error` ends the session.
   One exception on Claude and Z.AI: a result whose `origin.kind` is
   `task-notification`, arriving while no turn is open, ends a turn the
   harness ran on its own after a background task finished. It is
   mirrored as `unknown`, its usage joins the session total, and the
   session continues.
3. Invalid JSON or UTF-8 is fatal. Diagnostics include an excerpt bounded
   to the first 4 KiB of offending bytes. Empty harness lines are skipped,
   including a line of one carriage return (the blank line of a CRLF wire);
   whitespace-only strict-JSON lines are invalid. An oversized harness
   line is fatal the moment an unterminated run passes the line bound —
   the session must not wait for a newline that may never arrive — and
   its reported byte count is the bytes seen at that crossing; the rest
   of the run is discarded through the newline without being counted.

Aider is different: its stdout is a human transcript, and every nonempty
line, including non-JSON, is forwarded as `unknown`. UTF-8 and size bounds
still apply. Permission-shaped requests that cannot be safely interpreted
are denied or answered with a protocol error, preserved raw, and reported
with a nonfatal error rather than killed solely for their shape. A Codex
approval offering no refusal choice also interrupts its turn.

## Resource limits and failure delivery

| Resource | Bound / consequence |
|---|---|
| Caller text | 16 MiB UTF-8; `text_too_long` |
| Caller line / harness write | 17 MiB; caller line overflow is `malformed`; undeliverable text is `text_too_long` |
| Aider/Goose/Kimi/OpenHands prompt text | 32 KiB including author prefix; `text_too_long` |
| Harness stdout line | 16 MiB; fatal overflow |
| Pending stdout events | 1024 ordinary events or 64 MiB; failure ends the session, and ordinary events stay refused after it |
| Unread harness stdin backlog | 64 MiB; refusal is fatal |
| Each Codex pre-handshake / user / steer hold | 256 lines or 32 MiB; queued user/steer overflow is `busy`; handshake overflow is fatal |
| Reserved terminal queue | 8 extra slots; at most 7 fatals, reserving one for the final event |
| Final stdout flush | 1 s floor plus 5 ms per queued event and 256 ms per queued MiB (terminal-lane bytes included), capped at 15 s, before abandoning delivery and exiting nonzero |

Accepted events are not silently truncated to fit. Terminal capacity does
not guarantee delivery to a broken or stalled reader. Keep draining stdout
while writing stdin, and always collect the process exit code. CLI exit
codes, including parser syntax errors versus session validation refusals,
are listed in [sessions](sessions.md#end-conditions-and-failures).
