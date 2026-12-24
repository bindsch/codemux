// Which turn-engine agents run a session's turns over ACP, and with what
// (acp-ask-mode.ts says when). Kept beside the launcher so its arm table
// stays one branch per agent family (turn-driver-launch.ts).
import type { AgentId } from "../types.js";
import type { AcpAskAgent } from "./acp-ask-driver.js";
import { acpAsks, type AcpAskMode } from "./acp-ask-mode.js";
import { refusedAsUnproven, unprovenNotice } from "../unproven-carriers.js";
import { CURSOR_ACP, CURSOR_ACP_DRIVER_PROFILE } from "./cursor-acp.js";
import { GOOSE_ACP, GOOSE_ACP_DRIVER_PROFILE } from "./goose-acp.js";
import { createOpenhandsAcp } from "./openhands-acp.js";
import type { TurnAgentProfile } from "./turn-driver-types.js";

export { AcpAskSessionDriver } from "./acp-ask-driver.js";
export { prepareOpenhandsAcpSettings } from "./openhands-acp-settings.js";

/** The profile and the ACP facts of an asking session, or null when this session's turns keep the print mode. */
export function acpAskLaunch(agent: AgentId, mode: AcpAskMode, environment: NodeJS.ProcessEnv = process.env): { profile: TurnAgentProfile; ask: AcpAskAgent } | null {
  if (!acpAsks(mode)) return null;
  // Cursor's ACP server has no live session yet (cursor-acp.ts): its turns keep the print mode unless the launch asks to try it.
  if (agent === "cursor" && !refusedAsUnproven("session.permission-channel", "cursor", environment)) {
    console.error(unprovenNotice("session.permission-channel", "cursor"));
    return { profile: CURSOR_ACP_DRIVER_PROFILE, ask: CURSOR_ACP };
  }
  if (agent === "goose") return { profile: GOOSE_ACP_DRIVER_PROFILE, ask: GOOSE_ACP };
  if (agent === "openhands") return createOpenhandsAcp();
  return null;
}
