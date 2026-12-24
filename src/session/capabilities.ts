// The session capabilities of each agent: what its driver does natively,
// and what `session_started` reports once codemux's overlay (overlay.ts)
// is in front of it.
import type { AgentId } from "../types.js";
import type { SessionCapabilities } from "./protocol.js";
import { SESSION_METER_STREAMS, type SessionStreamSource } from "./meter.js";
import { SessionOverlay, overlaySessionCapabilities } from "./overlay.js";
import { agySessionCapabilities } from "./agy-session.js";
import { aiderSessionCapabilities } from "./aider-session.js";
import { claudeSessionCapabilities } from "./claude-session.js";
import { clineSessionCapabilities } from "./cline-session.js";
import { codexSessionCapabilities } from "./codex-session.js";
import { copilotSessionCapabilities } from "./copilot-session.js";
import { cursorSessionCapabilities } from "./cursor-session.js";
import { droidSessionCapabilities } from "./droid-session.js";
import { geminiSessionCapabilities } from "./gemini-session.js";
import { gooseSessionCapabilities } from "./goose-session.js";
import { kimiSessionCapabilities } from "./kimi-session.js";
import { opencodeSessionCapabilities } from "./opencode-session.js";
import { openhandsSessionCapabilities } from "./openhands-session.js";
import { piSessionCapabilities } from "./pi-session.js";
import { qwenSessionCapabilities } from "./qwen-session.js";
import { zaiSessionCapabilities } from "./zai-session.js";

const NATIVE: Record<AgentId, () => SessionCapabilities> = {
  agy: agySessionCapabilities, aider: aiderSessionCapabilities, claude: claudeSessionCapabilities,
  cline: clineSessionCapabilities, codex: codexSessionCapabilities, copilot: copilotSessionCapabilities,
  cursor: cursorSessionCapabilities, droid: droidSessionCapabilities, gemini: geminiSessionCapabilities,
  goose: gooseSessionCapabilities, kimi: kimiSessionCapabilities, opencode: opencodeSessionCapabilities,
  openhands: openhandsSessionCapabilities, pi: piSessionCapabilities, qwen: qwenSessionCapabilities,
  zai: zaiSessionCapabilities,
};

/** Capabilities codemux implements for an agent that no live session of
 * that agent has shown yet. The parity cell stays a gap for them
 * (src/parity/declarations-narrow-session.ts) until one runs. */
export const SESSION_LIVE_UNPROVEN: Partial<Record<keyof SessionCapabilities, readonly AgentId[]>> = {
  user_during_turn: ["cursor"],
  file_changes: ["cursor"],
  steer: ["agy", "cursor"],
};

/** The agents whose first turn a steer may interrupt: a live session
 * showed the conversation resumes after an interrupt there. For the
 * others an interrupt in the first turn ends the session, or the harness
 * has stored nothing to resume, so a steer waits for that turn's end. */
export const STEER_FIRST_TURN_AGENTS: readonly AgentId[] = ["aider", "claude", "goose", "pi", "zai"];

/** What the agent's driver does by itself. */
export const nativeSessionCapabilities = (agent: AgentId): SessionCapabilities => NATIVE[agent]();

/** What a session of this agent reports on `session_started` on a provider
 * override, where the session's meter (meter.ts) adds usage and deltas. */
export const sessionCapabilities = (agent: AgentId): SessionCapabilities => overlaySessionCapabilities(NATIVE[agent](), SESSION_METER_STREAMS[agent]);

/** The same on the harness's own login, where no meter runs. */
export const ownLoginSessionCapabilities = (agent: AgentId): SessionCapabilities => overlaySessionCapabilities(NATIVE[agent]());

/** The overlay of one session, writing to stdout unless a sink is given. */
export function sessionOverlayFor(agent: AgentId, cwd: string, sink?: (line: string) => Promise<void> | void, meter?: SessionStreamSource | null): SessionOverlay {
  return new SessionOverlay({ cwd, native: NATIVE[agent](), meter, steerFirstTurn: STEER_FIRST_TURN_AGENTS.includes(agent), sink: sink ?? ((line: string) => new Promise<void>((done, fail) => {
    process.stdout.write(`${line}\n`, (error) => (error === null || error === undefined ? done() : fail(error)));
  })) });
}
