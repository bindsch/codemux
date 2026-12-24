/**
 * OpenHands over ACP, for the session's permission channel
 * (acp-ask-driver.ts). Facts read in OpenHands CLI 1.16.0
 * (openhands_cli/acp_impl):
 *
 * - `openhands acp` starts in the always-ask mode unless a flag says
 *   otherwise (agent/launcher.py run_acp_server). Before the agent's
 *   pending actions run, the server sends one `session/request_permission`
 *   whose tool call is a fixed "Confirm Agent Actions" entry of kind
 *   `other` (confirmation.py ask_user_confirmation_acp). The actions
 *   themselves were announced just before as `tool_call` updates
 *   (events/shared_event_handler.py), so the request the caller sees names
 *   the pending call: its title as `tool` and its arguments as `input`,
 *   or all of them under `actions` when several wait.
 * - `session/new` mints a dashed UUID, the conversation id headless mode
 *   prints, and `session/load` reopens a conversation from the same store
 *   (agent/base_agent.py), so a session can be resumed in either mode.
 * - The server never exits by itself (launcher.py waits forever), so the
 *   driver stops it once the prompt's result is in.
 * - Usage is the conversation's saved state, as in headless mode.
 */
import { isCallerHarnessHome } from "./harness-home.js";
import type { AcpAskAgent } from "./acp-ask-driver.js";
import { insideWorkingDirectory } from "./asking-rule.js";
import { acpPermissionSubject } from "./caller-permissions.js";
import { createOpenhandsDriverProfile, turnConversationsDir, ZERO_USAGE } from "./openhands-driver.js";
import { OPENHANDS_CONVERSATION_ID_PATTERN, openhandsCommandAsks } from "./openhands-session.js";
import { openhandsTurnUsage, readOpenhandsConversationUsage } from "../result-envelope/openhands-usage.js";
import type { TurnAgentProfile } from "./turn-driver-types.js";

export const OPENHANDS_ACP: AcpAskAgent = {
  label: "OpenHands",
  idPattern: OPENHANDS_CONVERSATION_ID_PATTERN,
  commandAsks: openhandsCommandAsks,
  staysAfterResult: true,
  subject: (request, calls) => {
    if (calls.length === 0) return acpPermissionSubject(request.toolCall);
    // A call's title is "<tool>: <arguments>: <summary>" (events/shared_event_handler.py): the tool's name is its first part.
    const tool = (call: { name: string }): string => call.name.split(":")[0]!.trim() || "other";
    return { tool: tool(calls[0]!), input: calls.length === 1 ? calls[0]!.input : { actions: calls.map((call) => ({ tool: tool(call), input: call.input })) } };
  },
  // OpenHands has no policy keyed on the tool (always-ask, never, or the model's own risk estimate). The pending
  // actions were announced with an ACP kind (acp_impl/events/utils.py get_tool_kind): `read` is file_editor `view`.
  unasked: (_request, calls, cwd) => calls.length > 0 && calls.every((call) =>
    call.update["kind"] === "think" || (call.update["kind"] === "read" && insideWorkingDirectory(call.input["path"], cwd))),
  readUsage: (sessionId, options) => {
    if (sessionId === null) return ZERO_USAGE;
    const home = isCallerHarnessHome(options.privateHome) || (options.hermetic && options.privateHome !== null) ? options.privateHome!.dir : null;
    return readOpenhandsConversationUsage(sessionId, turnConversationsDir(home, options.harnessHome, process.env));
  },
  turnUsage: openhandsTurnUsage,
};

/** The profile and the ACP facts of one asking session. */
export function createOpenhandsAcp(): { profile: TurnAgentProfile; ask: AcpAskAgent } {
  const { parseTurnOutput: _whole, ...shared } = createOpenhandsDriverProfile();
  return {
    // The same command builder, which names the ACP server for such a session; the prompt goes in as an ACP message.
    profile: { ...shared, promptCarrier: "stdin", parseStreamLine: () => ({ kind: "unknown" }) },
    ask: OPENHANDS_ACP,
  };
}
