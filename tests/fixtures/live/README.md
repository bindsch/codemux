# Live session fixtures

Recorded in step 0 of the live-sessions implementation (2026-10-04/05) on
macOS 27.0. Each `.ndjson` file is a recording, NDJSON with one record per
exchange frame: `dir` is `in` (a line the probe wrote to the harness's
stdin), `out` (a line the harness wrote to stdout), `unparsable` (a
non-JSON stdout line), or `meta` (probe-side outcome: child exit code,
timeouts, resolved ids). The `.ts` files are executable fixtures, not
recordings — live-check endpoints and fake harnesses — and carry no such
records; their entries below say what each one is. Every `.ts` fixture is
imported by some test under `tests/`, except the entries marked
manual-only, which no test drives;
`tests/session-fake-headers.test.ts` enforces that split (and that every
fake's header lists the scenarios its switch implements). Five fakes are
split across a `*-parts/` subdirectory (entry plus scenario, wire, and
handler modules); the guards enumerate only the top-level `.ts` files, so
a parts module is a piece of its entry fixture, not a fixture itself.
`fake-copilot-session-parts/rpc.ts` models Copilot's framed RPC for
`fake-copilot-session.ts` and `fake-copilot-gemini-pi-run.ts`;
`fake-gemini-session-parts/acp.ts` is the Gemini ACP peer behind
`fake-gemini-session.ts`.

Claude-family frames were recorded with `claude` 2.1.280 through the zai
endpoint (the codemux `zai` adapter's endpoint, same binary and same
stream-json wire format; the endpoint only changes where tokens are billed).
Codex frames were recorded with `codex` 0.159.3 `app-server` under a
relocated `CODEX_HOME`. agy frames were recorded with the installed agy
build; its login had expired, so the only live frame is the auth-failure
result.

## Files

- `shutdown-linger.ts` — shared synthetic shutdown behavior for the Claude,
  Codex, and agy fixtures. `FAKE_SHUTDOWN_LINGER` selects a SIGTERM exit,
  a hold until SIGKILL, a SIGTERM handler exiting 143, or an independent
  exit 42/143 at EOF. `tests/session-shutdown-kill.test.ts` drives it through
  those persistent fixtures, including the ZAI path.
- `zai-session-a.ndjson` — four-turn exchange: two plain turns, a turn with
  a Bash call, a mid-turn user message (line 34) that the harness folded
  into the ACTIVE turn — echoed with `isReplay: true` after the tool
  result (line 59) and answered in that turn's own result (line 74,
  `"two-b\n\nprobe-permission-ok"`, `num_turns: 2`, `result_index: 2`;
  the next result, line 82, is the interrupted counting turn) — and an
  interrupt control round-trip (lines 78-84) ending in a result with
  `subtype:"error_during_execution"`, `is_error:true`, exit code 1. Also
  shows `system/init` arriving once PER TURN (lines 6, 18, 30, 76) with the
  same `session_id`, and `system/hook_started`/`hook_response` frames from
  user-settings hooks.
- `zai-permission.ndjson` — `touch /tmp/...` under
  `--permission-mode default`: NO `can_use_tool` request is emitted; the
  write outside the allowed working directories is auto-DENIED and surfaces
  as `system/permission_denied`. Documents the auto-deny path.
- `zai-permission2.ndjson` — `sw_vers -productVersion`: same auto-deny
  outcome, confirming it is policy, not path-specific.
- `zai-permission3.ndjson` — the working permission round-trip with
  `--permission-prompt-tool stdio`: a `control_request` with
  `request.subtype:"can_use_tool"` carrying `tool_name`, `input`,
  `permission_suggestions`, `decision_reason`; answered on stdin with a
  `control_response` (`behavior:"allow"`, `updatedInput`); the harness then
  echoes the accepted `control_response` back on stdout and proceeds.
- `zai-resume.ndjson` — `--resume <uuid>` reports the SAME `session_id` in
  its init frame (no `resume` field distinguishes it).
- `codex-app-server.ndjson` — full `initialize` →
  `notifications/initialized` → `thread/start` (explicit
  `sandbox:"danger-full-access"`, `approvalPolicy:"never"` accepted) → two
  `turn/start`/`turn/completed` cycles. Confirms: responses omit `jsonrpc`;
  `thread/started` params carry the thread object (`params.thread.id`); the
  `thread/start` RESULT also carries it; item types are
  userMessage/agentMessage, and text deltas ride a separate
  `item/agentMessage/delta` notification that carries no item;
  `turn/completed` params carry no usage;
  usage arrives only via `thread/tokenUsage/updated` with `total`
  (cumulative) and `last` (per-turn delta); plus the ambient notification
  stream (`remoteControl/status/changed`, `account/*`, `mcpServer/*`).
  **Correction (2026-11-14):** the captured client notification used the MCP
  spelling. The app-server schema requires `initialized`; the current
  builders and fake use that spelling. The historical capture stays intact.
- `agy-session.ndjson` — the auth-failure result frame. Envelope key is
  `event` (not `type`): `{"event":"result","result":{conversation_id,
  status, response, error, duration_seconds, num_turns, usage}}`. The
  full-exchange probe was NOT run: agy's login is expired and re-login is
  interactive. The `in` line is the frame codemux sends, keyed by `event`
  as the headless docs specify (`{"event":"user","message":{"content":
  [{"type":"text","text":...}]}}`); agy 1.4.12 answers a `type`-keyed frame
  with an ERROR result (live gate, 2026-11-02).
- `opencode-session.ndjson` — recorded 2026-10-07 with `opencode` 1.18.18
  through the provider override against the local vLLM gateway
  (`clawvm-qwen32b-coder`): a three-turn exchange whose first turn plants
  a codename and whose third recalls it (`zephyr-mango-42`), proving the
  native session store carries state across the per-turn `run` processes
  under an override. Shows the deferred identity (`session_started`
  after the first turn's output names the `ses_…` id) and the wire model
  in `session_started.model` (`codemux/clawvm-qwen32b-coder`). No
  `step_finish` line arrived in this recording (the gateway-backed run
  produced only `step_start` raws), so every `turn_completed` and
  `session_ended` carries all-null usage — the driver folds `step_finish`
  into `turn_completed.usage`, so had any arrived the fields would be
  non-null (review D1, 2.2; review D2 fixed the fold's wire level — the
  tokens and cost ride inside the line's `part`, so a real line parses).
- `aider-session.ndjson` — recorded 2026-10-07 with `aider` 0.86.2
  through the same override: the same plant/recall shape across three
  turn-per-process exchanges over the chat history file. Shows the
  announce-before-input identity (a codemux UUID), aider's transcript
  lines as tier-1 `unknown` passthrough, and the all-null usage (aider
  reports none headlessly).
- `kimi-session.ndjson` — recorded 2026-10-10 with `kimi` 0.31.1 through
  the operator's own login (no override): the same plant/recall shape
  (`juniper-compass-86`) across three turn-per-process exchanges over
  kimi's own session store. Shows the deferred identity
  (`session_started` only after turn 1's closing `session.resume_hint`
  names the `session_<uuid>` id), the hint's tier-1 raw passthrough after
  every turn, and the all-null usage (kimi's stream-json wire carries
  none). Recorded `--no-sandbox --auto high` with a relocated HOME for
  the registry: this host's scode 0.5.0 refuses to apply a profile under
  any other HOME (sandbox_apply EPERM, exit 71) while the real HOME's
  registry path is TCC-denied, so the sandboxed shape was not reachable;
  the scode-boundary wiring is covered by the fake-scode tests instead.
- `fake-agy-session.ts` — not a recording but a fake harness (2026-10-07,
  the live-sessions item): a scenario-driven fake of the agy stream-json
  harness built from the shapes the step-0 fixture (agy-session.ndjson)
  and the 1.2.14 help text pin. No init frame — a fresh agy session
  names its conversation only in the first result envelope, the identity
  model the driver implements; the scenario list (authfail, wrongid,
  noevent, …) and the recording protocol are documented in the script's
  own header.
- `fake-aider-parity-observe.ts` — not a recording but an observation
  helper the synthetic aider process runs: it appends the argv, the
  model-settings file, and the approval variables to `parity.jsonl` under
  `$FAKE_STATE_DIR`. `tests/session-cli-aider-parity.test.ts` reads it.
- `fake-aider-run.ts` — not a recording but a fake harness (2026-10-08,
  the aider sessions item): a scenario-driven fake of headless aider,
  the per-turn process behind the aider session driver, built from the
  shapes the adapter pins (0.86.2: the prompt in the `--message-file` file, the
  canned "n" negatives on stdin, a human transcript on stdout, the
  Markdown chat history file as the one machine-usable record). The
  history writes are the fixture's own rendering of io.py's, never an
  import of codemux's builder, so the two stay independent witnesses of
  the pinned source.
- `fake-anthropic-messages.ts` — manual-only: imported by no test (the
  inventory test in `tests/session-fake-headers.test.ts` pins that fact
  to this entry). Not a recording but a live-check
  fixture (2026-10-10, the claude model-catalog alignment): a logging
  fake Messages endpoint for driving `codemux run`/`session -a claude`
  under the provider override. Canned mode answers `POST /v1/messages`
  itself (plain JSON or SSE as requested) with a plant/recall protocol
  read out of the replayed history; `FAKE_UPSTREAM=<url>` mode forwards
  every request verbatim and relays the upstream's answer back, so the
  request log (`messages.jsonl` under `$FAKE_STATE_DIR`) names the
  model, path, and credential presence of every request that left the
  client while the real endpoint's own answers — its rejections included
  — come through untouched. Credentials are logged as a boolean only.
- `fake-claude-session.ts` — not a recording but a fake harness
  (2026-10-07, the live-sessions item): a scenario-driven fake of the
  claude-family stream-json harness built from the shapes the step-0
  fixtures pin (NDJSON user and control frames on stdin, stream-json on
  stdout). Its scenarios carry the whole control surface — tool calls,
  `can_use_tool` round-trips and their failure shapes, interrupts
  refused, ignored, or racing the turn's own end — and are documented in
  the script's own header. Since the 2.0.0 file-size split the scenario
  bodies, the wire writer, and the control handlers live in
  `fake-claude-session-parts/`; the entry keeps the header, the scenario
  switch, and the process lifecycle.
- `fake-cline-acp.ts` — not a recording but a fake harness: Cline
  cli-v3.0.74's ACP and history wire. Every call appends its argv and
  storage variables to `calls.jsonl`; a "Configuration test." prompt
  answers with the planted code words its discovery roots expose.
  `tests/session-cli-cline.test.ts`,
  `tests/session-cli-cline-harness-home.test.ts`, and
  `tests/hermetic-session-canary-cline.test.ts` drive it.
- `fake-cline-parity.ts` — not a recording but a fake harness: Cline
  cli-v3.0.74's headless NDJSON run, which also checks the tools-none
  settings codemux writes. `tests/cline-run-parity.test.ts` and
  `tests/cline-tools.test.ts` drive it.
- `fake-codemux-session.ts` — not a recording but a fake of the codemux
  session CLI itself, for the hermetic session canary: it speaks
  `codemux-live-session/1`, reports a per-session private home, and
  answers with the planted code word only in plain mode.
  `tests/hermetic-session-canary.test.ts`,
  `tests/hermetic-session-canary-home.test.ts`,
  `tests/check-session.test.ts`,
  `tests/check-session-probe-timeout.test.ts`, and
  `tests/check-session-probe-allowance.test.ts` drive it.
- `fake-codex-app-server.ts` — not a recording but a fake harness
  (2026-10-07, the live-sessions item): a scenario-driven fake of the
  codex app-server built from the shapes the step-0 fixture pins
  (codex-app-server.ndjson, 0.159.3): JSON-RPC 2.0 NDJSON on both stdio
  ends, requests carrying `jsonrpc` and responses omitting it exactly as
  recorded. Its scenarios cover steers, interrupts, approvals under
  string and numeric ids, and the late/straggler usage deliveries; the
  list is documented in the script's own header. Since the 2.0.0
  file-size split the scenario bodies, the wire writers and shared
  state, the item/approval emitters, and the request handlers live in
  `fake-codex-app-server-parts/`; the entry keeps the header, the
  scenario switch, and the process lifecycle.
- `fake-copilot-gemini-pi-run.ts` — not a recording but a fake harness
  for headless copilot, gemini, and pi runs (copilot's `--result-json`
  run rides the framed RPC in `fake-copilot-session-parts/rpc.ts`).
  `tests/copilot-gemini-pi-run-launch.test.ts` drives it.
- `fake-copilot-session.ts` — not a recording but a fake harness: the
  per-turn headless copilot process behind the copilot session driver
  (copilot 1.0.103 JSONL). `tests/helpers/session-turn-launch.ts` puts it
  on the fake PATH; `tests/copilot-rpc-fixture.test.ts` drives its RPC
  part directly.
- `fake-cursor-session.ts` — not a recording but a fake harness
  (2026-11-09, the cursor result-JSON item): a scenario-driven fake of
  headless cursor-agent, the per-turn process behind the cursor session
  driver. `tests/helpers/session-turn-launch.ts` puts it on the fake
  PATH as `cursor-agent`; `tests/session-cli-turn-launch.test.ts` (the
  cursor turn tests) and `tests/session-harness-home-cli-turns.test.ts`
  drive the real driver against it, and the session module's unit tests
  (`tests/cursor-session.test.ts`) pin the same wire against the same
  bundle source.
- `fake-droid-session.ts` — not a recording but a fake harness
  (2026-11-09, the droid result-JSON item): a scenario-driven fake of
  `droid exec --output-format stream-json`, the per-turn process behind the
  droid session driver. `tests/helpers/session-turn-launch.ts` puts it on
  the fake PATH; `tests/session-cli-turn-launch.test.ts` (fresh, resume,
  and final in one private home), `tests/session-harness-home-cli-turns.test.ts`,
  and `tests/turn-session-abort-home.test.ts` drive the real driver
  against it, and `tests/droid-session.test.ts` pins the module's wire.
- `fake-exit-on-eof.ts` — not a harness: a session child that prints
  `READY` and exits 0 at stdin EOF, the shape of an orderly shutdown.
  `tests/session-late-child-eof.test.ts` drives it.
- `fake-gemini-session.ts` — not a recording but a fake harness: the
  per-turn headless gemini process behind the gemini session driver
  (gemini 0.60.0 stream-json), with its ACP peer in
  `fake-gemini-session-parts/acp.ts`.
  `tests/helpers/session-turn-launch.ts` puts it on the fake PATH;
  `tests/gemini-acp-process.test.ts` drives the ACP peer.
- `fake-goose-session.ts` — not a recording but a fake harness: the
  per-turn headless goose process behind the goose session driver
  (goose 1.50.1, progress lines around one final JSON object).
  `tests/helpers/session-turn-launch.ts` puts it on the fake PATH.
- `fake-hermetic-check.ts` — not a recording but a synthetic
  instruction-discovery harness, one arm per agent, answering the canary
  marker when the modeled instruction file is reachable.
  `tests/check-hermetic-plan.test.ts` drives it.
- `fake-hold-then-exit.ts` — not a harness: a session child that holds
  SIGTERM for `FAKE_HOLD_MS` and then exits 0, the shape of a harness
  inside its shutdown grace. The stop-escalation tests and the agy and
  codex e2e helpers drive it.
- `fake-kimi-run.ts` — not a recording but a fake harness (2026-10-10,
  the kimi sessions item): a scenario-driven fake of headless kimi
  (`--prompt … --output-format stream-json`) built from the line shapes
  the installed 0.31.1 binary's writer prints, so the e2e suite can
  drive the real session driver against every wire tier, the deferred
  session id, and the exit-code verdicts without the provider. Its
  scenario list and recording protocol are documented in the script's
  own header; it records what it received (argv, prompts, override env
  presence) as JSONL under `$FAKE_STATE_DIR`. The 2.0.0 permission-tools
  scenario's body (the config.toml deny rules) lives in
  `fake-kimi-run-parts/`, a piece of this entry fixture.
- `fake-opencode-experiment.ts` — not a process but a data module: the
  synthetic OpenCode experiment payloads (tool definitions, calls, and
  provider request shapes) that `tests/opencode-experiment-content.test.ts`
  and `tests/opencode-experiment-run.test.ts` import.
- `fake-opencode-launch.ts` — not a recording but a fake harness for
  headless opencode launches that records argv, stdin, environment, and
  config per call. `tests/helpers/opencode-launch.ts` drives it.
- `fake-opencode-run.ts` — not a recording but a fake harness
  (2026-10-08, the opencode sessions item): a scenario-driven fake of
  `opencode run --format json`, the per-turn process behind the opencode
  session driver, built from the shapes the installed 1.18.18 binary's
  run command prints (opencode-session.ts pins them). The prompt is the
  whole stdin read to EOF; a fresh session mints its id in its first
  line, the driver's deferred-identity model. The scenario list and the
  `FAKE_SIGTERM_PERSIST` drain modes are documented in the script's own
  header.
- `fake-openhands-caller-session.ts` — not a recording but a fake
  harness: the OpenHands headless CLI under a caller-owned
  `--harness-home`, reading only the supplied fixture roots.
  `tests/session-harness-home-openhands-cli.test.ts` drives it.
- `fake-pi-session.ts` — not a recording but a fake harness
  (2026-11-09, the pi result-JSON item): a scenario-driven fake of
  headless pi `--mode json` and its RPC mode, the wires behind the pi
  session driver. `tests/helpers/session-turn-launch.ts` puts it on the
  fake PATH; `tests/session-cli-turn-launch.test.ts`,
  `tests/session-harness-home-cli-turns.test.ts`,
  `tests/pi-gemini-copilot-session-lifecycle.test.ts`,
  `tests/pi-gemini-copilot-session-preview.test.ts`,
  `tests/turn-session-preview-fidelity.test.ts`, and
  `tests/turn-session-abort-home.test.ts` drive the real driver against
  it; `tests/pi-rpc-process.test.ts` drives the RPC process directly, and
  `tests/pi-session.test.ts` pins the module's wire.
- `fake-qwen-experiment.ts` — not a process but a data module: the
  synthetic Qwen experiment wire (session id, prompt, tool definition,
  and native events) that `tests/qwen-experiment-run.test.ts` imports.
- `fake-qwen-session.ts` — not a recording but a fake harness
  (2026-11-09, the qwen result-JSON item): a scenario-driven fake of
  headless qwen `--output-format json`, the one-line message array the
  qwen session driver parses, reproducing the binary's own flag-refusal
  texts byte for byte. `tests/helpers/session-turn-launch.ts` puts it on
  the fake PATH; `tests/session-cli-turn-launch.test.ts` (the qwen turn
  tests) and `tests/session-harness-home-cli-turns.test.ts` drive the
  real driver against it, and `tests/qwen-session.test.ts` pins the
  module's wire.

## Sanitization

Applied by `scratch/probes/sanitize.ts` (kept alongside the probe drivers):
the checkout the probes ran in is replaced with `/Users/example/project`,
both as a path and as claude's dash-encoded project slug
(`-Users-example-project`, carried in each zai init frame's
`memory_paths`), the operator's home path with `/Users/example`, the
hostname with `example-host.local`, the harness installation id with a
zero uuid,
and the probe driver's own `ts` stamp on each record is dropped, and a
scan asserts the endpoint API key does not appear. Timestamps carried
inside the harness frames themselves survive — codex
`emittedAtMs`/`startedAtMs` fields and the `timestamp` on zai user and
assistant frames (zai result frames carry none) are left as recorded. Session ids, request ids, and usage numbers are left
as recorded — they are already opaque and the tests need realistic
shapes.

`tests/session-fixtures-privacy.test.ts` enforces the identity half of
this: it reads the home directory, username, and checkout paths of the
machine running the suite and fails on any spelling of them in this
directory (review live19 — the project slug had survived the home
replacement and disclosed the username and the repository path).
