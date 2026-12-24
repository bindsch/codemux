// The session-capable agent table (design §4.1, §4.5): which agents
// have a session driver, the floor each runs at, and the id shape
// --resume accepts. src/session/cli.ts owns the command;
// session/cli-request.ts refuses an agent outside this table.
import { sessionIdPattern } from "./id-pattern.js";
import { scopedResumePattern } from "./scoped-id.js";
import type { AgentId } from "../types.js";
import { CLINE_SESSION_FLOOR, CLINE_SESSION_ID_PATTERN } from "./cline-session.js";
import {
  CODEX_SESSION_FLOOR,
  CODEX_THREAD_ID_PATTERN,
} from "./codex-session.js";
import { CLAUDE_SESSION_FLOOR } from "./claude-session.js";
import { ZAI_SESSION_FLOOR } from "./zai-session.js";
import {
  AGY_CONVERSATION_ID_PATTERN,
  AGY_SESSION_FLOOR,
} from "./agy-session.js";
import {
  AIDER_SESSION_FLOOR,
  AIDER_SESSION_ID_PATTERN,
} from "./aider-session.js";
import {
  KIMI_SESSION_FLOOR,
  KIMI_SESSION_ID_PATTERN,
} from "./kimi-session.js";
import {
  OPENCODE_SESSION_FLOOR,
  OPENCODE_SESSION_ID_PATTERN,
} from "./opencode-session.js";
import {
  CURSOR_SESSION_FLOOR,
  CURSOR_SESSION_ID_PATTERN,
} from "./cursor-session.js";
import {
  DROID_SESSION_FLOOR,
  DROID_SESSION_ID_PATTERN,
} from "./droid-session.js";
import {
  PI_SESSION_FLOOR,
  PI_SESSION_ID_PATTERN,
} from "./pi-session.js";
import {
  QWEN_SESSION_FLOOR,
  QWEN_SESSION_ID_PATTERN,
} from "./qwen-session.js";
import {
  GEMINI_SESSION_FLOOR,
  GEMINI_SESSION_ID_PATTERN,
} from "./gemini-session.js";
import {
  COPILOT_SESSION_FLOOR,
  COPILOT_SESSION_ID_PATTERN,
} from "./copilot-session.js";
import {
  GOOSE_SESSION_FLOOR,
  GOOSE_SESSION_ID_PATTERN,
} from "./goose-session.js";
import { openhandsSessionFloor, OPENHANDS_CONVERSATION_ID_PATTERN } from "./openhands-session.js";

const UUID_PATTERN = sessionIdPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

/** Agents whose session drivers have landed (design §7). Each later step
 * widens this set; an agent outside it gets a clear usage refusal, never
 * a silent fallback to some other harness. */
export interface SessionAgentSupport {
  floor: string;
  interrupt: boolean;
  /** The id shape --resume accepts for this agent (§4.5). */
  resumePattern: RegExp;
  resumeLabel: string;
  /** Whether the session has a verified native tool-selection carrier. */
  tools: boolean;
  /** Whether the session wire exposes requests the caller can answer. */
  approvals: "ask" | "none";
  /** Harness evidence for a missing ask channel. */
  approvalsNote: string | null;
  /** Native deny rules require an isolated config when there is no ask channel. */
  denyRules?: "hermetic" | "native";
  /** How an agent with an ask channel also carries native deny rules. */
  denyNote?: string;
  /** Whether a verified hermetic SESSION mode exists: a session-lifetime
   * private home that carries the harness's own state across turns and
   * `--resume` (docs/sessions.md, "Hermetic sessions"). The run path's
   * per-run home is not sufficient; this field, not the adapter's run
   * capability, is what the session and its canary judge. */
  hermetic: boolean;
}

/** The agents with a session driver (design §4.1). Exported for the
 * `sessions` capability label `codemux list` and `doctor` print and the
 * documentation test that keeps docs/sessions.md's agent list equal to
 * this set. */
export const SESSION_AGENTS: Readonly<Partial<Record<AgentId, SessionAgentSupport>>> = {
  cline: {
    floor: CLINE_SESSION_FLOOR, interrupt: true, resumePattern: scopedResumePattern("cline", CLINE_SESSION_ID_PATTERN),
    resumeLabel: "Cline timestamp_nanoid_cli identity", tools: true, hermetic: true,
    approvals: "ask", denyRules: "native", approvalsNote: null,
    denyNote: "ACP permission requests go to the caller where --auto-approve is off (--auto low and read-only); medium and high enable native automatic approval, and --permission-policy deny disables it and answers every request",
  },
  openhands: {
    // OpenHands 1.16.0 entrypoint.py: "Conversation ID:" and --resume.
    // Caller-owned roots use the in-tree headless conversation driver.
    floor: openhandsSessionFloor(), interrupt: true,
    resumePattern: OPENHANDS_CONVERSATION_ID_PATTERN,
    resumeLabel: "OpenHands conversation UUID", tools: true,
    // Headless confirms nothing, so a turn at --auto low runs over ACP
    // (src/session/openhands-acp.ts); deny plants a PreToolUse hook in the
    // hermetic home (src/session/openhands-home.ts).
    approvals: "ask", denyRules: "hermetic", approvalsNote: null,
    denyNote: "at --auto low a turn runs over `openhands acp`, whose always-ask mode sends a permission request before the agent's actions (1.16.0); " +
      "headless mode uses NeverConfirm, so the native deny rule is a PreToolUse hook in the hermetic session home",
    // A session-lifetime private HOME under ~/.openhands/.codemux-hermetic.
    hermetic: true,
  },
  claude: {
    approvals: "ask",
    approvalsNote: null,
    floor: CLAUDE_SESSION_FLOOR,
    interrupt: true,
    resumePattern: UUID_PATTERN,
    resumeLabel: "UUID",
    tools: true,
    hermetic: true,
  },
  codex: {
    approvals: "ask",
    approvalsNote: null,
    floor: CODEX_SESSION_FLOOR,
    interrupt: true,
    resumePattern: CODEX_THREAD_ID_PATTERN,
    resumeLabel: "codex thread id",
    // Native config is reapplied on start/resume; writable levels use a model catalog.
    tools: true,
    hermetic: true,
  },
  zai: {
    approvals: "ask",
    approvalsNote: null,
    floor: ZAI_SESSION_FLOOR,
    interrupt: true,
    // The claude-family id shape: zai pins the same --session-id UUIDs
    // (same binary); a claude-created id matches the pattern but the
    // registry's agent match refuses it (§4.8).
    resumePattern: UUID_PATTERN,
    resumeLabel: "UUID",
    // Reapply the native --tools choice on every fresh or resumed process.
    tools: true,
    hermetic: true,
  },
  agy: {
    // agy 1.5.3, bin/agy: "Print mode: soft-denying tool confirmation %q at step %d";
    // "--dangerously-skip-permissions set, auto-approving all tool permissions".
    approvals: "none",
    approvalsNote: "no permission channel: print mode soft-denies confirmations it cannot show; " +
      "--dangerously-skip-permissions approves tools unless denied by rules; " +
      "stream-json carries no request (agy 1.5.3)",
    denyRules: "hermetic",
    floor: AGY_SESSION_FLOOR,
    // The stream input loop has no cancel frame: an interrupt stops the
    // process and the conversation continues in a new one (agy-interrupt.ts).
    interrupt: true,
    // No live conversation id was ever recorded (the fixture's frame
    // carries an empty one), so the pattern accepts the registry's own
    // id class — see agy-session.ts.
    resumePattern: AGY_CONVERSATION_ID_PATTERN,
    resumeLabel: "agy conversation id",
    // `--tools none` denies every action family through --settings on
    // the session's process, fresh or resumed (agy-session.ts); it needs
    // the hermetic session's private settings (cli-request.ts).
    tools: true,
    hermetic: true,
  },
  opencode: {
    // opencode 1.19.5, bin/opencode run handler: permission.asked replies "once" with
    // --auto, otherwise "reject" and "auto-rejecting"; neither reaches JSON output.
    // A turn at --auto low runs over ACP instead (src/session/opencode-ask-driver.ts).
    approvals: "ask", approvalsNote: null,
    denyNote: "at --auto low a turn runs over `opencode acp`, which sends each permission.asked question to the caller (1.19.5); " +
      "opencode run answers them itself, once under --auto and reject otherwise, so the deny policy is a native rule in the hermetic per-turn config",
    denyRules: "hermetic",
    floor: OPENCODE_SESSION_FLOOR,
    // Interruption stops the current child. The next turn resumes its
    // native session ID after that child settles.
    interrupt: true,
    resumePattern: OPENCODE_SESSION_ID_PATTERN,
    resumeLabel: "opencode session id",
    tools: true,
    hermetic: true,
  },
  aider: {
    // aider 0.86.2, aider/io.py:807-870 confirm_ask: "(Y)es/(N)o";
    // self.yes True selects "y", False selects "n". No machine request frame.
    // At --auto low the driver reads each question from stdout and forwards it to the caller (aider-ask.ts).
    approvals: "ask", approvalsNote: null,
    floor: AIDER_SESSION_FLOOR,
    // Interruption stops the child and rolls back only its current history delta.
    interrupt: true,
    resumePattern: AIDER_SESSION_ID_PATTERN,
    resumeLabel: "UUID",
    tools: true,
    // The session-lifetime form of the run path's verified hermetic mode
    // (src/aider-hermetic.ts): a private home under
    // `~/.aider/.codemux-hermetic/session-<id>`, opened settled (the id
    // is codemux-minted), carrying the history file flat inside it and
    // the HOME redirect on every turn's argv (cli-drivers.ts,
    // aider-session.ts) — across turns and --resume, removed by --final
    // or the dead-owner sweep.
    hermetic: true,
  },
  kimi: {
    // kimi 2.5.2, bin/kimi runV2Print: nonInteractive: true, setMode("auto");
    // user-configured-deny precedes auto-mode-approve in AgentPermissionPolicyService.
    // A turn at --auto low runs over ACP instead (src/session/kimi-ask-driver.ts).
    approvals: "ask", approvalsNote: null,
    denyNote: "at --auto low a turn runs over `kimi acp`, whose default mode asks before a call that needs approval (2.10.0); " +
      "headless kimi (--prompt) forces permission mode auto and approves every tool except configured deny rules, so the deny policy is a native rule in the hermetic session home",
    denyRules: "hermetic",
    floor: KIMI_SESSION_FLOOR,
    // The supervisor stops one turn child and resumes the native session.
    interrupt: true,
    resumePattern: KIMI_SESSION_ID_PATTERN,
    resumeLabel: "kimi session id",
    tools: true,
    hermetic: true,
  },
  cursor: {
    approvals: "none",
    approvalsNote: "no permission channel: the headless loop answers interaction queries " +
      "itself (ask-question gets \"Questions skipped in headless mode\", switch-mode " +
      "\"Switch mode requires approval\", 1706.index.js offset 766086); the autonomy " +
      "boundary is set at spawn via --mode/--auto-review/--force (2026.11.05)",
    floor: CURSOR_SESSION_FLOOR,
    // One --print process per turn, prompt on stdin: an interrupt stops
    // that process and its tool commands, and the next turn resumes the chat.
    interrupt: true,
    resumePattern: CURSOR_SESSION_ID_PATTERN,
    resumeLabel: "UUIDv4",
    // --permission-policy deny removes the tools on every turn, with the
    // --allowed-tools carrier of --tools none (src/session/cursor-driver.ts).
    denyRules: "native",
    // The run path's --allowed-tools allowlist reapplies on every turn
    // (src/session/cursor-session.ts), so a resumed session keeps the
    // tool set the first turn promised.
    tools: true,
    // The run path's private HOME (src/cursor-hermetic.ts), held for the
    // session's lifetime.
    hermetic: true,
  },
  droid: {
    // At --auto low a turn runs on the JSON-RPC wire, where Droid sends droid.request_permission (src/session/droid-ask-driver.ts).
    approvals: "ask", approvalsNote: null,
    floor: DROID_SESSION_FLOOR,
    // One exec process per turn, prompt on stdin (§3.4): an interrupt
    // stops the process and the next turn resumes the session.
    interrupt: true,
    resumePattern: DROID_SESSION_ID_PATTERN,
    resumeLabel: "droid session id",
    // --permission-policy deny removes the tools on every turn, with the
    // --only-tools carrier of --tools none (src/session/droid-driver.ts).
    denyRules: "native",
    // The run path's --only-tools carrier reapplies on every turn
    // (src/session/droid-session.ts), so a resumed session keeps the
    // tool set the first turn promised.
    tools: true,
    // The run path's HOME redirect (src/droid-hermetic.ts), held for the
    // session's lifetime under the registry-keyed private home.
    hermetic: true,
  },
  pi: {
    approvals: "ask", approvalsNote: null,
    // An extension that blocks every tool call, plain or hermetic (pi-deny.ts).
    denyRules: "native",
    denyNote: "at --auto low a codemux extension asks the caller before a tool call the level does not allow (pi-ask.ts); " +
      "--permission-policy deny loads an extension that blocks every tool call",
    floor: PI_SESSION_FLOOR,
    // The native RPC abort command preserves the session after interruption.
    interrupt: true,
    resumePattern: PI_SESSION_ID_PATTERN,
    resumeLabel: "pi session id",
    tools: true,
    // The run path's PI_CODING_AGENT_DIR relocation (src/pi-provider.ts),
    // held for the session's lifetime.
    hermetic: true,
  },
  qwen: {
    approvals: "ask", approvalsNote: null,
    // A deny session excludes every built-in tool on each turn (--exclude-tools)
    // and every MCP server (--allowed-mcp-server-names, no --mcp-config).
    denyRules: "native",
    denyNote: "at --auto low a turn runs on the stream-json input wire, where qwen sends a can_use_tool control request " +
      "for each call its approval mode leaves open (0.24.0); --permission-policy deny removes the tools instead",
    floor: QWEN_SESSION_FLOOR,
    // One-shot process per turn: an interrupt stops that process and the
    // next turn resumes the native session (turn-driver.ts stopTurnChild).
    interrupt: true,
    resumePattern: QWEN_SESSION_ID_PATTERN,
    resumeLabel: "UUID",
    // The run path's --exclude-tools carrier reapplies on every turn.
    tools: true,
    // Safe mode is always on and is the whole hermetic claim
    // (adapters/qwen.ts): no session-keyed state exists to relocate, so
    // the session runs hermetic with no private home — the opencode
    // rule, an honest null private_home.
    hermetic: true,
  },
  gemini: {
    approvals: "ask", approvalsNote: null,
    denyNote: "ACP confirmations go to the caller where the approval mode asks (--auto low); a native policy file prevents automatic approvals in hermetic deny sessions",
    denyRules: "hermetic",
    floor: GEMINI_SESSION_FLOOR,
    // Gemini 0.60.0 ACP session/cancel interrupts the active native prompt.
    interrupt: true,
    resumePattern: GEMINI_SESSION_ID_PATTERN,
    resumeLabel: "UUID",
    tools: true,
    // The run path's GEMINI_CLI_HOME redirect (src/gemini-hermetic.ts),
    // held for the session's lifetime.
    hermetic: true,
  },
  copilot: {
    approvals: "ask", approvalsNote: null,
    denyNote: "native permission requests go to the caller where the session's own grants leave them open (--auto low: everything but reads); --permission-policy deny answers every request",
    denyRules: "native",
    floor: COPILOT_SESSION_FLOOR,
    interrupt: true,
    resumePattern: COPILOT_SESSION_ID_PATTERN,
    resumeLabel: "UUID",
    tools: true,
    // The run path's COPILOT_HOME redirect (src/copilot-hermetic.ts),
    // held for the session's lifetime.
    hermetic: true,
  },
  goose: {
    // A turn at --auto low runs over ACP (src/session/goose-acp.ts).
    approvals: "ask", approvalsNote: null,
    // Chat mode, where Goose executes no tool, on every turn of a deny session.
    denyRules: "native",
    denyNote: "at --auto low a turn runs over `goose acp`, where the approve mode asks the caller before every tool call (1.50.1); " +
      "--permission-policy deny runs every turn in chat mode instead, where Goose executes no tool",
    floor: GOOSE_SESSION_FLOOR,
    // One `goose run` process per turn: an interrupt stops that process
    // and the next turn resumes the native session.
    interrupt: true,
    // Goose mints its date_time id; the driver adopts it from the first
    // turn's output object (the opencode model).
    resumePattern: scopedResumePattern("goose", GOOSE_SESSION_ID_PATTERN),
    resumeLabel: "goose session id",
    // The run path's --no-profile carrier reapplies on every turn
    // (src/session/goose-session.ts), so a resumed session keeps the
    // tool set the first turn promised.
    tools: true,
    // The run path's GOOSE_PATH_ROOT/XDG redirect (src/goose-hermetic.ts),
    // held for the session's lifetime; requires the provider override
    // (nothing can ride into the empty home).
    hermetic: true,
  },
};
