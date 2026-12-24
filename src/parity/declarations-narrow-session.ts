import { gap, type FirstNarrowFeature, type NarrowCell } from "./narrow-features.js";

type SessionNarrow = Extract<FirstNarrowFeature, `session.${string}` | `tui.${string}`>;
const request = "src/session/cli-request.ts";
const agents = "src/session/cli-agents.ts";
const notes = "src/parity/declarations-session.ts";
const CAPS = "src/session/capabilities.ts";
const NO_CURSOR = "No live Cursor session has shown it: Cursor is not installed on the test host.";
const AGY_QUOTA = "No live session could show a change: the test host's Antigravity account is at its quota limit.";
const OWN_LOGIN_METER = "A session on a provider override reads this from codemux's provider meter, which stands in front of the override's endpoint (src/session/session-meter.ts). ";
const STEER_FIRST = "From the second turn on codemux interrupts the running turn for a steer; in the first turn the steer text waits for the turn's end and then runs as the next turn. ";
const KILL = "A caller interrupt or --turn-timeout stops the turn's process; work in flight is lost with it, and the next turn resumes the native session.";
const CAP_REASON = "The harness has no setting for this cap, and no live launch has shown codemux's provider meter to keep it here.";
const CURSOR_NO_OVERRIDE = gap(["cursor"], "Cursor has no provider override.", "cannot be honored", "src/parity/reasons-run-carriers.ts", "CODEMUX_CURSOR_PROVIDER_MAX_OUTPUT_TOKENS cannot be honored");
const TUI_CAP_REASON = "The harness has no setting for this cap. codemux's provider meter keeps it on run and check, and on a TUI launch only where a live TUI launch has shown the meter to keep it " +
  "(src/tui-meter.ts). No such launch exists for Droid: its TUI asks for a Factory login on the test host before it sends a model request. The meter does carry the cap there: " +
  "the launch is refused unless codemux's environment sets CODEMUX_TRY_UNPROVEN=1, which is how the live run is made (src/unproven-carriers.ts lists the command).";
const TRY = "The launch is refused unless codemux's environment sets CODEMUX_TRY_UNPROVEN=1, which is how the live run is made (src/unproven-carriers.ts lists the command).";
const capGaps = (who: readonly ("agy" | "aider" | "codex" | "droid" | "gemini" | "openhands")[], reason = CAP_REASON) =>
  [...(who.length === 0 ? [] : [gap(who, reason, "cannot be honored", "src/provider-override.ts", "cannot be honored: ${support}")]), CURSOR_NO_OVERRIDE];
const PROVIDER_NET = [
  gap(["agy"], "The harness reaches its provider through googleapis.com hosts, which share Google's front end with other Google services.",
    "--sandbox-provider-net needs a provider override for", "src/provider-net.ts", "--sandbox-provider-net needs a provider override for"),
  gap(["gemini"], "On a Google account login, and on an API-key login that uses the Gemini API, the harness reaches its provider through googleapis.com hosts, which share Google's front end with other Google services. A session on an API-key login whose GOOGLE_GEMINI_BASE_URL names another https endpoint is kept to that endpoint (src/own-route-gemini.ts); that session has no live run.",
    "--sandbox-provider-net needs a provider override for", "src/provider-net.ts", "--sandbox-provider-net needs a provider override for"),
  gap(["copilot"], "Copilot reaches its provider through api.github.com, which also serves the content of public repositories.",
    "--sandbox-provider-net needs a provider override for", "src/provider-net.ts", "which also serves the content of public repositories"),
  gap(["aider", "cline", "goose", "opencode", "openhands", "pi"], "The harness serves several providers, and codemux does not read which host this session will use from the harness's configuration.",
    "--sandbox-provider-net needs a provider override for", "src/provider-net.ts", "serves several providers and codemux cannot tell which host this run will use"),
];

/** Narrow session and TUI cells. */
export const SESSION_NARROW: Readonly<Record<SessionNarrow, NarrowCell>> = {
  "session.effort": {
    means: "A session accepts --effort with a level.",
    gaps: [],
  },
  "session.tools.plain": {
    means: "A session accepts --tools none without --hermetic.",
    gaps: [
      gap(["agy"], "The deny rules extend the session's private settings, which only a hermetic session owns. A plain run passes them through --settings.",
        "agy --tools none requires --hermetic for sessions", request, "agy --tools none requires --hermetic for sessions"),
      gap(["openhands"], "A plain run builds a private directory per launch; a session's turns share one home, which only the hermetic session owns.",
        "openhands --tools none requires --hermetic for sessions", request, "openhands --tools none requires --hermetic for sessions"),
    ],
  },
  "session.permission-policy-deny.plain": {
    means: "A session accepts --permission-policy deny without --hermetic.",
    gaps: [
      gap(["agy"],
        "The harness has no permission channel, and its native deny rules are written into the private home only a hermetic session owns.",
        "--permission-policy deny requires --hermetic for native deny rules", request, "requires --hermetic for native deny rules"),
      gap(["kimi", "opencode", "openhands"],
        "The harness asks the caller only over ACP, at --auto low. A deny session runs its headless print mode at every level, which asks nobody, and that mode's native deny rules are written into the private home only a hermetic session owns.",
        "--permission-policy deny requires --hermetic for native deny rules", request, "requires --hermetic for native deny rules"),
      gap(["gemini"], "Gemini asks the caller only where its approval mode asks, and at medium and high it asks nothing. A deny session's rules are a native policy file, written into the private home only a hermetic session owns.",
        "--permission-policy deny requires --hermetic for native deny rules", request, "requires --hermetic for native deny rules"),
    ],
  },
  "session.permission-policy-deny.with-project-settings": {
    means: "A session accepts --permission-policy deny together with --experiment-project-settings.",
    gaps: [
      gap(["opencode"], "Project agent permissions can override the global deny.", "--permission-policy deny refuses --experiment-project-settings for opencode", request, "--permission-policy deny refuses --experiment-project-settings for opencode"),
      gap(["openhands"], "HookConfig.load reads the working directory's hooks file first and then never reads the home's deny rule.", "--permission-policy deny refuses --experiment-project-settings for openhands", request, "--permission-policy deny refuses --experiment-project-settings for openhands"),
    ],
  },
  "session.playwright-mcp.plain": {
    means: "A session accepts --enable-playwright-mcp at --auto low without --hermetic: one invocation for every harness.",
    gaps: [
      gap(["cline", "copilot"], "codemux attaches the server at medium or high only. At low the harness would ask the caller for each of the server's tool calls through the permission channel; no live session has run an MCP server that way yet.",
        "sessions requires --auto medium or high; the server is not attached at low", request, "sessions requires --auto medium or high; the server is not attached at low"),
      gap(["cursor"], "A headless Cursor turn rejects every MCP tool call that needs an approval.", "--enable-playwright-mcp for cursor sessions requires --auto high", request, "--enable-playwright-mcp for cursor sessions requires --auto high"),
      gap(["droid", "openhands"], "The harness resolves MCP servers only from its own home, and only a hermetic session owns a private one.",
        "--enable-playwright-mcp requires --hermetic", request, "and only a hermetic session owns a private one"),
    ],
  },
  "session.permission-channel": {
    means: "The session asks the caller before a tool call (permission_request and permission_decision); --permission-timeout applies.",
    gaps: [
      gap(["agy"], "Antigravity's print mode soft-denies the confirmations it cannot show. Its ACP server (`agy acp`, 1.6.3) sends session/request_permission, and codemux has a driver for it " +
        "(src/session/agy-ask-driver.ts), which runs only when CODEMUX_TRY_UNPROVEN=1 is set: no live session has shown a request. On the test host `agy acp` opened a session on the stored login and " +
        "the provider refused the prompt (\"Individual quota reached\") before any tool call (scratch/parity/review26/perm2/evidence/task3-acp).",
        "permissions: false", agents, "approvals: \"none\""),
      gap(["cursor"], "Cursor's headless loop answers its interaction queries itself. Its hidden ACP server (`cursor-agent acp`, 2026.12.23) sends session/request_permission, and codemux has a driver for it " +
        "(src/session/cursor-acp.ts), which runs only when CODEMUX_TRY_UNPROVEN=1 is set: Cursor is not installed on the test host, so no live session has run it. " +
        "An ACP session is stored apart from the chats `--resume` reads, so a session started at low continues only at low.",
        "permissions: false", agents, "approvals: \"none\""),
    ],
  },
  "session.permission-channel.every-low-session": {
    means: "Every session at --auto low asks the caller: a hermetic session and a session with --enable-playwright-mcp too.",
    // Live on 2026-12-24 (scratch/parity/review26/perm2/evidence, every-*): a session with --enable-playwright-mcp on Kimi, OpenCode, Goose
    // and OpenHands, and a hermetic Kimi session in a project with a skill.
    gaps: [],
  },
  "session.permission-channel.same-asking-rule": {
    means: "Where the session has the permission channel, --auto low asks the caller before every tool call that writes, executes or reaches the network, and not before a read inside the working directory (docs/session-protocol.md).",
    gaps: [
      gap(["kimi"], "Kimi's manual mode runs Write and Edit in a Git working directory, WebSearch and FetchURL by itself. The rules that make them ask are `permission.rules` of its config.toml: " +
        "`kimi acp` takes no flag and no environment variable for a rule, and codemux writes the file only in a private Kimi home (a hermetic session, a session with --enable-playwright-mcp, a strict sandbox). " +
        "A plain session runs in the operator's home, so there a write in the working directory and a web call are not asked (live on the test host: no permission_request for Write).",
        "runs Write and Edit in a Git working directory, WebSearch and FetchURL unasked", "src/session/asking-rule.ts", "a session without a private Kimi home"),
      gap(["codex"], "Codex's low level is its on-request approval policy in a read-only sandbox without network: a patch, a write and a network call need an approval, but a command that fits the sandbox executes unasked. " +
        "Its `untrusted` policy would ask for every command outside Codex's own list of reading commands. No live session could show either: on the test host Codex's tools do not start " +
        "(\"failed to spawn code-mode host ... codex-code-mode-host: host executable was not found\").",
        "a command that fits the read-only sandbox executes unasked", "src/session/asking-rule.ts", "a command that fits the read-only sandbox executes unasked"),
    ],
  },
  "session.steer": {
    means: "A `steer` input changes the running turn.",
    gaps: [
      gap(["agy"], `codemux interrupts the running turn and runs the steer text as the next turn for Antigravity as for every agent without a native steer (src/session/overlay.ts). ${AGY_QUOTA}`,
        "no live session", CAPS, "steer: [\"agy\", \"cursor\"]"),
      gap(["cursor"], `codemux interrupts the running turn and runs the steer text as the next turn for Cursor as for every agent without a native steer (src/session/overlay.ts). ${NO_CURSOR}`,
        "no live session", CAPS, "steer: [\"agy\", \"cursor\"]"),
    ],
  },
  "session.steer.first-turn": {
    means: "A `steer` input changes the running turn when that turn is the session's first.",
    gaps: [
      gap(["kimi", "opencode"], STEER_FIRST + "The harness names its session only in the output of a completed turn, so an interrupted first turn leaves no session to resume: " +
        "the session ended with \"the first Kimi turn was interrupted before its session identity was established\" and \"the first turn named no session id\" (live on the test host).",
        "waits for the first turn", CAPS, "STEER_FIRST_TURN_AGENTS"),
      gap(["copilot", "droid", "openhands"], STEER_FIRST + "An interrupt stops the first turn's process before it printed a result, and the driver ends the session: " +
        "\"the turn printed no result object (exited with code 143)\" (live on the test host).",
        "waits for the first turn", CAPS, "STEER_FIRST_TURN_AGENTS"),
      gap(["qwen"], STEER_FIRST + "After an interrupted first turn the next turn fails: Qwen Code exits 1 and prints no result object, because the interrupted turn stored no conversation to resume (live on the test host).",
        "waits for the first turn", CAPS, "STEER_FIRST_TURN_AGENTS"),
      gap(["cline", "gemini"], STEER_FIRST + "After a canceled first prompt the harness has stored no session, and loading it for the next turn fails: " +
        "\"Cline ACP session/load failed: Resource not found\" and \"Gemini ACP session/load failed: Internal error (No previous sessions found for this project.)\" (live on the test host).",
        "waits for the first turn", CAPS, "STEER_FIRST_TURN_AGENTS"),
      gap(["agy"], STEER_FIRST + AGY_QUOTA, "waits for the first turn", CAPS, "STEER_FIRST_TURN_AGENTS"),
      gap(["cursor"], STEER_FIRST + NO_CURSOR, "waits for the first turn", CAPS, "STEER_FIRST_TURN_AGENTS"),
    ],
  },
  "session.user-during-turn": {
    means: "A `user` input sent while a turn runs is queued for the next turn.",
    gaps: [gap(["cursor"], `codemux holds the line and runs it as the next turn for Cursor as for every agent (src/session/overlay.ts). ${NO_CURSOR}`,
      "no live session", CAPS, "user_during_turn: [\"cursor\"]")],
  },
  "session.deltas": {
    means: "The session streams the answer as text deltas.",
    gaps: [
      gap(["aider"], "Aider prints its answer whole, and the session runs it with --no-stream because its analytics name the output tokens only then, so the provider meter sees no streamed response either.",
        "deltas: false", "src/session/aider-session.ts", "\"--no-stream\""),
      gap(["openhands"], "OpenHands prints its answer whole and sends its model requests without `stream`, so the provider meter sees no streamed response either (seen live with OpenHands 1.16.0).",
        "deltas: false", "src/session/meter.ts", "openhands: { usage: true, deltas: false }"),
      gap(["agy"], `Antigravity's stream carries text deltas, and the driver does not emit them. ${AGY_QUOTA}`, "deltas: false", "src/session/agy-session.ts", "deltas: false"),
      gap(["cursor"], `The driver reads Cursor's stream when the turn's process exits. ${NO_CURSOR}`, "deltas: false", "src/session/cursor-session.ts", "deltas: false"),
    ],
  },
  "session.file-changes": {
    means: "The session reports the files a turn changed.",
    gaps: [gap(["cursor"], `codemux derives the changed files from the working directory for Cursor as for every agent without events of its own (src/session/overlay-files.ts). ${NO_CURSOR}`,
      "no live session", CAPS, "file_changes: [\"cursor\"]")],
  },
  "session.usage-stream": {
    means: "The session reports token usage while a turn runs.",
    gaps: [
      gap(["agy"], `Antigravity's stream names each step's usage, and the driver does not emit it. ${AGY_QUOTA}`, "usage_stream: false", "src/session/agy-session.ts", "usage_stream: false"),
      gap(["cursor"], `Cursor's stream names each model call's usage, and the driver reads it when the turn's process exits. ${NO_CURSOR}`,
        "usage_stream: false", "src/session/cursor-session.ts", "usage_stream: false"),
    ],
  },
  "session.usage-stream.own-login": {
    means: "The session reports token usage while a turn runs without a provider override.",
    gaps: [
      gap(["cline", "gemini", "kimi", "droid", "qwen"], OWN_LOGIN_METER +
        "On its own login the harness's session wire names token counts only at the end of a turn, and no setting of the harness puts the meter in front of its own endpoint.",
        "usage_stream: false", "src/session/droid-session.ts", "usage_stream: false"),
      gap(["aider", "goose", "openhands"], OWN_LOGIN_METER +
        "On its own login the harness names token counts only at the end of a turn. A run puts the meter in front of the endpoint the harness's own configuration names (src/own-route.ts); a session does not yet, and the test host has no login of this harness to show it.",
        "usage_stream: false", "src/session/aider-session.ts", "usage_stream: false"),
    ],
  },
  "session.deltas.own-login": {
    means: "The session streams the answer as text deltas without a provider override.",
    gaps: [gap(["droid", "goose", "kimi", "opencode", "qwen"], OWN_LOGIN_METER +
      "On its own login the harness prints each answer as one whole message as the session launches it. A streaming mode of the harness (ACP message chunks on Goose, Kimi, OpenCode and Qwen Code; `--include-partial-messages` on Qwen Code) needs another driver for it.",
      "deltas: false", "src/session/droid-session.ts", "deltas: false")],
  },
  "session.max-budget-usd": {
    means: "A session accepts --max-budget-usd.",
    gaps: [
      // Z.AI is not listed: live on 2026-12-24 (macOS, Claude Code 2.1.337) its session kept the limit through the meter (src/session/session-budget-carriers.ts).
      gap(["pi", "cursor"], "The carrier is implemented and has no live run (src/session/session-budget-carriers.ts): Pi's budget extension on every turn, and Cursor's chat record read while the session lives. " +
        "Neither the test host nor the Mac that proved the Z.AI carrier has a provider login for Pi. On 2026-12-24 a Cursor session on that Mac (Cursor 2026.12.23) stayed under its limit and ended with its reading; no session reached its limit, because a Cursor session's second turn did not end that day, with or without a limit. " + TRY,
        "--max-budget-usd is not supported on a session for", "src/session/session-meter.ts", "--max-budget-usd is not supported on a session for"),
      gap(["agy", "cline", "copilot", "droid", "gemini", "kimi", "qwen"],
        "codemux's provider meter keeps the limit for the whole session on a provider override only; the harness's own login does not pass through the meter on a session.",
        "--max-budget-usd on a session needs a provider override for", "src/session/session-meter.ts", "--max-budget-usd on a session needs a provider override for"),
      gap(["aider", "goose", "openhands"], "The limit is kept on the harness's own login only where its own configuration names an OpenAI-compatible endpoint or selects the OpenAI provider (src/own-route.ts), as on a run: the meter then stands in front of that endpoint for the whole session. With any other provider, and without a model on Aider, the session has no meter and the flag is refused.",
        "--max-budget-usd on a session needs a provider override for", "src/session/session-meter.ts", "--max-budget-usd on a session needs a provider override for"),
    ],
  },
  "session.hermetic.own-login": {
    means: "A hermetic session works on the harness's own login, with no provider override.",
    gaps: [
      gap(["cline"], "Cline's private configuration is built from a provider override only.", "cline --hermetic requires a provider override for the private configuration", "src/adapters/cline.ts", "cline --hermetic requires a provider override for the private configuration"),
    ],
  },
  "session.hermetic.any-cwd": {
    means: "A hermetic session works in a directory that holds project instruction files.",
    gaps: [
      gap(["agy"], "The hermetic agy session needs a clean explicit working directory; the sandbox mounts that hide project files on a run are set up per run.", "agy --hermetic requires an explicit --cwd owned by this run", notes, "Requires a clean explicit working directory and sandbox isolation."),
      gap(["gemini"], "The hermetic Gemini session needs a clean explicit working directory.", "gemini isolation requires an explicit --cwd owned by this run", "src/adapters/gemini.ts", "gemini isolation requires an explicit --cwd owned by this run"),
      gap(["openhands"], "The hermetic OpenHands session needs a clean explicit working directory.", "openhands --hermetic requires an explicit --cwd owned by this run", "src/adapters/openhands.ts", "openhands --hermetic requires an explicit --cwd owned by this run"),
    ],
  },
  "session.private-home.created": {
    means: "A hermetic session has a private home, reported as private_home.",
    gaps: [gap(["qwen"], "The hermetic Qwen session runs in safe mode in the operator's home; private_home is null.", "private_home: null", notes, "The hermetic session runs with an honest null private_home")],
  },
  "session.final.removes-home": {
    means: "--final removes the hermetic session's private home.",
    gaps: [gap(["qwen"], "Qwen keeps no private home, so --final removes nothing.", "private_home: null", notes, "qwen keeps no private home (safe mode is the isolation), so --final decides about nothing")],
  },
  "session.resume.repeated": {
    means: "A session can be resumed any number of times.",
    gaps: [gap(["gemini"], "Gemini 0.60.0 fails session/load with \"Internal error\" on the second resume of any session.", "Internal error", "src/parity/reasons-rebind.ts", "fails session/load")],
  },
  "session.interrupt.keeps-work": {
    means: "An interrupt cancels the turn inside the harness, which stays running and keeps the work done so far.",
    gaps: [
      gap(["agy"], KILL, "interrupted", "src/session/agy-interrupt.ts", "Work in flight is lost with the stopped process."),
      gap(["cursor", "droid", "goose", "kimi", "openhands", "qwen"], KILL, "interrupted", notes, "stops the turn's process"),
    ],
  },
  "session.interrupt.first-turn": {
    means: "An interrupt during the first turn leaves the session open.",
    gaps: [
      gap(["openhands"], "OpenHands names its conversation only when the first turn ends, so an interrupted first turn has no id to resume and ends the session.", "the session ends", notes, "OpenHands names its conversation only when"),
      gap(["goose"], "Goose prints its session id in a startup banner; an interrupt before it is printed ends the session.", "the session ends", notes, "Goose prints its session id in a startup ba"),
      gap(["agy", "kimi"], "An interrupted first turn needs an identified native id; an interrupt before the id is known ends the session.", "the session ends", notes, "an interrupted first turn needs an identified id or a private native index"),
    ],
  },
  "session.rebind-cwd.keeps-native-id": {
    means: "After --rebind-cwd the session keeps the harness's native session id.",
    gaps: [gap(["goose", "gemini", "kimi"], "The harness resumes a session only in the directory it was created in, so codemux copies the session into the new directory under a new native id.",
      "a new native id", "src/parity/reasons-rebind.ts", "goose session import, which creates a session under a new Goose id")],
  },
  "session.harness-home.own-login": {
    means: "--harness-home works on the harness's own login, with no provider override.",
    gaps: [gap(["cline"], "Cline's provider settings file stores API keys beside settings, so a caller-owned home is filled from a provider override only.",
      "requires a provider override", "src/parity/features.ts", "Requires a provider override: Cline's provider settings file stores API keys beside settings.")],
  },
  "session.provider-override.max-output-tokens": { means: "A provider-override session keeps the output token cap.", gaps: capGaps([]) },
  "session.provider-override.max-context-tokens": { means: "A provider-override session keeps the context token cap.", gaps: capGaps([]) },
  "session.sandbox-provider-net.own-login": { means: "A session accepts --sandbox-provider-net on the harness's own login.", gaps: PROVIDER_NET },
  "tui.playwright-mcp": {
    means: "codemux tui accepts --enable-playwright-mcp.",
    gaps: [
      gap(["agy", "droid", "openhands"], "The TUI launch owns no private home to hold the server entry.", "--enable-playwright-mcp is not available in the", "src/adapters/agy.ts", "--enable-playwright-mcp is not available in the"),
      gap(["aider"], "The TUI does not start codemux's tool loop.", "aider --enable-playwright-mcp is available on run and session only", "src/adapters/aider.ts", "--enable-playwright-mcp is available on run and session only"),
      gap(["cursor"], "The TUI carries no per-launch server file.", "cursor --enable-playwright-mcp is available on run and session only", "src/adapters/cursor.ts", "--enable-playwright-mcp is available on run and session only"),
    ],
  },
  "tui.effort.without-model": {
    means: "codemux tui accepts --effort without --model.",
    gaps: [
      gap(["cursor"], "Cursor selects the effort through the model id.", "cursor --effort needs --model with a model family", "src/cursor-effort.ts", "--effort needs --model with a model family"),
      gap(["opencode"], "The OpenCode TUI's effort is set per provider/model selector.", "opencode TUI effort requires an explicit provider/model selector", "src/opencode-tui-effort.ts", "opencode TUI effort requires an explicit provider/model selector"),
    ],
  },
  "tui.max-budget-usd": {
    means: "codemux tui accepts --max-budget-usd.",
    gaps: [
      // Claude Code, Z.AI and Cursor are not listed: live on 2026-12-24 (macOS, Claude Code 2.1.337, Cursor 2026.12.23) each kept the limit on a TUI launch (src/tui-budget.ts).
      gap(["pi"], "The carrier is implemented and has no live run (src/tui-budget.ts): Pi's budget extension. " +
        "Neither the test host nor the Mac that proved the Claude Code, Z.AI and Cursor carriers has a provider login for Pi (on the host its TUI did load the extension). " + TRY,
        "--max-budget-usd is not supported on tui for", "src/tui-meter.ts", "--max-budget-usd is not supported on tui for"),
      gap(["agy", "cline", "copilot", "droid", "gemini", "kimi", "qwen"],
        "codemux's provider meter keeps the limit for the whole TUI launch on a provider override only; the harness's own login does not pass through the meter on a TUI launch.",
        "--max-budget-usd on tui needs a provider override for", "src/tui-meter.ts", "--max-budget-usd on tui needs a provider override for"),
      gap(["aider", "goose", "openhands"], "The limit is kept on the harness's own login only where its own configuration names an OpenAI-compatible endpoint or selects the OpenAI provider (src/own-route.ts), as on a run: the meter then stands in front of that endpoint for the whole TUI launch. With any other provider, and without a model on Aider, the TUI launch has no meter and the flag is refused.",
        "--max-budget-usd on tui needs a provider override for", "src/tui-meter.ts", "--max-budget-usd on tui needs a provider override for"),
    ],
  },
  "tui.operator-customization": {
    means: "A plain codemux tui launch loads the operator's own customization (instructions, skills, hooks, MCP servers), as the harness started by hand does.",
    gaps: [gap(["claude", "zai"], "The default Claude TUI launch carries --safe-mode, which starts with every customization disabled.", "--safe-mode", "src/adapters/claude.ts", "[\"claude\", \"--safe-mode\"]")],
  },
  "tui.provider-override.max-output-tokens": { means: "A provider-override TUI launch keeps the output token cap.", gaps: capGaps([], TUI_CAP_REASON) },
  "tui.provider-override.max-context-tokens": { means: "A provider-override TUI launch keeps the context token cap.", gaps: capGaps(["droid"], TUI_CAP_REASON) },
};
