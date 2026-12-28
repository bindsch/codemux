---
read_when: "Checking run envelopes, quotas, the ledger, or usage reporting."
---
# Results and usage

## Run results

Success requires an assistant answer. A banner or error transcript does
not qualify, even when the harness exits zero. Plain-output fallbacks keep
their raw diagnostic output but fail without a verified answer carrier;
this includes legacy `qwen-coder`. Aider uses a private temporary history
file on every run, extracts the answer after the exact prompt header, and
removes the file during cleanup. Its provider-error diagnostics fail the
run even when Aider itself exits zero.

`run` normally prints the reply on stdout and diagnostics on stderr. `--result-json` requests a structured result with harness-specific normalization. Every envelope carries the answer in the top-level field `result`, on all 16 harnesses. A harness whose own answer field has another name (`response` on agy and Gemini, `content` on Copilot and Goose, `reply` on Aider, Kimi, OpenCode and Pi, `text` on Cline, `llm_message` on OpenHands) keeps that field with the same value, and `result` follows it. Such an envelope holds the answer twice, so it reaches the capture bound at about half the answer size. Aider (`-a aider`) has no JSON output mode, so its envelope is built by codemux: `reply` is the answer read from the run's private chat history, never the terminal transcript, and `usage` holds the output tokens and cost Aider's analytics file reported. On a provider-override run the provider meter fills the input, cached and total counts from the responses it read; on Aider's own keys no meter runs and they are null. A run whose history holds no reply fails. Claude/Z.AI re-emit the stream-json result object with every original field, `result` replaced by the [complete answer](#complete-answer). Agy uses `--output-format=stream-json` on every run and normalizes the terminal result. Codex JSONL is reduced into a codemux-built envelope. Kimi selects `--output-format stream-json` on every run and builds an envelope from the parsed events and session wire log; plain runs unwrap the reply and wire-log usage off the same stream. OpenCode's `--format json` event stream — the same wire every plain run folds — becomes a codemux-built envelope carrying the folded reply and step usage; the raw event lines are never re-emitted, and stdout that never used the wire fails the run.

The envelope carries no secret codemux knows of for the run. After its last field is set, the envelope passes through the same redaction as the `--events-out` files, on all 16 harnesses: the provider override's API key and the credential values in the query string of its base URL (each when it has eight characters or more: a shorter one, such as `none` or `1234`, also occurs in ordinary text and in numbers, and is left in place), the value (eight characters or more) of every credential variable in codemux's environment, and every secret codemux itself gives the child (a login token such as a hermetic Cursor run's `CURSOR_AUTH_TOKEN`, a relay token, a meter's stand-in key) are replaced by `[codemux: provider key removed]`, in their plain, JSON-escaped and percent-encoded spellings. The envelope stays valid JSON. A secret codemux does not know (a token the model printed, a key the harness read from its own login store) is not removed, and without `--result-json` stdout is the harness's own output, unchanged. The list of known secrets is in [events out](events-out.md#redaction).

The codemux-owned block contains:

```json
{
  "agent": "codex",
  "model": "gpt-5.3-codex",
  "served_model": "gpt-5.3-codex",
  "model_alias": null,
  "labels": {
    "wf": "review",
    "step": "scan"
  },
  "usage": {
    "input_tokens": 200,
    "output_tokens": 50,
    "cached_input_tokens": 800,
    "total_tokens": 1050,
    "cost_usd": null,
    "cost_estimate_usd": 0.00119
  },
  "session_id": null,
  "recording": null,
  "failure_code": null,
  "final_message": "Done.",
  "truncated": false
}
```

It appears under `codemux` in the envelope. `codemux.recording` is the JSONL
path for every experiment run (Aider, Antigravity, Claude, Cline, Codex, Copilot,
Cursor, Droid, Gemini, Goose, Kimi, OpenCode, OpenHands, Pi, Qwen, and Z.AI), and null otherwise.
The recording includes raw evidence and normalized `turn`, `turn_usage`,
`turn_call`, and `tool_result_delivered` records; see [experiment MCP](experiment-mcp.md).
`turn` has `{message_id, t, usage, tool_calls}`; `usage` is an object or null.
`turn_usage` has exactly `{message_id, usage, t}` with a known usage object.
`turn_call` has exactly `{message_id, call_id, name, t}`. All share `run_id`,
`seq`, and `kind`; usage objects have `input`, `output`, `cache_read`, and `cache_write`.
Every turn in a complete recording has exactly one usage record.
Interrupted or timed-out recordings can omit usage records.
Claude, Z.AI, Codex, and Kimi skip final usage verification on timeout.
For Codex and Kimi, the runner's actual timeout state permits only missing final
usage; completed catalogs, results, and native call correlations are still
checked. Ordinary completed runs with missing usage fail with
`harness_log_missing`. The timeout exit remains 124.
Every call has a call record, including calls already listed in the
initial turn. Later streaming frames can add calls.
`codemux.failure_code` is `string | null`. It contains the experiment's
stable failure code, or null on success. Ordinary runs can also report codes
such as `harness-error`; a non-null code does not identify an experiment.
For experiments, the same code appears in the recording's `failure` and `run_end` records. Experiment
diagnostics use `codemux: experiment failure [<code>]: <message>` on stderr.
Codex model preflight refusals use this envelope too, with `recording: null`
and the applicable `model_required`, `model_unavailable`, or `code_mode` code.
The [failure code table](experiment-mcp.md#failure-codes) defines experiment codes.
`model` is adapter-specific: Qwen, Pi, Gemini, Goose, and Copilot retain the
selected model, or null when none was selected. Other adapters may prefer
the served model or report null for a multi-model result. Use `served_model`
for provider-reported model attribution.
`served_model` is the model the provider reported serving the run, and null
when the harness's wire exposes no provider-reported model: Claude and Z.AI
report it from their model usage key, Codex when a reroute notice names the
model (reported, but not enough to verify an override on an ordinary run).
Provider-reported run evidence is available from Claude, Z.AI, Copilot,
Gemini, Goose, Pi, Antigravity, Cursor, Codex, OpenCode, Aider, Cline, Droid, Kimi, OpenHands, and Qwen. Aider, Cline, Droid, Kimi, OpenHands, and Qwen
name no served model themselves, and report one only on a provider-override `run` or `check`, where
codemux's provider meter reads the model each response names; on their own login they report null.
Codex and OpenCode name no served model themselves either:
on `run` and `check` codemux's [provider meter](provider-overrides.md#provider-meter) sits in front of the
endpoint their own login uses and reads the model each response names; their sessions report null. Antigravity's wire names no model: codemux reads the provider's
response model from Antigravity's own conversation record after the run and warns on stderr when it is
not the model asked for. Cursor's stream names no model id either: codemux reads the model from the run's chat record after the run, the name Cursor's backend wrote on the assistant message's reasoning part, else, for a reply without one, the model its system message names, which leaves out the effort tier (`gpt-6-sol` for `gpt-6-sol-none`); a record that names several models reports null. Kimi's wire-log model is a requested alias, not served-model evidence, which is why it reports null on its own login.
`model_alias` is the `-m` value as typed when it resolved through
`config.models`, else null; an override-selected model resolves no alias.
The session protocol reports the same fact as `model_alias` beside
`model_served` (the model a session turn was actually served) and
`model_served_source` (`provider` when the wire names what served the turn,
`harness` when it names what it configured, null when neither appears) on
every `session_started` and `turn_completed` event — see
[session protocol](session-protocol.md).
Kimi's selected model includes `CODEMUX_KIMI_PROVIDER_MODEL` when `--model`
is omitted. A later experiment cleanup failure preserves an already
normalized model, including Z.AI's default `opus` selection, and a
deliberate null (several models served) survives it too rather than
resurfacing an earlier value. Codex normalizes its captured reply and reads `--output-last-message` before rollout verification, so a verification failure preserves that reply before private-home cleanup. Experiment failure diagnostics appear once on stderr.
Codex reroute events can identify the served model and produce a stderr note.

On Codex 0.166.0 or later, ordinary successful runs can also read native thread dollar usage through one bounded `account/usage/read` metadata request. The read uses the same pinned executable, environment, private home, and sandbox policy after the model run ends. Only `nativeUsageUsdMicros` is normalized into `cost_usd`; estimated dollars are ignored. Provider overrides, unavailable API-key/backend pricing, failed reads, and network-denied sandboxes leave cost null. This backend usage value is not a subscription invoice or an external provider price estimate. App-server turn-cost telemetry can report API-key/custom-provider priced costs and model identity, but the ordinary exec path does not yet collect that telemetry.
`codemux.labels` contains the run's labels, or null when none are supplied.
See [label syntax and environment defaults](cli.md#labels).
Unsupported structured-result adapters refuse `--result-json`; capability
support is listed in [harnesses](harnesses.md).
A claude or zai run may carry `--max-budget-usd <amount>`, a soft spend
threshold Claude Code compares against its own estimate; when that estimate
stops the run, the stop surfaces as Claude Code's own error result, and the
envelope path already fails a run whose envelope reports `is_error` — the
envelope is still emitted, with the codemux diagnostic on stderr.

On a provider-override run of a harness without a spend limit, codemux's
[provider meter](provider-overrides.md#provider-meter) keeps the limit. The
envelope then carries `codemux.budget` (`limit_usd`, `spent_usd`,
`cost_source: "provider-meter"`, `requests`), and a run the limit stopped
fails with exit 1 and `codemux.failure_code` `budget-limit`, or
`budget-unpriced` when a response could not be priced. The meter's token
limits fail a run with `context-cap` or `context-cap-exceeded`. On
Aider, Cline, Codex, Droid, Kimi, OpenCode, OpenHands, and Qwen, which name no
served model themselves, an override run's `codemux.served_model` is the
meter's reading.

#### The spend limit on Cursor

The spend is capped by codemux, because `cursor-agent` offers no option for it and its model requests are made by Cursor's
backend, so no meter can sit in front of them. On a `run` or `check`
codemux keeps `--max-budget-usd` from Cursor's own record of the run:

- After each model request Cursor's backend sends a conversation state
  that records the tokens the request used, and cursor-agent stores it in
  the run's chat record. Codemux reads that record every 250 ms.
- The record gives one count per request, the prompt and the reply
  together. During the run codemux prices the first request as a cache
  read, except your own prompt (one token per three bytes), which is
  priced as uncached input: Cursor serves its own system prompt and tool
  definitions from cache. Each later request is a cache read of the tokens
  the request before it used plus uncached input for the rest. The
  estimate is low where replies are long, because a reply's tokens are
  priced as input, and low on a first request Cursor did not serve from
  cache; the finished run's own counts then decide.
- When the estimate reaches the limit, codemux stops cursor-agent. The run
  fails with exit 1 and `codemux.failure_code` `budget-limit`. Cursor
  printed no result line, so the envelope is codemux's own: `is_error`
  true, the reason in `error`, and the `codemux` block with the token
  counts the estimate used.
- The limit is checked between model requests. The request that crosses it
  is already paid, and a request sent before the next reading is in flight
  when the run stops.
- A run that finishes is judged on its own counts instead: the result
  line's input, cached and output tokens at list prices. It fails with
  `budget-limit` when that sum reaches the limit.
- Prices are codemux's list prices for the provider model the Cursor id
  names: the id without Cursor's prefix, its effort tier and its thinking
  marker (`claude-opus-5-5-high` is priced as `claude-opus-5-5`,
  `gpt-6-sol-none` as `gpt-6-sol`). The model is the one the chat record
  names, else the requested one.
- A requested model without a list price is refused before the launch
  (exit 64): `composer-2.5`, the Grok ids, and every `-fast` id, which
  providers bill above the list price. A run without `--model` is not
  refused; if the model its record names has no list price, the run is
  stopped after its first request with `budget-unpriced`.
- The envelope carries `codemux.budget` with `limit_usd`, `spent_usd`,
  `cost_source` `price-table`, and `requests`.
- The figure is a list-price estimate, not Cursor's bill. Cursor charges
  its plan's rates, and cache reads and cache writes are one count on its
  wire, priced as cache reads.
- The TUI accepts the flag and reads the same chat records
  (`codemux tui -a cursor --max-budget-usd`). A session refuses it: no
  live session has reached its limit, so the carrier is on the unproven
  list (`src/unproven-carriers.ts`), and `CODEMUX_TRY_UNPROVEN=1` lets
  the launch through with a notice.

#### The spend limit on Antigravity's own login

The Antigravity CLI cannot cap spend itself, and no setting puts a meter in
front of its own login. On a `run` or `check` without a provider override, codemux keeps
`--max-budget-usd` from Antigravity's own record instead:

- Antigravity writes one row per model request into its conversation
  database while the run is in progress, with the token counts and the
  model the provider named. Codemux reads that record every 250 ms and
  prices the recorded requests at its list price for each request's model.
- When the sum reaches the limit, codemux stops Antigravity. The run fails
  with exit 1 and `codemux.failure_code` `budget-limit`. Antigravity printed
  no result, so the envelope is codemux's own: `status` `ERROR`, the reason
  in `error`, and the `codemux` block with the recorded token counts.
- The limit is checked between model requests. The request that crosses it
  is already paid, and a request Antigravity sent before the next reading
  is in flight when the run stops. A run that makes one request cannot be
  stopped early: it fails after that request when the request crossed the
  limit.
- A recorded model without a list price stops the run with
  `budget-unpriced`, because the limit cannot be kept over it. A run that
  answers while codemux could read no request record fails the same way.
- A record that exists and cannot be read stops the run with
  `budget-unpriced` once it has stayed unreadable for 3 seconds: it may
  hold any number of requests. This rule is the same for every limit kept
  from a harness's record: Kimi's wire logs (a log past 16 MiB included),
  Cursor's chat store, Antigravity's conversation record, and Claude
  Code's conversation records on a TUI launch.
- The envelope carries `codemux.budget` with `limit_usd`, `spent_usd`,
  `cost_source: "price-table"`, and `requests` (the requests that recorded
  token counts). The figure is a list-price estimate, not a bill: a
  subscription pays for these requests.
- Sessions, the TUI, and an `--experiment-mcp` run refuse the flag on this
  route.

Proven live on 2026-12-12 (Linux, Antigravity 1.5.29, own login, a prompt
that needs one tool call): with a limit of 0.01 the run stopped after its
first request, `spent_usd` 0.0154935, exit 1; with a limit of 5 both
requests ran, `spent_usd` 0.019554, exit 0.

Kimi Code on its own login keeps `--max-budget-usd` the same way, on `run`
and `check`, from the session's `wire.jsonl` logs
(`src/adapters/kimi-spend.ts`). On an OAuth login no meter can stand in
front of Kimi: Kimi 2.10.0 names the stored credential by its base URL, so
a changed base URL finds no credential.

- Kimi records one `usage.record` line per model request. codemux reads
  the logs four times a second and stops Kimi once the recorded requests
  reach the limit. The request that crosses the limit is already made, and
  one sent before the next reading is in flight when Kimi stops.
- The price is the operator's stated price
  (`CODEMUX_KIMI_PROVIDER_INPUT_USD_PER_MTOK` and
  `CODEMUX_KIMI_PROVIDER_OUTPUT_USD_PER_MTOK`, with the optional
  `CODEMUX_KIMI_PROVIDER_CACHED_INPUT_USD_PER_MTOK`), else codemux's price
  table for the model the record names. Kimi Code's subscription models
  have no list price, so without a stated price the flag is refused before
  the launch (exit 64). No override endpoint is needed for these variables.
- During the run every session that appears under the Kimi home counts,
  because Kimi's stream names its session only on the last line. Another
  Kimi process that starts a session there meanwhile counts too, so the
  limit errs toward stopping early. A finished run is judged on its own
  session.
- The envelope carries `codemux.budget` with `cost_source: "stated-price"`
  or `"price-table"`. The figure is an estimate at that price, not a bill.
- `codemux.served_model` on Kimi's own login is the model id Kimi's
  `turn.ended` record names for the run's requests, when one id served
  them all. It is the id Kimi sent each request with, not a field of the
  provider's response. A stopped run has no `turn.ended` record and reports
  null.
- Sessions, the TUI, an `--experiment-mcp` run, and a prompt past the argv
  bound (which runs over Kimi's ACP server) refuse the flag on this route.

Copilot CLI on a GitHub login has a carrier of the same kind, from the
`assistant.usage` events of its run (`src/adapters/copilot-spend.ts`). It
has no live run on a GitHub login yet, so `--max-budget-usd` is still
refused there unless codemux's own environment sets
`CODEMUX_TRY_UNPROVEN=1` (`src/unproven-carriers.ts` holds the proof
command).

- Copilot reports one `assistant.usage` event per model request, the main
  agent's and each subagent's, with the model id and the token counts.
  codemux prices each event as it arrives and stops Copilot once the sum
  reaches the limit. The request that crosses the limit is already made;
  codemux sends the model requests of this run itself and sends none after
  the stop.
- A run under a limit is the observed run that `--result-json` uses, also
  without `--result-json`, because Copilot's plain output leaves the usage
  events out. It needs a loopback endpoint, so `--sandbox-no-net`,
  `--sandbox-provider-net` and `--sandbox-trust untrusted` refuse the flag,
  and so does an `--experiment-mcp` run. Sessions and the TUI refuse it.
- The price is the operator's stated price
  (`CODEMUX_COPILOT_PROVIDER_INPUT_USD_PER_MTOK` and
  `CODEMUX_COPILOT_PROVIDER_OUTPUT_USD_PER_MTOK`, with the optional
  `CODEMUX_COPILOT_PROVIDER_CACHED_INPUT_USD_PER_MTOK`), else codemux's
  price table for the model the event names. Without a stated price and
  without a requested model that has a list price, the flag is refused
  before the launch (exit 64).
- The event's `copilotUsage.totalNanoAiu` is Copilot's own charge for the
  request, in billionths of an AI unit. The CLI states no dollar value for
  one unit, and a plan's included allowance makes it depend on the account,
  so the limit is counted from the tokens. The event's `cost` is a
  premium-request multiplier, not dollars. `spent_usd` is an estimate at
  the price above, not GitHub's bill.
- The limit fails closed with `failure_code: "budget-unpriced"`: on an
  event without the token counts or with every count zero (what Copilot
  reports when the provider's answer carried no usage), on a model without
  a price, and on a run that ends with more assistant messages than usage
  events.
- Shown on 2026-12-24 with Copilot 1.0.85 against a stand-in for the GitHub
  and Copilot APIs, with a placeholder token: a run within its limit, a
  two-request run, a run stopped after its first request, and an answer
  without usage. Not shown: any run on a real GitHub login, and what the
  event's `model` names when Copilot picks the model itself.
- On a GitHub login Copilot 1.0.85 hands its model listing
  (`GET <Copilot API>/models`) to the observing client like a model
  request. The observed run forwards it unread to the URL Copilot names.
  Before this, an observed run on a GitHub login ended "protocol capture
  aborted" at that request.

Qwen Code on a Qwen OAuth login has a carrier of the same kind, from the
usage of its stream-json output (`src/adapters/qwen-spend.ts`). It has no
live run on a Qwen OAuth login yet, so `--max-budget-usd` is still refused
there unless codemux's own environment sets `CODEMUX_TRY_UNPROVEN=1`
(`src/unproven-carriers.ts` holds the proof command).

- Qwen prints the token counts of a model request on the assistant message
  that ends the request. codemux prices each such message as it arrives and
  stops Qwen once the sum reaches the limit. The request that crosses the
  limit is already made.
- The carrier does not depend on the endpoint. With `CODEMUX_TRY_UNPROVEN=1`
  it serves every Qwen login that has no meter route: a Qwen OAuth login, a
  login type other than `openai`, and settings that name more than one
  endpoint. It is for `run` only. Sessions, the TUI and an
  `--experiment-mcp` run refuse the flag.
- The price is the operator's stated price
  (`CODEMUX_QWEN_PROVIDER_INPUT_USD_PER_MTOK` and
  `CODEMUX_QWEN_PROVIDER_OUTPUT_USD_PER_MTOK`, with the optional
  `CODEMUX_QWEN_PROVIDER_CACHED_INPUT_USD_PER_MTOK`), else codemux's price
  table for the model the message names, which is the model Qwen is
  configured with. Without a stated price and without a requested model
  that has a list price, the flag is refused before the launch (exit 64).
  Where the message's `total_tokens` is above input plus output, the
  difference is priced as output.
- The limit fails closed with `failure_code: "budget-unpriced"` where the
  stream does not show a request's tokens: a subagent's message (Qwen
  0.24.0 prints a subagent's messages with zero counts), a request whose
  messages all carry zero counts (what Qwen prints when the provider's
  answer carried no usage), an assistant line codemux cannot read, a model
  without a price, and a closing result message whose totals are above what
  the assistant messages count. The result message sums every request of
  the session, the subagents' and Qwen's internal ones included.
- `codemux.served_model` stays null on a Qwen OAuth login. The stream's
  `model` is the configured model, not a field of the provider's response.
- Qwen's own usage files are not used. `~/.qwen/usage_record.jsonl` gets one
  line per session when the session ends. `~/.qwen/usage/token-usage-<month>.jsonl`
  gets one line per model response, but only with usage statistics on,
  without internal requests, and Qwen does not wait for the write.
- Shown on 2026-12-24 with Qwen Code 0.24.0 against a stand-in endpoint, on
  an API-key login whose settings name two endpoints: a run within its
  limit, a two-request run, a run stopped after its first request, and an
  answer without usage. Not shown: any run on a real Qwen OAuth login, and
  whether that endpoint's answers carry usage.

Gemini CLI on a Google account login has a carrier too, from Gemini's own
chat record of the run (`src/adapters/gemini-spend.ts`). It has no live run
on a Google account login yet, so `--max-budget-usd` is still refused there
unless codemux's own environment sets `CODEMUX_TRY_UNPROVEN=1`
(`src/unproven-carriers.ts` holds the proof command).

- Gemini's stream-json output carries token counts only in its closing
  `result` event, so the stream cannot stop a run. Gemini's chat record
  (`<home>/.gemini/tmp/<project>/chats/session-<time>-<id>.jsonl`) gains
  each model answer with its token counts when the answer is complete,
  before Gemini runs the answer's tool calls. codemux reads the records
  that appear after the launch began, four times a second, prices each
  answer and stops Gemini once the sum reaches the limit.
- The limit is checked between model requests. The request that crosses it
  is already made, and a request Gemini sends before the next reading is in
  flight when Gemini stops. A run whose only request crosses the limit ends
  by itself and fails with `budget-limit`.
- The chat record holds the requests of the conversation. A request Gemini
  makes beside it (the model router of an automatic model choice, a
  subagent, a summary) shows only in the per-model statistics of the closing
  event. When the run ends, codemux prices the tokens those statistics count
  above the record and adds them. Such a request counts toward the limit and
  cannot stop the run before it ends. `codemux.budget.requests` counts the
  recorded answers.
- With `CODEMUX_TRY_UNPROVEN=1` the carrier serves every Gemini login that
  has no meter route: a Google account login and a Vertex AI login. It is
  for `run` only. Sessions, the TUI and an `--experiment-mcp` run refuse the
  flag.
- The price is the operator's stated price
  (`CODEMUX_GEMINI_PROVIDER_INPUT_USD_PER_MTOK` and
  `CODEMUX_GEMINI_PROVIDER_OUTPUT_USD_PER_MTOK`, with the optional
  `CODEMUX_GEMINI_PROVIDER_CACHED_INPUT_USD_PER_MTOK`). The price table this
  carrier reads holds no Gemini model, so without a stated price the flag is
  refused before the launch (exit 64). Thinking and tool tokens are priced
  as output.
- The limit fails closed with `failure_code: "budget-unpriced"`: on a
  recorded answer without token counts (what Gemini records when the
  provider's answer carried no usage), a model without a price, a chat
  record that stays unreadable for three seconds, a closing event without
  readable statistics, and a run that answered while its record holds no
  request.
- Another Gemini process that starts a chat under the same home during the
  run is counted too, so the limit errs toward stopping early. A
  `--result-json` run starts from a home of its own and is not affected.
- Gemini's local telemetry file holds one event per request of every kind,
  the router's included, but Gemini writes it in batches every five
  seconds, so the limit does not read it.
- Shown on 2026-12-24 with Gemini CLI 0.60.0 against a stand-in endpoint, on
  the Vertex AI login type with a placeholder key: a run within its limit, a
  two-request run, a run stopped after its first request (the second
  request was in flight in one of two runs), a single request that crosses
  the limit, and an answer without usage. Not shown: any run on a real
  Google account login, whether the Code Assist service's answers carry
  usage, and a live run with a request beside the conversation.

Droid on a Factory login with a Factory model has a carrier too, from the
token totals Droid keeps for the run's session
(`src/adapters/droid-spend.ts`). It has no live run on a Factory login yet,
so `--max-budget-usd` is still refused there unless codemux's own
environment sets `CODEMUX_TRY_UNPROVEN=1` (`src/unproven-carriers.ts` holds
the proof command).

- Droid's stream-json output carries token counts only in its closing
  `completion` event, and its session record holds the messages without
  counts. The session's settings file
  (`~/.factory/sessions/<directory>/<session>.settings.json`) holds the
  session's model and its token totals so far (`tokenUsage`, and
  `inclusiveTokenUsage` with the sessions of subagents). Droid rewrites it
  after each model answer. codemux reads the file of the session the stream
  names, four times a second, prices what the totals gained and stops Droid
  once the sum reaches the limit.
- The limit is checked between model requests. The request that crosses it
  is already made, and a request Droid sends before the next reading is in
  flight when Droid stops. A run whose only request crosses the limit ends
  by itself and fails with `budget-limit`. When the run ends, tokens the
  closing event counts above the file are priced and added.
- The totals are sums, not requests. `codemux.budget.requests` counts the
  readings that showed new tokens, which is at most the number of model
  requests. A request whose answer carries no usage adds nothing to the
  totals: codemux sees it only when the whole run counts no token, and then
  fails the run as `budget-unpriced`.
- With `CODEMUX_TRY_UNPROVEN=1` the carrier serves every Droid run that has
  no meter route: a Factory model, and a custom model whose entry codemux
  does not copy (a key command, extra headers, a Bedrock block, an
  authentication mode). It is for `run` only. Sessions, the TUI and an
  `--experiment-mcp` run refuse the flag.
- The price is the operator's stated price
  (`CODEMUX_DROID_PROVIDER_INPUT_USD_PER_MTOK` and
  `CODEMUX_DROID_PROVIDER_OUTPUT_USD_PER_MTOK`, with the optional
  `CODEMUX_DROID_PROVIDER_CACHED_INPUT_USD_PER_MTOK`), else codemux's price
  table for the model the settings file names. Without a stated price and
  without a requested model that has a list price, the flag is refused
  before the launch (exit 64). Every token is priced at the session's
  model: a subagent on another model is priced at that rate too. Input,
  output, thinking (as output), cache-read and cache-creation tokens are
  priced as separate amounts; if Droid's output count already holds the
  thinking tokens, the sum errs high. Droid's own `factoryCredits` figure
  is not used.
- The limit fails closed with `failure_code: "budget-unpriced"`: on a
  settings file without readable totals, a model without a price, a file
  that stays unreadable for three seconds, a closing event without readable
  counts, and a run that answered while its totals show no token.
- Shown on 2026-12-24 with Droid 0.221.0 against a stand-in endpoint, on a
  custom model whose entry sets `extraHeaders`: a run within its limit, a
  two-request run, a run stopped after its first request (the second
  request was in flight in one of two runs), a single request that crosses
  the limit, and answers without usage. Not shown: any run on a real
  Factory login, a `--hermetic` run (the host has no Factory login for the
  private home), and a subagent's tokens.

Qwen Code on an API-key login gets the provider meter without an override.
When Qwen's own settings select the `openai` login type and name a base URL
(`security.auth.baseUrl`, the `baseUrl` of the `modelProviders` entry of the
model, or `OPENAI_BASE_URL` passed to the run), `run` and `check` put the
meter in front of that endpoint:

- `--max-budget-usd` is kept there, `codemux.served_model` names the model
  of the provider's response, and `usage.cost_estimate_usd` carries the
  meter's estimate. The price is the endpoint's reported cost, the stated
  price (`CODEMUX_QWEN_PROVIDER_INPUT_USD_PER_MTOK` and
  `CODEMUX_QWEN_PROVIDER_OUTPUT_USD_PER_MTOK`), or codemux's price table.
- `--sandbox-provider-net` allows that endpoint in place of Qwen's fixed
  hosts. A spend limit is refused together with a restricted network.
- Only the user settings file is read, and no key is read or moved. Settings
  that name more than one endpoint, a workspace or system settings file or
  an env file that sets a login field, and the `anthropic` login type have
  no route: a limit is refused with the reason.
- A Qwen OAuth login names no base URL, so no meter runs there: the flag is
  refused and `served_model` stays null. Sessions and the TUI refuse the
  flag on every Qwen login.

Droid on a model of its own BYOK list gets the provider meter without an
override. When the run's model (`-m custom:<name>-<n>`, or the session
default of `~/.factory/settings.json`) is an entry of that file's
`customModels` list with a base URL and an API key, `run` and `check` put
the meter in front of the entry's endpoint:

- `--max-budget-usd` is kept there, `codemux.served_model` names the model
  of the provider's response, and `usage.cost_estimate_usd` carries the
  meter's estimate. The price is the endpoint's reported cost, the stated
  price (`CODEMUX_DROID_PROVIDER_INPUT_USD_PER_MTOK` and
  `CODEMUX_DROID_PROVIDER_OUTPUT_USD_PER_MTOK`), or codemux's price table.
- The run gets a settings file of its own (`--settings`) with one entry: a
  copy of the selected entry whose `baseUrl` is the meter. The file is
  mode 0600 in a directory of its own under `~/.factory/.codemux`, and is
  removed when the run ends. An `apiKey` written as one `${NAME}`
  reference is copied as that reference, and the variable must reach the
  run (`--pass-env NAME`). A literal `apiKey` is not written to that file:
  codemux reads it from `settings.json` and hands it to the Droid process
  in an environment variable, which the file names.
- `--hermetic` works on such a model: the entry travels in the run's
  settings file, so the private home needs no list. This holds with
  `--sandbox-provider-net` as well, where no meter runs and the entry keeps
  its own endpoint.
- `--sandbox-provider-net` allows the entry's endpoint in place of
  Factory's hosts. A spend limit is refused together with a restricted
  network.
- Only the user settings file is read. An entry with `apiKeyHelper`,
  `extraHeaders`, a `bedrock` block or `authMode`, a provider type other
  than `generic-chat-completion-api`, `openai` and `anthropic`, and a
  project, folder or `settings.local.json` file that sets `customModels` or
  the model have no route: a limit is refused with the reason.
- A Factory model on a Factory login has no meter: the flag is refused
  (a carrier from Droid's session totals exists and has no live proof yet,
  see above) and `served_model` stays null. Sessions and the TUI refuse the flag on every
  Droid login.

Gemini CLI on an API-key login gets the provider meter under a spend limit,
without an override. When Gemini's settings select `gemini-api-key`, or
`GEMINI_API_KEY` is in the run's environment or in the env file Gemini
loads and nothing selects another login, `run` with
`--max-budget-usd` puts the meter in front of the endpoint that login uses:
`GOOGLE_GEMINI_BASE_URL` when it is passed to the run (`--pass-env`), else
the Gemini API.

- The limit is kept there, and `usage.cost_estimate_usd` carries the
  meter's estimate. The price is the endpoint's reported cost, the stated
  price (`CODEMUX_GEMINI_PROVIDER_INPUT_USD_PER_MTOK` and
  `CODEMUX_GEMINI_PROVIDER_OUTPUT_USD_PER_MTOK`), or codemux's price table.
- The run gets `GOOGLE_GEMINI_BASE_URL` set to the meter and a private
  Gemini home whose settings select API-key authentication, as on a
  provider override. No key is read or moved. With the two variables alone
  Gemini derives its `gateway` login, which Gemini 0.60.0 refuses on a
  headless run; codemux selects API-key authentication for such a run,
  with or without a limit.
- `--sandbox-provider-net` keeps a run or session to the endpoint that
  `GOOGLE_GEMINI_BASE_URL` names when it is an https endpoint outside
  Google's own hosts. On the Gemini API the mode is refused as before. A
  spend limit is refused together with a restricted network.
- An env file that sets `GOOGLE_GEMINI_BASE_URL` or selects another login,
  a workspace or system settings file that sets `security.auth`, and a
  Vertex AI login have no route: a limit is refused with the reason.
- A Google account login sends its requests to the Code Assist service, so
  no meter runs there and the flag is refused. Sessions and the TUI refuse
  the flag on every Gemini login.

Shown live on 2026-12-24 (Linux, Gemini CLI 0.60.0) against a stand-in
endpoint on the Gemini wire, not against the Gemini API itself.

Proven live on 2026-12-24 (Linux, Kimi Code 2.10.0, OAuth login, a stated
1 and 4 USD per million tokens): with a limit of 0.01 and a prompt asking
for five tool calls, Kimi was stopped after its first request, `spent_usd`
0.0122, exit 1; with a limit of 5 the run answered, `spent_usd` 0.012025,
exit 0.

Antigravity's reported `input_tokens` leaves out the cache reads, and its
reported `total_tokens` is input plus output. Codemux applies one rule on
every Antigravity surface (`run`, `check`, session turns, provider-override
runs): `codemux.usage.input_tokens` is the reported input,
`cached_input_tokens` is the reported cache reads, and `total_tokens` is
input plus cache reads plus output, so it is larger than Antigravity's own
total by the cache reads. Nothing is subtracted.

The same record supplies the token counts of an Antigravity run on its own
login. In the record, a request's input count leaves out its cache reads,
and the input the run reports is the sum of those counts. When the record's
input and output sums equal the run's report, `codemux.usage` carries the
recorded input as `input_tokens` and the recorded cache reads as
`cached_input_tokens`, and the list-price estimate prices those. The record
also counts cache writes, apart from its input count. The estimate has no
price of its own for them, so on a matching record they are added to
`input_tokens` and to `total_tokens` and are priced as input; a run whose
record shows cache writes therefore reports more input than Antigravity's
own figure, by that count. Without a
matching record (a session, a provider-override run, an unreadable
database) the counts come from the run's report under the same rule.

Observed live on 2026-12-12 (Antigravity 1.5.29, own login): a run of two
requests reported 12193 input tokens and 7981 cache reads, and the record
of its second request holds 2163 input tokens beside those 7981 cache
reads. No provider-override run with cache reads has been recorded; the
rule there is the same one, because the report comes from the same
Antigravity code.

Run `codemux.session_id` is the harness's native session, thread or conversation id of the run, on every harness except Aider, which has none. It is null when the run ended before the harness named one. Codemux does not register a run for session resume, so a non-null identity does not make it resumable through `codemux session`. Claude/Z.AI request `--no-session-persistence`; ordinary Codex runs request `--ephemeral`. Codex experiment runs read their private rollout before cleanup. Other harnesses can retain native state. A null field is not a promise that no upstream conversation state survives. See [persistence](isolation.md).

Codex experiment recordings are written while the harness runs. Codemux polls the rollout every 250 ms. Native response items emit `turn` and `turn_call` without waiting for usage; `token_count` emits `turn_usage` with its own timestamp. Each delivery is written when its output line is observed. Final verification uses the same cursor and requires exactly one usage record per turn on ordinary completed runs, otherwise `harness_log_missing`. A nonempty request `_meta.callId` is used immediately, copied to `params._meta["codemux/callId"]`, and recorded on `tool_call` with `native_call_id_source: "request_meta"`. Live and final rollout correlation then verifies the ID, name, and arguments regardless of parallel HTTP arrival order. Without request metadata, resolution waits up to five seconds for native call evidence, without waiting for usage. Unresolved calls fail before dispatch. Claude and Z.AI retain `claudecode/toolUseId` too. Their first assistant frame emits `turn` with null usage. Experiment launches include `--include-partial-messages`. Native `message_start` and `message_delta` events supply per-message counters; zero placeholders never replace real counts. `turn_usage` records the final values at `message_stop`, message ID change, or result. A completed turn without real counters fails with `harness_log_missing`. Later frames can add calls. Message IDs are native. A Codex response with neither a message item ID nor a function-call item ID fails with `message_id_missing`.

Before private-home cleanup, successful and failed Codex/Kimi experiments attempt to copy the native log beside the recording as `<run-id>.codex-rollout.jsonl` or `<run-id>.kimi-wire.jsonl`, with mode 0600 and a 256 MiB cap. `harness_log_copy` contains `{harness, path, bytes}` or `{harness, path, error}`, besides the common record fields. `path` names the copy. Copy errors preserve the run's existing verdict. Private-home cleanup precedes recording closure. A cleanup failure is recorded in `failure` and `run_end` and changes the result to a failure. Kimi interruptions record `protocol` with `interrupted before harness evidence` before stdout, or `interrupted before verification` afterward.

Every Codex experiment `run_start` records a `catalog_override` boolean. Codex override runs also record `catalog_override` with `slug`, `source_path`, `source_fetched_at`, `served_models`, `served_bytes`, `removed: ["tool_mode", "experimental_supported_tools.clock", "multi_agent_version", "apply_patch_tool_type"]`, and `requested_only`. The last field is true when the 1 MiB response cap requires serving only the requested model. A finished fetch records `catalog_served` with `client_version` and `bytes`; a transfer that closes before it finishes records nothing, and a client that resets the connection with the body unread adds `catalog_fetch_reset` with the same fields. Catalog `http_request` records contain only the method, `path: "/catalog"`, `client_version`, `authorization_present`, `body_complete: true`, and an empty body. They omit request headers, authorization values, and the nonce. See [Codex catalog details](experiment-codex-catalog.md). Missing explicit `-m` fails with `model_required`. The October 29, 2026, 01:58 probe called the experiment tool directly and reached the relay, then failed while waiting for usage. The preserved `gpt-6-astra` probe completed direct delivery and now verifies by replay. No new live probe was run for these fixes.

Kimi's envelope has `reply`, `events`, `session_id`, and `codemux` fields. `reply` is the assistant text with the same block spacing and final newline as the normalized plain reply. `events` retains each parsed assistant, tool, meta, or error line. The top-level `session_id` comes from the `session.resume_hint` meta event and identifies Kimi's native session; `codemux.session_id` is the same id. The hint ends an experiment stream. A second hint or any later frame fails with `protocol`. Usage sums `usage.record` entries in `<brand home>/sessions/*/session_<id>/agents/main/wire.jsonl`: `inputOther` becomes uncached input, `inputCacheRead + inputCacheCreation` becomes cached input, and `output` becomes output tokens. Their sum is the total; cost is null. Missing counts remain null, with one exception: Kimi Code 2.5.0 leaves `inputCacheRead` out of a record that read nothing from cache, and that absent field counts as zero, as it does in Kimi's own total. The wire log is read before hermetic home cleanup, with a 16 MiB limit. A missing session ID, missing log, malformed stream/log, or error event fails the run and reports a diagnostic; when an error event is present it is the diagnostic, and a resume hint that never arrived after it is that failure's consequence, not the report. An experiment provider attempt that fails without usage and without tool calls emits `harness_retry` with its step UUID and no `turn`, including attempts with partial content. An error step with tool calls emits a `turn` and fails later with `harness_log_missing` if usage is absent. Content-first turns wait for a call or successful end and retain their first-content timestamp. Inventory evidence checks descriptions and the unchanged `inputSchema` to `parameters` mapping as well as qualified names.

Plain launches select structured output on every adapter that has it, then print the [complete answer](#complete-answer): Claude/Z.AI (`--output-format stream-json --verbose`), Codex (`exec --json`), Cursor, Gemini, Qwen, Droid, and Goose (`stream-json`), Copilot (`--output-format json` JSONL), Pi (`--mode json`), OpenHands (`--json`), Cline (`--json`), OpenCode (`--format json`), Kimi (`stream-json`), and Agy. OpenCode trims each text part onto its own line and puts a blank line between steps. Codex appends one newline, as its human-mode printer does. Aider has no structured stream; its plain stdout is already the whole transcript. Folds shed tool results and tool inputs as the stream arrives, so a long run stays inside the capture bound. The Claude, Z.AI, Codex, Gemini, Qwen, Copilot, and OpenCode folds scan every byte for the hermetic check's planted marker before deciding a line's fate; the Droid, Goose, Pi, and Kimi folds scan every line they shed, and the lines they keep stay in the capture. The run's scan surface joins those matches to the capture; Cursor, Cline, and OpenHands run no fold, so their scan surface is the whole stream. A marker that rode only a tool result the answer omits still fails `codemux check --hermetic` as a leak.

### Complete answer

The answer of a run is all assistant text the agent produced after the last
user turn, in order, with one blank line between messages. It is not only
the final message: an agent that writes its findings, calls a tool, and
closes with one sentence (or with nothing) answers with the findings too.
Plain runs print that text; `--result-json` puts it in the harness's answer
field. `codemux.final_message` keeps the last assistant message alone (an
empty string when the agent ended on a tool call; the harness's own answer
field, such as Cline's `run_result.text`, when the stream named no message;
null when neither exists), for consumers that want the old field.
`codemux.events` is present on a run with `--events-out`: the two files the
run's event stream was saved to, what the normalized one holds, and its event
counts by type ([events-out.md](events-out.md)).
`codemux.truncated` is true when the harness reported a max-tokens or length

`codemux.denied_tool_calls` is present only when the harness denied a tool call during the run. Each entry has `name` (the tool, as the harness's stream spells it), `call_id`, `reason` (the harness's own words, shortened) and `web` (true for a web fetch or web search tool). Stderr carries one line for the same run. A model that is refused a web fetch can still answer in the voice of an answer that read the page, so a caller that needs web access checks this field, not the answer. At most 50 entries are listed. The field is read from the run's stream, so a harness whose stream holds no tool events reports none. Two harnesses' denial shapes are confirmed by a live denial: Cursor's (`rejected`, `writePermissionDenied`) on its own login, and Copilot's (`could not request permission from user`, `Plan mode does not permit`) against a stand-in provider. Claude and Z.AI are read from the `permission_denials` list of their result line, and the other harnesses from a list of permission phrases; neither was confirmed by a live denial.

stop on the last message; stderr then carries one line,
`codemux: <agent> reported a max-tokens or length stop on its last message; the answer is likely truncated`.
Copilot's stop reason comes from the `assistant.usage` event of the
observed `--result-json` run; a plain Copilot run does not receive that
event and prints no such line. Kimi's comes from the last `step.end` record
of its wire log. Droid and Qwen Code name no stop reason anywhere, so on a
provider-override run the provider meter reads it from the last model
response; on their own login `truncated` stays false.
The rule is the parity feature `run.answer-complete`; see
[harness limitations](harnesses.md#harness-limitations) for agents whose
wire cannot carry it. Antigravity needs `agy` 1.5.25 or later: from that
version each `agent_response` step streams its text in `text_delta` frames,
which codemux joins per step. An older `agy` puts no text on its stream, and
its answer is the result's `response`, the last message alone.

To collect every message, adapters read the harness's structured stream
on plain runs too (see the list below). This is new for Gemini, Qwen,
Copilot, Droid, Goose, Pi, and OpenHands, whose plain runs used to print
the harness's text output (OpenHands printed its terminal UI, tool output
included). The timing is unchanged: a plain run prints its stdout once,
when the run ends, on every harness.

On Claude, Z.AI, Gemini, Qwen, Goose, Cursor, Droid, Copilot, and Pi, a
line of the structured stream that is not a JSON frame fails the run, and
stderr names the line: the answer may lack that frame's text. Two kinds of
line are not counted: text printed before the first frame that does not
open with `{` or `[`, and a last line cut off without its newline that
does not open with `{` or `[`. A stream that ends inside a frame fails the
run: the cut frame can be the error that follows a complete answer.

A result record must state its verdict in full. On Cursor, Qwen, and
Droid the result needs a string `subtype` and a boolean `is_error`. On
Claude and Z.AI the result needs its string `result`, and a `subtype` or
`is_error` of another type fails the run; on Copilot the result line needs an integer `exitCode`; on
Pi the final assistant message needs a `stopReason` that ends an answer.
A record without the field, or with one of another type, fails the run.

On Claude and Z.AI, a user message after a result starts another turn
(Claude Code delivers a finished background task that way), and the run's
result is the last turn's. Claude Code 2.1.337 can also hold a turn's
result back while a background task runs and write the held results and
the last turn's in a row at the end of the stream. The last result of
such a row is the run's, as it is for Claude Code's own exit code; a
report that ran no model turn (`num_turns` 0, an empty `result`, no
error) does not replace the result before it. Claude Code 2.1.337 can
also write a result and then run one more turn, on a task notification
that was already queued when the last background task ended. An ordinary
run shows no user message for that turn, so its assistant message follows
the result directly. That message is part of the answer, and the result
that closes its turn is the run's. When the stream ends with no result
after such a message, the result before it stays the run's and stderr
says "an assistant message follows the last result frame and no result
closes it"; the run does not fail for it. Before, an assistant message
after a result failed the run. These rules were read in the Claude Code
2.1.337 program; the newest version the live checks cover is 2.1.317
([harnesses](harnesses.md)). Antigravity fails a run on any line
of its stream that is not JSON.

## Failure and output limits

A successful run must contain a non-whitespace answer on every agent. After
adapter normalization, exit 0 with empty or whitespace-only plain stdout,
or an empty structured answer field, becomes protocol-failure exit 1.
Stderr reports `Error: <agent> exited 0 with an empty answer`.
The structured envelope is preserved with `codemux.empty_answer: true`
and `codemux.finish: "empty-answer"`; the call ledger also records
`finish: "empty-answer"`. Existing nonzero failures keep their exit codes.
This rule has no opt-out and also covers Codex completed message-free turns.
Qwen's structured output requires a terminal `result` message, and Goose's
stream requires a closing `complete` event. Partial assistant text cannot
make either incomplete stream successful, even when the process exits zero.

Captured output is bounded at 16 MiB. The streaming Codex and OpenCode
reducers have separate limits for an individual input line and retained
reply/output data. Stderr remains bounded too. A line is checked while it
accumulates and when it completes, including an unterminated final line.
Exceeding a capture limit fails with exit 125 and a stderr diagnostic.
Codex and Kimi experiment sinks use the same limit and preserve partial output. On a Codex experiment output-limit failure, JSON `result` retains the last complete assistant message from the valid stream prefix; the run still fails with exit 125. Codex experiment parsing failures also retain the valid reply and parsed prefix in `events`; plain failures retain the reply text.
Recovered Codex failure envelopes remove only the final completed
`agent_message` event from `events`, by its position, because `result` already
contains that message. Earlier events with identical text remain. The
serialized envelope stays within 16 MiB, including JSON escapes and the final
newline. It drops events before truncating the reply with a note.
Plain Claude and Z.AI experiment capture-limit failures extract the captured result envelope's reply and keep exit 125. Early Claude and Z.AI experiment failure envelopes retain the adapter's effective model, including its configured default. Kimi result JSON always returns an envelope on parsing, session-hint, or wire-log errors.
The Kimi envelope is bounded after serialization, like Codex's: an experiment envelope
past the bound drops `events` and truncates the reply with the same note, while a
plain `--result-json` run past the bound fails with exit 125, drops the reply, and
names the byte bound on stderr beside any failure diagnostic the run had already
set (a parse error's message survives the bound refusal). A plain run whose first stdout line is a one-line JSON object carrying a string `type` is read as the stream-json wire (the wire's forward-compatible events are typed), so a plain JSON answer of that shape fails as a broken wire instead of passing through; an untyped JSON value is retained for diagnostics but fails without a verified assistant answer. It names the error, preserves complete events before a malformed or truncated line, and reports `failure_code: null` for non-experiment runs. When it reads a captured envelope back, a parse error says its line numbers count the reconstructed stream, not the original capture.

A run that finds no free [run slot](configuration.md#run-slots) within its
timeout launches no harness, so no harness envelope exists. Under
`--result-json` it prints `{"is_error": true, "result": null, "codemux":
{...}}` and exits 124. The `codemux` block has every field a harness run's
block has (`model`, `model_alias` and `labels` as requested; `served_model`,
`session_id`, `recording` and `final_message` null; empty usage;
`truncated: false`), with `failure_code: "run_slot_timeout"` and
`timeout_seconds`, the timeout in seconds, which only this envelope carries. When it got a slot but the quota check after its wait used
the rest of the timeout, `failure_code` is `preflight_timeout`.

Every `--result-json` path also measures the envelope it would emit — every
original field plus the codemux block, JSON-escaped, with the final newline —
in bytes against the same 16 MiB bound, because adding the block can carry an
envelope that fit before past it. Claude-family (Claude and Z.AI), Agy,
OpenCode, and Codex plain runs, and the non-Codex experiment failure envelopes,
refuse a past-bound envelope: the run fails with exit 125, stdout carries no envelope,
stderr names the agent and the byte bound, and the usage and served model the
path computed still report. Codex and Kimi experiment envelopes truncate
toward the bound instead, as above.

Discarded tool events do not accumulate against retained-output capacity.
They can still exceed the individual-line limit. For example, many 1 KiB
tool events can be discarded without filling the reply buffer, but a single
40 MiB tool event fails. A long reply or stderr stream can also fail.
Codemux does not retain discarded OpenCode tool inputs or outputs.

Codex plain mode chooses the stream regime from the first nonempty line.
`thread.started` commits to structured parsing; otherwise the output remains
plain text. Later text that resembles event JSON cannot change that choice.
Within the structured regime, malformed events and failures invalidate the
turn and its usage. A valid completed reply survives a later nonzero child
exit, but the run still fails and records unknown usage.

Codex's Plan-only completion can require its `--output-last-message` file.
The fallback is consulted only for a completed turn with no assistant message,
never after protocol failure. A named missing/unreadable file fails.
An empty readable file represents a message-free completion and fails the
empty-answer check. Non-hermetic
untrusted sandbox runs cannot write that fallback file and do not request it.

OpenCode malformed/truncated streams retain text and usage folded before the
error, with a diagnostic. Claude-family/Agy JSON that is not a valid result
fails instead of becoming plain reply text, and an OpenCode JSON-object line
that breaks the event grammar is wire evidence, not plain text. Output that
never uses the requested structured grammar is retained as diagnostic text
but fails without a verified answer. Empty or whitespace-only output fails on every agent.
The Codex fallback can recover a blended `tokens used` stderr total only, and
only when the figure is plain digits, digit groups of three (`1,234,567`),
or Indian grouping (`12,34,567`), with one separator style throughout;
anything else records no usage rather than a stripped-digit guess.
Result errors fail even when the child exited zero. Empty structured replies
and empty plain replies fail on every agent.

## Usage fields

Every usage object has five nullable numeric fields, and a sixth,
`cost_estimate_usd`, on a call that codemux priced itself. Null means unreported,
never zero. Reported zero remains zero, with one exception: a failed call
whose usage is all zeros is recorded as unknown (see
[failed calls](#failed-calls-that-report-zeros)). Token counts are whole non-negative
safe integers everywhere — run envelopes, session usage events, and the
ledger: a count past the safe-integer range is null, and so is any sum that
would leave the range, never the rounded number a float addition produces.
A cost is finite and non-negative, and a cost sum that would leave the
finite range is null too — never `Infinity` — in the session fold and in
the `calls` totals alike.

| Field | Meaning |
|---|---|
| `input_tokens` | Input not served from cache |
| `cached_input_tokens` | Cache reads and, where reported, cache writes |
| `output_tokens` | Reported output tokens |
| `total_tokens` | Sum only when all components are known, or an explicitly reported total |
| `cost_usd` | Reported dollar cost; never estimated from token prices. Claude and Z.AI figures are session-lifetime amounts the harness folded, not per-call bills; the ledger marks them `harness-estimate`. Goose states whether its figure is the provider's charge or its own estimate (`costSource`); see `cost_source` below |
| `cost_source` | On a reported `cost_usd`: `"harness-estimate"` when the harness itself said the figure is its own estimate (Goose `costSource: "estimated"`, or any Goose value other than `provider_reported`); absent otherwise. Beside a null `cost_usd`, `"provider-meter"` marks the meter's estimate (next row) |
| `cost_estimate_usd` | Only beside a null `cost_usd`: an estimate computed by codemux, never the harness's figure. Without `cost_source` it is codemux's list-price estimate for the call, and the field is absent when the call cannot be priced; see [estimated cost](#estimated-cost). With `cost_source: "provider-meter"` it is the provider meter's estimate, present on every metered run and null when the meter could not price the run; see [the meter's estimate](#the-meters-estimate) |

A snapshot whose cached count exceeds its input count is inconsistent, not a
zero-uncached-input turn: the cache figures are a breakdown of the input, so
the harness reported counts that cannot belong to one turn. Such a snapshot
publishes `input_tokens` null and `total_tokens` null and keeps the reported
`cached_input_tokens` and `output_tokens`; it is never clamped, which would
publish components that do not sum to the published total.

| Harness | Run usage | Session usage |
|---|---|---|
| Claude/Z.AI | Input/output/cache, computed total, reported cost | Turn token counts; closing tokens accumulate within this driver invocation; closing cost adopts the latest reported session-lifetime cost |
| Codex | Structured token snapshot; plain fallback total only. Successful native runs on CLI 0.166.0+ can add native dollar cost from `account/usage/read`; unavailable data, overrides, experiments, and network-restricted runs keep cost null | Reported turn tokens and driver-invocation accumulation; no cost |
| Agy | Input/output/cache-read counts, computed total; no cost | Turn counts and driver-invocation accumulation; no cost |
| OpenCode | Sum of step usage and reported step costs | Steps summed per turn, turns summed within the driver invocation |
| Kimi | Result-json and plain runs sum wire-log usage; no cost. A binary that ignores the stream wire keeps its plain text and records unknown usage | Turn counts from the turn's wire log; no cost |
| Aider | Native output tokens and known positive cost; input, cache, and total from the provider meter on a provider override, unknown otherwise | Same fields per turn from local analytics |
| Cline | Input/output/cache and reported cost from `run_result` | Per-turn deltas of the cumulative usage in `cline history --json` |
| Copilot | Native model metrics from a private usage report; no cost | Per-turn delta from a private usage artifact |
| Cursor | Per-call usage events summed; no cost, a list-price estimate | Each turn's result line and per-call usage events |
| Droid | Result-object usage; no cost | Each turn's result object |
| Gemini | Result stats; no cost | Closing result stats; no cost |
| Goose | Message usage and cost, with Goose's `costSource` kept as `cost_source` when the cost is its estimate | Each turn's message usage |
| Pi | Native usage and cost | Per-turn usage |
| Qwen | Result usage; no cost | Each turn's result message; no cost |
| OpenHands | Input, output, and cached counts summed from the saved state of the run's conversation (`base_state.json`); no cost. Null when the state cannot be read | Each turn's difference between the saved state after and before it; null when either reading fails; no cost |

A resumed driver starts token counters empty. If the first invocation reports
100 input tokens and the resumed invocation reports 20, the new closing record
reports 20, not 120. Claude/Z.AI cost is different: a reported lifetime cost
is adopted, not added to prior results. Turn cost is null for these agents.
OpenCode cost sums the steps in the current invocation.

## Call ledger

The append-only ledger is `calls.jsonl` under
`~/Library/Application Support/codemux/` on macOS or
`~/.local/state/codemux/` elsewhere. It is derived from HOME, not XDG_STATE_HOME.
A relative HOME is refused rather than resolved against the working directory.
`CODEMUX_CALL_LOG=<path>` relocates it (relative paths use cwd);
`CODEMUX_CALL_LOG=off` disables it.

Each record contains:

| Field | Shape |
|---|---|
| `ts` | Start time as an RFC 3339 timestamp; a `ts` that is not one makes the line malformed |
| `kind` | `run`, `check`, `session_turn`, closing `session`, or `complete` (one [brokered completion](complete.md)) |
| `agent`, `provider`, `cwd` | Strings, except `agent`, which is null on a `complete` row (no harness serves it); provider is `default` or the override URL host read from the launch adapter's own environment, never its key. `default` means no codemux provider override: the harness's own configuration or ambient variables may still name another endpoint (OpenHands under `--model` reads exported `LLM_BASE_URL`/`LLM_API_KEY`), so `default` is not a claim about the vendor's first-party endpoint |
| `model`, `model_effective`, `model_alias` | Requested and reported model, each string or null, and the `-m` value as typed when it resolved through `config.models` (else null). A `session_turn` records the model that served that turn in `model_effective`; the closing `session` keeps it null — no single model serves a whole session. Older session-turn lines carry no `model_effective`, and no pre-2.0.0 line carries `model_alias` |
| `session_id`, `turn_id` | Strings or null; turns identify their session |
| `autonomy` | Autonomy string or null |
| `labels` | String-keyed object of string values, or null |
| `hermetic`, `sandboxed` | Booleans |
| `sandbox_no_net`, `sandbox_trust` | The sandbox the launch ran: a network-restriction boolean (true under the `untrusted` trust level, which implies it, and under `--sandbox-provider-net`) and a trust level, null on a direct run; absent on session records and older ledgers |
| `sandbox_provider_net` | `true` when the run had no network except the model provider (`--sandbox-provider-net`); absent otherwise |
| `exit_code` | Number or null (turns use finish instead) |
| `finish` | End/turn reason string or null; a run the provider refused for quota after the spawn ends `provider-quota-refused`; an empty-answer run ends `empty-answer` |
| `duration_ms` | Nonnegative elapsed time from the record's start |
| `usage` | The usage object above |
| `cost_source` | `billed`, `harness-estimate`, `subscription-zero`, `price-table`, or null; written by the ledger from the agent, the figure, and the harness's own statement in the usage block (`usage.cost_source: "harness-estimate"`, which the ledger reads and does not store inside `usage`), never taken from the caller's `cost_source`, except on a `complete` row, where codemux's own broker states `billed` for a provider-reported charge, any other cost is `price-table`, and a row without a cost has null |

A `complete` record carries `agent` null, `provider` set to the upstream host, `autonomy` null, `hermetic` and `sandboxed` false, and a cost that is
either the provider's own charge (`billed`, OpenRouter) or codemux's
`price-table` estimate; `calls --sum` prints the estimate on its own line.
Every other kind's `agent` must be a known agent id and `autonomy` a known autonomy level or
null; a line naming anything else is skipped as malformed and never reaches
the totals, which key on exactly those fields. `ts` is judged by the same
RFC 3339 rule the usage protocol's timestamp fields use: a date-only string
or free text is malformed, so a corrupted timestamp can never reach the
table.

`cost_source` says where the dollar figure came from. Claude and Z.AI report
session-lifetime cost, so every figure they report is a `harness-estimate`,
never a per-call bill. A reported zero on a subscription-covered harness is
`subscription-zero`: the call was covered, not free-of-charge-by-measure —
OpenCode reports 0 this way. Goose says where each figure came from: a cost
with `costSource: "estimated"` (or any value other than `provider_reported`)
is a `harness-estimate`, on a run, on a session turn, and on the closing
record of a session that had such a turn; a sum of several messages with one
estimated part is an estimate. A Goose cost with `provider_reported`, or with
no `costSource`, follows the general rule. No other harness's output states
where its figure came from. Any other reported cost is `billed`. A null cost
carries a null source. The writer computes the field; a caller-supplied value
is overwritten. Records from older ledgers have no field and are classified by the same agent-based rule in totals: Claude and Z.AI costs remain harness estimates. A wrong-shaped value makes the reader skip the line as malformed.

Every new record includes `labels`. A labeled run stores its key/value pairs;
an unlabeled run, check, session turn, or closing session stores null.
Older records without the field are treated as unlabeled.
Labels are validated on read as on write. Standard JSON parsing keeps the last
value for duplicate label keys; the reader validates the surviving value as on
write and does not detect duplicates. If a label map has an invalid key, value,
or shape, the reader keeps the record, sets its labels to null, and counts the
line as malformed. Such records cannot match a label filter.

Codemux does not automatically record prompt text, API keys, or environment
values. Labels are caller-supplied plain text and are retained in the ledger.
Never put prompt text, secrets, or anything the ledger should not retain in
a label. `CODEMUX_LABELS` supplies labels for runs only when no `--label`
flag is present; explicit flags ignore that variable entirely.
Harness-reported model/provider/finish strings have terminal controls stripped.
Native identity may be deferred; a codemux-owned identity keeps closing ledger
records from unrelated unconfirmed sessions separate.

New ledger files use mode 0600 and new directories mode 0700. Existing default
state directories can be tightened; a relocated ledger does not tighten an
existing operator-owned directory. Permission-tightening failure does not undo
an append. Final symlinks and nonregular files are refused. Append failures
warn once and do not fail the model run.

Readers stream the whole ledger line by line in bounded memory and
skip/count malformed or wrong-shaped records. A line whose bytes are not
valid UTF-8 counts as malformed the same way, so a record is never
accepted with replacement characters rewritten into a field. Direct tail
readers inspect only the newest 16 MiB and discard a leading partial
line. Both readers open once, judge the descriptor, and read through it;
final symlinks and nonregular files are refused, like appends.
The writer refuses a record whose serialized line would exceed 16 MiB, with one
stderr note, so no written line is ever skipped by the reader; the two bounds
are one constant.
`CODEMUX_TEST_LEDGER` is the
test preload's explicit redirect; NODE_ENV does not redirect operator records.

### Estimated cost

Several harnesses report token counts and, on most or all runs, no dollar
cost (Agy, for example), so a set of calls across harnesses had no cost
total. For a call whose harness reported no cost, the ledger stores
`usage.cost_estimate_usd`: the reported tokens priced with a dated table of
list prices (`src/cost-estimate.ts`, which adds models to the table in
`src/complete/prices.ts`). `cost_usd` is unchanged: it stays what the
harness reported, and `cost_source` stays null on such a record.

Example: a Codex run on `gpt-6-astra` with 1,000,000 uncached input tokens,
1,000,000 cached input tokens, and 1,000,000 output tokens is estimated at
$61.00 ($10 + $1 + $50 per million).

The estimate is not a bill. A subscription pays for most of these calls, and
the figure says what the tokens would cost at the provider's API list price.
Its limits:

- It prices the standard tier at the short-context price. A record sums
  every request of a run, and the long-context price depends on the size of
  each single request, which the record does not keep.
- `cached_input_tokens` holds cache reads and cache writes together. The
  whole count is priced as cache reads, so a run that wrote a large cache is
  underestimated.
- A price that the provider's page dates (for example, one that rises on
  December 1, 2026) applies by the call's start time, compared as an
  instant at midnight UTC. A promotional price whose page states an end date
  and no later price (`gpt-5.6-sol`, until November 30, 2026) gives no
  estimate after that date.
- The served model prices the call when the harness named one. When the
  served model has no price and is a dated snapshot of the requested alias
  (`gpt-4o` served as `gpt-4o-2024-08-06`), the alias's price applies.

Only Codex, Agy, Cursor, and Kimi calls are estimated: these
harnesses report all four token counts for one model and, on most runs, no
dollar cost. Codex can report a native cost (see the table above); such a
call keeps that cost and has no estimate. The others are left out for a
reason each:

- Claude and Z.AI report their own figure, on the run or on the session's
  closing record.
- OpenCode, Pi, Cline, Goose, and Aider report a cost when they have one,
  and a missing cost there can mean several models served the run.
- Copilot sums the tokens of every model a run used, subagents included.
- Gemini CLI's output count leaves out thinking tokens that Google bills as
  output. Agy's output count includes them.
- Qwen's wire omits the cache-write count, so its cached and total counts
  are always unknown.
- Droid reports thinking tokens beside its output count, and no recorded
  sample shows whether the output count includes them.

For the four estimated harnesses there is still no estimate, and no field,
when:

- the record is a session's closing record: a session is estimated turn by
  turn, because its turns can be served by different models and the closing
  record names none;
- the call went to a provider override, whose endpoint sets its own prices
  (an override whose host is literally `default` is recorded as `default.`,
  so it cannot be taken for the provider's own endpoint);
- no model is known, because the harness ran its default and named none;
- the model has no entry in the table, or its dated price has ended;
- the input, cached-input, output, or total count is unreported. An
  unreported cached count is not priced as zero, and a null total marks a
  sum with a part missing.

When the harness names no served model, the requested model prices the
call.

A harness that reported a cost, even zero, carries no estimate field.

A `--result-json` run carries the same figure in its envelope, as
`codemux.usage.cost_estimate_usd`. The field is present only when there is
an estimate. The launch adds it after the adapter built the envelope, and
only when the envelope's bytes survive a parse and serialize unchanged and
the result still fits the capture bound; otherwise the envelope is left as
built and the ledger alone holds the estimate. Session events do not carry
it. In the ledger, a session's turn records carry it; its closing record
never does.

### The meter's estimate

A dollar cost reaches a result in one of two ways. `cost_usd` is the cost
the harness reported, and codemux never estimates it. Where the harness
reports none, a run behind codemux's
[provider meter](provider-overrides.md#provider-meter) carries the meter's
estimate instead, in the envelope's `codemux.usage` block:

```json
"usage": { "input_tokens": 1200, "output_tokens": 3, "cached_input_tokens": 0, "total_tokens": 1203,
  "cost_usd": null, "cost_estimate_usd": 0.1203, "cost_source": "provider-meter", "cost_estimate_price": "stated" }
```

- The estimate exists only on a metered route: a provider-override `run`
  or `check` of Antigravity, Aider, Cline, Codex, Copilot, Droid, Gemini, Kimi,
  OpenCode, OpenHands, or Qwen, any override run with `--max-budget-usd` or a
  meter-carried token cap, and a Codex or OpenCode run on its own login.
  A run with no meter, a session, and the TUI have none.
- Every metered `--result-json` run has the fields, with or without a
  spend limit, whenever the harness reported no `cost_usd`. A reported
  `cost_usd`, even zero, is left alone and gets no estimate.
- The meter prices each model response it forwarded and adds them up.
  `cost_estimate_price` names the price it used: `endpoint` when every
  response carried the endpoint's own cost (`usage.cost`), `stated` when
  tokens were priced at the operator's
  `CODEMUX_<AGENT>_PROVIDER_*_USD_PER_MTOK` price, `table` when they were
  priced at codemux's list price for the served model. A response that
  carries the endpoint's own cost uses that cost under all three.
- When the meter cannot price the whole run, `cost_estimate_usd` is null
  and `cost_estimate_reason` says why: `no-price` (a served model with no
  stated or listed price), `incomplete-usage` (a response that reported no
  complete usage, or a POST on an endpoint the meter does not read was
  forwarded), or `no-model-request` (no model request passed through
  the meter). A partial sum is never reported. On a Codex or OpenCode run
  on its own login, codemux's list-price estimate then takes the null's
  place, without `cost_source`.
- With a stated price the meter asks a streaming endpoint to report usage
  (`stream_options.include_usage`), as it does for a spend limit. With the
  table price it changes no request, so an endpoint that reports no usage
  on its streams gives `incomplete-usage`.
- The figure is on the envelope only. The ledger and `codemux calls` do
  not store it; they keep the list-price estimate described above, which
  exists only for the estimated harnesses on their default provider.

Copilot, Droid, Gemini, Kimi, OpenHands, and Qwen report no dollar cost
themselves; on a provider-override run this estimate is their cost figure,
and without an override they have none. Antigravity reports no dollar cost
either and gets the same estimate on a provider-override run; on its own
login it gets the list-price estimate, priced from its own request record
(see [the spend limit on Antigravity's own login](#the-spend-limit-on-antigravitys-own-login)).
Cursor has no provider override and no metered route. It gets the
list-price estimate, priced for the provider model its id names
(see [the spend limit on Cursor](#the-spend-limit-on-cursor)).

`codemux calls` shows a stored estimate in the COST column with a leading
`~` (`~$0.1234`); a reported cost has none. `calls` never calculates an
estimate itself: a ledger line written before version 2.0.8 has no field
and shows no estimate. A Droid line that version 2.0.8 stored with an
estimate shows none and is left out of the `--sum` estimate, because Droid
is no longer estimated. `--json` prints the stored lines unchanged, so such
a line still carries its `cost_estimate_usd` there.

`calls --sum` adds up to two lines:

```text
Totals list-price estimate $10.0000 over 1 record(s) whose harness reported no cost — codemux priced the tokens, not a bill; 1 more reported tokens but carry no estimate (docs/results-and-usage.md, Estimated cost, lists the reasons)
Totals all cost figures $11.5200 — billed, harness estimates and codemux estimates together
```

The first line sums the estimates and counts the records that reported
tokens but carry no estimate, for any of the reasons above or because the
line was written before 2.0.8. Only records of the four estimated harnesses
enter either count. A successful call that measured zero tokens counts as
reporting tokens. When no record was estimated and some could not be
priced, the line reads `Totals list-price estimate: none; N more ...`. The second adds the billed total, the
harness estimate, the `complete` price-table estimate, and the list-price
estimate into one figure. It prints only when at least one record was
estimated. A session is estimated turn by turn: each turn record is priced
by the rules above, and a turn that cannot be priced counts once as not
priced. The session's closing record adds nothing to either count, so
`calls --kind session --sum` prints no estimate. An estimate total that leaves the finite range prints `unknown`,
and the combined line is then omitted.

### Failed calls that report zeros

A call that fails (nonzero exit, or a session turn that ends `failed`) and
whose reported token counts are all zero is recorded with unknown token
counts. The zeros are placeholders in the harness's error result, not a
measurement. A zero cost beside them is unknown too. An overflowed cost
does not stop the rule. A positive cost is
kept: Claude and Z.AI report a session-lifetime figure, which a failed turn
after a paid one still carries. Example: a Z.AI run that failed after three
minutes of requests reported 0 tokens and $0, and is recorded with every
field null. The rule applies to every harness, in three places: the
ledger record; the `codemux.usage` block of a `--result-json` envelope
(and a top-level `usage` that is a copy of that block, as Cursor and Qwen
emit),
judged by the run's final exit code (so a run that failed for an empty
answer is covered); and a Claude or Z.AI session, where the token counts
of a turn that ended in an error result (failed or interrupted; the wire
does not tell them apart) are unknown in the turn event and never enter the
session's running total. Such a turn keeps its cost figure, which is the
session-lifetime amount. The
harness's own `usage` and `total_cost_usd` envelope fields are re-emitted as
received. An envelope whose bytes do not survive a parse and serialize is
left as built; the ledger still records unknown usage. A failed
`--experiment-mcp` run's envelope follows the same rules. A failed call that reported any nonzero token count keeps its usage, and
a successful call's zeros stay zeros.

A session's closing record follows the rule whatever the session's exit
code: a session total of exactly zero tokens measured nothing, because no
turn ran or only failed turns' placeholders were summed. `session_ended`
events of harnesses other than Claude and Z.AI still carry the summed
zeros; their ledger records do not.

## Ledger selection and totals

`calls` filters before limiting and displays reverse append order. Because
`ts` is the start time, overlapping calls can appear out of timestamp order.
`--since` accepts an integer duration with a unit (s/m/h/d/w), relative to
the local now, or an ISO date; a date-only value cuts at UTC midnight. Prefer
an ISO timestamp with timezone. A bare number, an invalid date, or a cutoff
outside the representable date range fails with exit 64.

Repeat `--label KEY=VALUE` to require every supplied pair. For example,
`codemux calls --label wf=review --label step=scan` selects only records with
both labels. A missing label does not match, including a filter with an empty
value. `calls` does not read `CODEMUX_LABELS`.

The whole ledger streams past the filters, the `--since` window, and the
`--sum` totals: every record is seen, whatever the ledger has grown to.
Retained memory is proportional to `-n` and to the number of distinct
sessions, never to the ledger's length — a ring of `-n` records (at most
100000 rows, raw lines only under `--json`), one closing record per
session, and one session key per session with an in-window turn under
`--since`.

A session is keyed by its agent and session id together (review round 127):
two agents' records never share a session however their ids collide, so a
Claude turn and a Codex closing that carry one id are two sessions, both
counted whole.

A matching turn also selects closing summaries of that session even when
their start timestamps precede the cutoff, whichever side of the summary
the turn falls on — a resumed session's first closing is selected by the
turns its resume ran after it. The selection follows the same agent-qualified
key, so a recent turn of one agent never selects an old closing record of
another agent that shares its id. A session id of `""` keys nothing here
either: it is unkeyed legacy data, so a recent turn with an empty id never
selects an old closing record that carries one. `--sum` covers every matching
record: for each session and field, matched turn values take precedence over
the closing summary. With several closings, only the newest closing
contributes. Cost sums `billed` and `subscription-zero` figures only; a
`harness-estimate` never enters the total. When matching records carry
estimates, the totals line is followed by one line of its own — `harness
estimate $X — claude and zai report session-lifetime figures, not per-call
bills` — so a lifetime figure is never read as money this window spent.
Closings without a nonempty session ID are excluded. Unknown fields are
reported with missing-value counts, and a token field whose running sum
would leave the safe-integer range prints `unknown` — the same word an
unreported field prints — and stays unknown for the rest of the total.
A cost total follows the same rule at the finite range: the reader accepts
every finite cost, so two valid figures can overflow a money total, which
prints `unknown` (the harness-estimate line prints `harness estimate
unknown`) and stays unknown for the rest of the total.
`--json --sum` emits stored JSONL followed
by human-readable totals; it is not a pure JSONL stream.

Use `codemux calls --sum --by wf` to group matching-record totals by the value
of the `wf` label. Records without that label appear under
`Totals for records without label wf`. Headings render C0, DEL, and C1 controls
as visible lowercase Unicode escapes such as `\u001b`. Literal backslashes
are doubled so distinct values remain distinct. Other printable text stays
unchanged. `--json` retains the stored record, including invalid labels, with
DEL and C1 characters escaped as `\uXXXX`, alongside JSON's existing C0
escapes. Its decoded values stay unchanged. Raw C0 characters are replaced
with spaces in place. The line is not re-encoded, so number spellings and
key order stay unchanged.
`--by` requires `--sum` and a valid label key; invalid use fails with exit 64.
Each group uses the same session and missing-usage rules as the overall totals.

Example: a Claude session starts at 09:00, costs $1 before 10:00, then costs
$0.20 afterward. A shown 10:05 turn can select a closing lifetime cost of
$1.20 under `--since 10:00`. That is selected-record cost, not $0.20 of
interval-attributable spending.

There is another limitation: if the 100-token pre-resume and 20-token
post-resume closings are shown without their turns, the newest-summary rule
uses 20. It cannot recover 120. A partial set of shown turns can similarly
omit usage from other invocations. Complete per-turn records provide better
token accounting, but the ledger has no invocation ID or persisted baseline
that makes arbitrary filtered/resumed summaries exact. This remains a
deferred code change; no lifetime-total guarantee is made.

## Subscription usage and the quota gate

`codemux usage` and the launch-time quota gate are described in
[Quota and subscription usage](quota.md).

## Structured adapters

Result envelopes exist for agy, aider, claude, cline, codex, copilot, cursor, droid, gemini, goose, kimi, opencode,
openhands, pi, qwen, and zai. The harness matrix in [harnesses](harnesses.md) is the pinned statement;
the per-adapter envelope builders live under `src/result-envelope/`. OpenHands prints no token usage, so a run reads it from the saved state of the
conversation named on stdout; a session turn reads the same state before and after the turn and reports the difference. Copilot uses native model metrics from
its private usage artifact; unavailable measurements remain null, never guessed.
