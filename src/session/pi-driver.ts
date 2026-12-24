/**
 * The pi agent's turn-per-process profile (turn-driver-core.ts): a
 * codemux-minted identity carried on EVERY turn (`--session-id <mint>`,
 * never --resume — pi opens the id or creates it), the prompt on stdin,
 * and the json-mode envelope's header line naming the session
 * (src/session/pi-session.ts). A hermetic session runs every turn with
 * --no-context-files and the PI_CODING_AGENT_DIR redirect at the session
 * home (turn-driver-homes.ts).
 */

import { piMoveLanded, piRebindPlan, setAsidePiSession } from "./pi-rebind.js";
import { CWD_REBIND, NATIVE_SESSION } from "./rebind-state.js";
import type { TurnAgentProfile, TurnCommandInput } from "./turn-driver-core.js";
import type { ToolSelection } from "../types.js";
import { parsePiResultEnvelope } from "../result-envelope/pi.js";
import { piSessionHermeticAssignments } from "./turn-driver-homes.js";
import {
  buildPiSessionCommand,
  parsePiSessionTurn,
  piSessionCapabilities,
} from "./pi-session.js";

/** The shared launcher's pi fields. Optional until the shared plumbing lands. */
export interface PiTurnCommandInput extends TurnCommandInput {
  tools?: ToolSelection;
  sessionDir?: string;
  mcpExtensionPath?: string;
  denyExtensionPath?: string;
  budgetExtensionPath?: string;
}

/** The pi agent directory of the last turn command built: where
 * `moveLanded` looks for the forked session file. */
let turnAgentDir: string | undefined;

/** The directories the record says the session is in, newest first: the
 * directory this resume moved the record from, then the directory the
 * resume claim kept in the native-session file. */
const moveSources = (): Array<string | null | undefined> =>
  [CWD_REBIND.from, NATIVE_SESSION.movePending ? NATIVE_SESSION.cwd : null];

export function buildPiDriverTurnCommand(input: PiTurnCommandInput): string[] {
  if (input.sessionId === null) {
    throw new Error("the minted pi identity names its id before any turn");
  }
  turnAgentDir = input.hermeticHome ?? input.nativeAgentDir;
  // A move stays pending until a turn has forked the session file, over
  // any number of resumes (review 9 S1). The record of the move decides
  // whether this turn forks, never a file in the new directory alone: a
  // directory the session was in before still holds its older copy
  // (review 21). Once the driver recorded the move, nothing is forked.
  let forkFrom: string | null = null;
  if (input.movePending !== false) {
    const plan = piRebindPlan(input.sessionId, moveSources(), input.cwd, turnAgentDir);
    // Only a turn of the driver renames; a preview command reads. pi
    // refuses --fork while the directory holds the id, so an older copy
    // is set aside first and stays beside the fork under another name.
    if (input.movePending === true) for (const path of plan.stale) setAsidePiSession(path);
    forkFrom = plan.source;
  }
  return buildPiSessionCommand({
    sessionId: input.sessionId,
    ...(forkFrom === null ? {} : { forkFrom }),
    sessionDir: input.sessionDir,
    mcpExtensionPath: input.mcpExtensionPath,
    denyExtensionPath: input.denyExtensionPath,
    budgetExtensionPath: input.budgetExtensionPath,
    autonomy: input.autonomy,
    tools: input.tools,
    model: input.model,
    providerModelId: input.providerModelId,
    effort: input.effort,
    hermetic: input.hermeticHome !== null,
    projectSettings: input.projectSettings === true,
    hermeticEnvAssignments:
      input.hermeticHome === null
        ? undefined
        : piSessionHermeticAssignments(input.hermeticHome),
  });
}

export const PI_DRIVER_PROFILE: TurnAgentProfile = {
  agent: "pi",
  capabilities: piSessionCapabilities(),
  identity: "minted",
  promptCarrier: "stdin",
  buildTurnCommand: buildPiDriverTurnCommand,
  moveLanded: (sessionId, cwd) => turnAgentDir !== undefined && piMoveLanded(sessionId, moveSources(), cwd, turnAgentDir),
  // Pi 0.85.1 RPC: `message_update` carries `assistantMessageEvent`
  // `{type:"text_delta",delta}` per streamed piece, and an assistant
  // `message_end` the usage of that model request.
  peekLine: (line) => {
    if (!line.startsWith('{"type":"message_')) return null;
    let event: { type?: unknown; assistantMessageEvent?: { type?: unknown; delta?: unknown }; message?: { role?: unknown } };
    try { event = JSON.parse(line) as typeof event; } catch { return null; }
    const piece = event.assistantMessageEvent;
    if (event.type === "message_update" && piece?.type === "text_delta" && typeof piece.delta === "string" && piece.delta !== "") return { delta: piece.delta };
    if (event.type !== "message_end" || event.message?.role !== "assistant") return null;
    const usage = parsePiResultEnvelope(line)?.usage;
    return usage === undefined || usage === null ? null : { usage };
  },
  parseTurnOutput: (stdout, knownSessionId) => {
    const parsed = parsePiSessionTurn(stdout, { knownSessionId });
    // Json mode keeps the process exit 0 for stopReason failures, so the
    // structured report is the verdict (the module's pin).
    const failed =
      parsed.stopReason === "error" || parsed.stopReason === "aborted" ||
      parsed.errorText !== null;
    return {
      answer: parsed.answer,
      usage: parsed.usage,
      modelEffective: parsed.servedModel,
      sessionId: parsed.sessionId,
      noSessionId: parsed.noSessionId,
      wrongSession: parsed.wrongSession,
      noWire: parsed.noWire,
      failed,
      failureReason: parsed.errorText ?? parsed.stopReason,
    };
  },
};
