/**
 * The shared turn-per-process engine's vocabulary (turn-driver-core.ts
 * holds the state and end path, turn-driver-turns.ts the turn
 * machinery, turn-driver.ts the caller edges): the seven-agent id, the
 * unified turn verdict and stream-event shapes every profile maps onto,
 * the per-turn command input, and the driver options record. Pure
 * types, no behavior — split from the core so each module stays small
 * (tests/file-size.test.ts).
 */
import type { AgentId, AutonomyLevel, ReasoningEffort, ResultUsageBlock, ToolSelection } from "../types.js";
import type { SessionCapabilities } from "./protocol.js";
import type { SandboxTrust } from "./registry.js";
import type { SessionPrivateHome } from "./private-home-types.js";
import type { SessionProcess } from "./process.js";

/** How the turn's prompt reaches the harness process. */
export type TurnPromptCarrier = "stdin" | "argv";

/** The agents this engine serves (one profile each,
 * src/session/<agent>-driver.ts). */
export type TurnAgentId =
  | "cline"
  | "cursor"
  | "droid"
  | "pi"
  | "qwen"
  | "gemini"
  | "copilot"
  | "goose"
  | "openhands";

/** The unified verdict a whole-stdout turn parse resolves to. Each
 * agent's profile maps its module's parse onto this shape. */
export interface TurnAgentTurnVerdict {
  answer: string | null;
  usage: ResultUsageBlock;
  /** The model the turn's wire named as served (pi's servedModel),
   * null when none did — the ledger's model_effective. */
  modelEffective: string | null;
  /** The session id the turn's output named, when it carried a usable
   * one (the deferred identity arrives here). */
  sessionId: string | null;
  noSessionId: boolean;
  wrongSession: boolean;
  noWire: boolean;
  /** True when the output itself reports a failed turn (an is_error
   * result object, a failure subtype, a structured stop reason) — the
   * turn fails on the structured report, not just the exit code. */
  failed: boolean;
  failureReason: string | null;
}

/** One line-stream parse result (gemini's stream-json wire). */
export type TurnAgentStreamEvent =
  | { kind: "confirmed"; sessionId: string; model: string | null }
  | { kind: "assistant"; text: string; delta: boolean }
  | {
      kind: "tool_use";
      callId: string;
      name: string;
      input: unknown;
    }
  | { kind: "tool_result"; callId: string; output: unknown; isError: boolean }
  | {
      kind: "error";
      message: string;
      /** True when this error fails the turn (gemini severity "error");
       * false for notices (other severities), which report without
       * failing. */
      failsTurn: boolean;
    }
  | {
      kind: "result";
      usage: ResultUsageBlock;
      failed: boolean;
      failureReason: string | null;
    }
  | { kind: "unknown" }
  | { kind: "grammar_error"; message: string }
  | { kind: "unusable"; excerpt: string; bytes: number };

/** The per-turn provider artifacts the launcher's spawn closure
 * resolves (one adapter prepareRun per turn): droid's BYOK settings
 * file path and entry model id. The other agents' overrides ride the
 * child environment and need no argv. */
export interface TurnProviderExtras {
  sessionDir?: string;
  /** pi: the agent directory whose sessions a moved session is forked from. */
  nativeAgentDir?: string;
  mcpExtensionPath?: string;
  /** pi: the extension that blocks every tool call (--permission-policy deny). */
  denyExtensionPath?: string;
  /** pi: the extension that keeps the session's spend limit (src/pi-launch-budget.ts). */
  budgetExtensionPath?: string;
  /** qwen: --permission-policy deny removes every built-in tool on the turn. */
  denyPolicy?: boolean;
  providerSettingsPath?: string;
  providerModelId?: string;
  geminiHome?: string;
  geminiPolicyPath?: string;
  qwenPlaywrightPath?: string;
  /** openhands: the private persistence directory a plain turn's `--effort` rides (the run's own carrier). */
  openhandsPersistenceDir?: string;
  /** openhands: the session's meter stands in front of the stored endpoint, delivered by LLM_BASE_URL (src/own-route.ts). */
  openhandsOwnRoute?: boolean;
}

/** What one turn's command is built from. */
export interface TurnCommandInput {
  /** Registers cleanup owned by this turn, after process settlement or spawn failure. */
  onSettled?: (cleanup: () => void) => void;
  tools?: ToolSelection;
  sessionDir?: string;
  /** pi: the agent directory whose sessions a moved session is forked from. */
  nativeAgentDir?: string;
  /** Set by the driver on every turn: whether a `--rebind-cwd` move of the
   * session is still to be made (turn-driver-move.ts). Absent on a command
   * built outside a session. */
  movePending?: boolean;
  mcpExtensionPath?: string;
  denyExtensionPath?: string;
  budgetExtensionPath?: string;
  denyPolicy?: boolean;
  /** The prompt, author prefix applied — the stdin payload or the argv
   * tail. */
  text: string;
  /** The session id this turn runs under: the mint (fresh, minted
   * identity), the resumed id, or null while a deferred identity still
   * waits for the first turn's output. */
  sessionId: string | null;
  /** True on a FRESH session's first turn only: a resumed session's
   * first turn in this process still resumes (the flag picks
   * --session-id/--new-session-id vs --resume/-s). */
  firstTurn: boolean;
  /** The session private home's directory, when the session is hermetic
   * and the agent's wire relocates through it; null otherwise. */
  hermeticHome: string | null;
  /** The harness state home of the session (the registry's `harness_home`). */
  harnessHome?: string;
  /** The turn runs inside scode. A harness with a sandbox of its own
   * (Cursor) turns that one off, as its run path does. */
  sandboxed?: boolean;
  /** `--experiment-project-settings`: the turn loads the project's files. */
  projectSettings?: boolean;
  /** Persistent caller root; does not disable native customization. */
  callerHome?: string;
  autonomy: AutonomyLevel;
  /** The session's working directory, which is also the child's; absent
   * on a preview command built outside a session. */
  cwd?: string;
  model?: string;
  effort?: ReasoningEffort;
  /** The per-turn provider artifacts (TurnProviderExtras), flattened. */
  providerSettingsPath?: string;
  providerModelId?: string;
  geminiHome?: string;
  openhandsPersistenceDir?: string;
  openhandsOwnRoute?: boolean;
  geminiPolicyPath?: string;
  qwenPlaywrightPath?: string;
  /** The sandbox-scoped Playwright server reapply (goose's per-turn
   * --with-extension carrier; the session gate refused a non-sandboxed
   * session long before this could be set). */
  playwrightMcp?: boolean;
}

/** The per-agent facts the shared engine runs on. One profile per agent,
 * declared in src/session/<agent>-driver.ts. */
export interface TurnAgentProfile {
  agent: AgentId;
  capabilities: SessionCapabilities;
  /** "minted": codemux mints the id before anything spawns and
   * session_started is announced at run() start (the aider/claude
   * model). "deferred": the first turn's output names the id and the
   * announcement waits for it (the opencode model). */
  identity: "minted" | "deferred";
  promptCarrier: TurnPromptCarrier;
  /** The per-turn argv over the agent's pure session module. */
  buildTurnCommand(input: TurnCommandInput): string[];
  /** The whole-stdout turn parse. Exactly one of parseTurnOutput and
   * parseStreamLine is set: the line-stream wire (gemini) parses per
   * line and emits as the turn runs; the whole-stdout wires parse once
   * at the turn's exit. */
  parseTurnOutput?(stdout: string, knownSessionId: string | null, turn?: { tools?: ToolSelection }): TurnAgentTurnVerdict;
  /** The session id a turn printed before it was stopped, when the
   * harness names it ahead of its result (goose's startup banner). */
  interruptedSessionId?(stdout: string): string | null;
  /** Set by a harness whose resumed turn can run as a fork of the session
   * under a new id of the harness's own (Droid's `exec --fork`): the id the
   * turn's output names when the turn just built was such a fork, else
   * null. The driver then addresses the harness by that id and records it
   * (src/session/turn-driver-move.ts). */
  forkedSessionId?(stdout: string): string | null;
  /** `--rebind-cwd` as a copy under a new native id (turn-driver-move.ts). */
  copyMove?: import("./turn-driver-move.js").TurnCopyMove;
  /** Set by a harness that makes a `--rebind-cwd` move inside a turn of
   * its own (Pi's `--fork`): whether the new directory now holds the
   * session. The driver then records the move as made. */
  moveLanded?(sessionId: string, cwd: string): boolean;
  parseStreamLine?(line: string, knownSessionId: string): TurnAgentStreamEvent;
  /** Set by a whole-stdout wire whose lines name answer text or one model
   * request's usage while the turn runs: what this line tells, emitted at
   * once as `assistant_delta` or `usage`. The buffer still decides the
   * turn's answer, usage and verdict at its exit. */
  peekLine?(line: string): { delta: string } | { usage: ResultUsageBlock } | null;
  /** Set by a line-stream wire whose every turn ends with a `result`
   * event (gemini's stream-json). A turn whose process exits 0 without
   * that event is then a failed turn: the stream was cut short, and its
   * text is not a whole answer. */
  streamEndsWithResult?: boolean;
}

/** The shared engine's options — the opencode driver's options record
 * plus the private-home block the hermetic-capable agents carry (the
 * agy/kimi shape) and the agent profile. */
export interface TurnAgentDriverOptions {
  turnTimeoutMs?: number | null;
  tools?: ToolSelection;
  profile: TurnAgentProfile;
  /** The native session id to resume, or null to start fresh. */
  resumeSessionId: string | null;
  /** The codemux-minted session id for a MINTED identity's fresh
   * session (turn-driver-launch.ts mints it once, so the private home,
   * the registry record, and the first turn's --session-id all name one
   * id). Null for a deferred identity's fresh session — the first
   * turn's output names the harness's own mint — and ignored on a
   * resume, where resumeSessionId carries the recorded id. */
  mintedSessionId?: string | null;
  autonomy: AutonomyLevel;
  model?: string;
  /** The `-m` value as typed when it resolved through `config.models`,
   * else null (design P5) — the ledger's model_alias. */
  modelAlias?: string | null;
  effort?: ReasoningEffort;
  cwd: string;
  hermetic: boolean;
  sandboxed: boolean;
  sandboxTrust: SandboxTrust;
  sandboxNoNet: boolean;
  sandboxBlock?: readonly string[];
  sandboxScrubEnv: boolean;
  sandboxStrict?: boolean;
  sandboxNoLoginStore?: boolean;
  sandboxLoginStore?: boolean;
  passEnv: readonly string[];
  authorPrefix: boolean;
  sessionTimeoutMs: number | null;
  registryPath: string | null;
  registryStartBudget?: { attempts: number; retryMs: number };
  /** Tests only: a shorter lock budget for the end stamp. Unset, the end
   * stamp keeps the registry's full budget, as every other driver's does. */
  registryEndBudget?: { attempts: number; retryMs: number };
  /** The harness state home recorded for this session (§4.8) — the
   * plain-session home; a hermetic session records its settled private
   * home instead (the record and the announcement below). */
  harnessHome: string;
  providerBaseUrl: string | null;
  /** Spawns one turn process. The argv arrives as a builder so the
   * closure can run its per-turn adapter prepareRun (droid's BYOK
   * settings file) FIRST and hand the artifact to the command — the
   * same one-context-per-turn discipline a run launch follows. */
  spawnTurn: (
    buildArgv: (extras: TurnProviderExtras) => string[],
    abandoned?: () => boolean
  ) => Promise<SessionProcess>;
  spawnGraceMs?: number;
  /** The hermetic session's private home (turn-driver-homes.ts), null
   * for a plain session and for the agents whose hermetic mode keeps no
   * session-keyed home (qwen — safe mode needs none, the opencode
   * rule). */
  privateHome: SessionPrivateHome | null;
  /** --final on a hermetic session: the end path removes the private
   * home (both attempts) BEFORE the end stamp releases the record, and
   * only a removal that settled removed makes the resumable verdict say
   * false (the claude/agy rule). */
  final: boolean;
  /** Session state outside `privateHome` that --final removes with it:
   * a strict qwen session's own home (src/qwen-strict-home.ts). The same
   * contract as SessionPrivateHome.remove. */
  finalStateHome?: { readonly dir: string; remove(): boolean } | null;
  projectSettings?: boolean;
  playwrightMcp?: boolean;
  sink?: (line: string) => Promise<void> | void;
}
