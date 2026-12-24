/**
 * The cursor agent's turn-per-process profile (turn-driver-core.ts): a
 * codemux-minted UUIDv4 identity claimed on the fresh turn
 * (--new-session-id) and resumed on every later one (--resume), the
 * prompt on stdin, and the one result line of
 * `--output-format stream-json` as the turn's whole verdict
 * (src/session/cursor-session.ts). A hermetic session keeps the run path's
 * private HOME for its lifetime (src/cursor-hermetic.ts).
 */

import { cursorEffortModel } from "../cursor-effort.js";
import { emptyUsage } from "../result-envelope.js";
import type { TurnAgentProfile } from "./turn-driver-core.js";
import {
  buildCursorSessionCommand,
  cursorSessionCapabilities,
  parseCursorSessionTurn,
} from "./cursor-session.js";
import { CURSOR_COPY_MOVE } from "./cursor-rebind.js";

export const CURSOR_DRIVER_PROFILE: TurnAgentProfile = {
  agent: "cursor",
  capabilities: cursorSessionCapabilities(),
  identity: "minted",
  promptCarrier: "stdin",
  // `--rebind-cwd`: the chat store is copied to the new directory's hash.
  copyMove: CURSOR_COPY_MOVE,
  buildTurnCommand: (input) => {
    if (input.sessionId === null) {
      throw new Error("the minted cursor identity names its id before any turn");
    }
    return buildCursorSessionCommand({
      autonomy: input.autonomy,
      sessionId: input.sessionId,
      startSession: input.firstTurn,
      // The effort rides the model id, as on the run path (src/cursor-effort.ts).
      model: cursorEffortModel(input.model, input.effort),
      ...(input.sandboxed === true ? { sandboxed: true } : {}),
      ...(input.hermeticHome === null ? {} : { hermeticHome: input.hermeticHome }),
      ...(input.projectSettings === true ? { projectSettings: true } : {}),
      // `--tools none` reapplies on every turn (the run path's
      // --allowed-tools carrier, so a resumed session keeps the tool set
      // the first turn promised).
      // Under --permission-policy deny the same allowlist applies whatever
      // the caller's tool selection: Cursor has no permission channel to
      // answer, so the policy removes the tools (the droid rule).
      ...(input.denyPolicy === true ? { tools: "none" as const } : input.tools !== undefined ? { tools: input.tools } : {}),
      ...(input.playwrightMcp === true && input.denyPolicy !== true ? { playwrightMcp: true } : {}),
    });
  },
  parseTurnOutput: (stdout, knownSessionId) => {
    if (knownSessionId === null) {
      // The minted identity is never null at a turn's exit; a null here
      // is the driver's own contract broken.
      return {
        answer: null,
        usage: emptyUsage(),
        modelEffective: null,
        sessionId: null,
        noSessionId: true,
        wrongSession: false,
        noWire: false,
        failed: true,
        failureReason: null,
      };
    }
    const parsed = parseCursorSessionTurn(stdout, { sessionId: knownSessionId });
    return {
      answer: parsed.answer,
      usage: parsed.usage,
      modelEffective: null,
      sessionId: parsed.sessionId,
      noSessionId: parsed.noSessionId,
      wrongSession: parsed.wrongSession,
      noWire: parsed.noWire,
      failed: parsed.failed,
      failureReason: parsed.failureReason,
    };
  },
};
