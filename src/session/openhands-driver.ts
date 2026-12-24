/**
 * The openhands agent's turn-per-process profile (turn-driver-core.ts):
 * one headless run per caller input, the prompt in a per-turn task file
 * (the run path's carrier — openhands has no stdin transport, so the
 * engine's stdin writer must not run), the json event stream as the
 * turn's verdict, and the deferred identity — the first turn's tail
 * names the conversation (`Conversation ID: <hex>`), every later turn
 * resumes it with `--resume <dashed>`.
 *
 * The task file's lifecycle: buildTurnCommand writes it (the run path's
 * own writeOpenhandsTaskFile — 0600, exclusive, swept, exit-hooked), and
 * the turn's process settlement finalizes it. A failed spawn also runs
 * that turn's cleanup; the exit hook retries a refused removal.
 *
 * A hermetic session carries the private home's env prefix on every
 * turn (openhands-session.ts), the same redirect the run path carries.
 */

import type { TurnAgentProfile } from "./turn-driver-core.js";
import {
  buildOpenhandsSessionCommand,
  buildOpenhandsAcpCommand,
  parseOpenhandsSessionTurn,
  openhandsSessionCapabilities,
} from "./openhands-session.js";
import { acpAsks } from "./acp-ask-mode.js";
import { writeOpenhandsTaskFile } from "../openhands-task-file.js";
import { loginHome } from "../harness-health.js";
import { openhandsDirs } from "../harness-state-roots.js";
import { join } from "node:path";
import { openhandsStreamAction } from "../openhands-agent-settings.js";
import { openhandsToolsNoneTurnFailure } from "./openhands-turn.js";
import { emptyUsage } from "../result-envelope.js";
import type { ResultUsageBlock } from "../types.js";
import { openhandsTurnUsage, readOpenhandsConversationUsage } from "../result-envelope/openhands-usage.js";

/**
 * Turn usage. OpenHands prints no token counts; the conversation's saved
 * state holds the counts accumulated over the whole conversation. The
 * turn's command builder records where that state lives and what it held
 * before the turn, and the turn's parse subtracts it from what it holds
 * afterwards. One driver runs one turn at a time, so one pending reading
 * per profile is enough (createOpenhandsDriverProfile).
 */
export const ZERO_USAGE: ResultUsageBlock = { ...emptyUsage(), input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, total_tokens: 0 };

/** The conversations directory a turn writes: the private home's, the
 * caller home's, or the operator's. A plain session's recorded store IS
 * the operator's conversations directory as the child resolves it
 * (src/harness-state-roots.ts sessionStoreRoot), so the turn reads that. */
export function turnConversationsDir(home: string | null | undefined, store: string | undefined, environment: NodeJS.ProcessEnv): string {
  if (home != null) return join(home, ".openhands", "conversations");
  return store ?? openhandsDirs(environment, loginHome(environment)).conversations;
}

/** One profile with a pending reading of its own. A session driver takes
 * a new one (turn-driver-launch.ts), so two drivers in one process never
 * subtract each other's counts. */
export function createOpenhandsDriverProfile(): TurnAgentProfile {
  let pendingUsage: { conversations: string; before: ResultUsageBlock | null } | null = null;
  return {
  agent: "openhands",
  capabilities: openhandsSessionCapabilities(),
  identity: "deferred",
  // The prompt rides the task file, never argv text and never stdin
  // (openhands reads no stdin): the engine's stdin writer must not run,
  // and the argv the builder returns carries the file's path alone. The
  // argv carrier's deliverability bound (32 KiB) is the price of that
  // choice — the run path's file carrier is unbounded, and a session
  // turn above the bound is refused as text_too_long rather than
  // silently lost to a pipe the child never reads.
  promptCarrier: "argv",
  buildTurnCommand: (input) => {
    if (input.sessionId === null && !input.firstTurn) {
      throw new Error("a resumed openhands turn names the conversation it resumes");
    }
    // The same home and endpoint rules for the headless turn and the ACP turn.
    const conversations = turnConversationsDir(input.hermeticHome ?? input.callerHome, input.harnessHome, process.env);
    const carriers = {
      // A hermetic turn always rides the override (the run path's rule:
      // the private home carries no settings).
      // So does a turn behind the session's own-route meter: LLM_BASE_URL is read only with the flag.
      overrideWithEnv: input.callerHome !== undefined || input.model !== undefined ||
        input.hermeticHome !== null || input.openhandsOwnRoute === true,
      ...(input.hermeticHome !== null ? { hermeticHome: input.hermeticHome }
        : input.openhandsPersistenceDir !== undefined && input.callerHome === undefined ? { plainPersistence: { dir: input.openhandsPersistenceDir, conversations } } : {}),
    };
    // An asking turn (acp-ask-mode.ts) writes no task file: its prompt is an ACP message.
    // Its settings file may sit in a private persistence directory beside a caller-owned home too (openhands-acp-settings.ts).
    if (acpAsks(input)) {
      return buildOpenhandsAcpCommand({ ...carriers, ...(input.hermeticHome === null && input.openhandsPersistenceDir !== undefined
        ? { plainPersistence: { dir: input.openhandsPersistenceDir, conversations } } : {}) });
    }
    const taskFile = writeOpenhandsTaskFile(
      join(input.callerHome ?? loginHome(process.env), ".openhands"),
      input.text
    );
    input.onSettled?.(() => taskFile.finalize());
    pendingUsage = { conversations, before: input.firstTurn || input.sessionId === null
      ? ZERO_USAGE : readOpenhandsConversationUsage(input.sessionId, conversations) };
    return buildOpenhandsSessionCommand({
      firstTurn: input.firstTurn,
      conversationId: input.sessionId,
      taskFile: taskFile.path,
      ...carriers,
    });
  },
  parseTurnOutput: (stdout, knownSessionId, turn) => {
    const parsed = parseOpenhandsSessionTurn(stdout, {
      knownConversationId: knownSessionId,
    });
    const pending = pendingUsage;
    pendingUsage = null;
    if (pending !== null && parsed.conversationId !== null) {
      parsed.usage = openhandsTurnUsage(pending.before, readOpenhandsConversationUsage(parsed.conversationId, pending.conversations));
    }
    // The run path's rule: a `--tools none` turn had no tool to call, so an
    // action in its event stream fails the turn instead of completing it.
    const action = turn?.tools === "none" ? openhandsStreamAction(stdout) : null;
    if (action !== null) {
      return { answer: parsed.answer, usage: parsed.usage, modelEffective: null, sessionId: parsed.conversationId,
        noSessionId: parsed.noConversationId, wrongSession: parsed.wrongConversation, noWire: parsed.noWire,
        failed: true, failureReason: openhandsToolsNoneTurnFailure(action) };
    }
    return {
      answer: parsed.answer,
      usage: parsed.usage,
      modelEffective: null,
      sessionId: parsed.conversationId,
      noSessionId: parsed.noConversationId,
      wrongSession: parsed.wrongConversation,
      noWire: parsed.noWire,
      failed: parsed.failed,
      failureReason: parsed.failureReason,
    };
  },
  };
}

/** The shared profile: the table entry and the stateless uses (previews, capabilities). */
export const OPENHANDS_DRIVER_PROFILE: TurnAgentProfile = createOpenhandsDriverProfile();
