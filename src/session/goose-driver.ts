/**
 * The goose agent's turn-per-process profile (turn-driver-core.ts): the
 * identity deferred to the first turn's startup banner (the opencode
 * model — goose mints its date-counter id, codemux scopes it with a UUID), the prompt
 * as the argv tail (`-t`), and `goose run --output-format json` per turn
 * with the `--resume --session-id <id>` pair on every resumed one
 * (src/session/goose-session.ts). A hermetic session REQUIRES the
 * provider override (turn-driver-homes.ts refuses without it — the
 * config file cannot ride into an empty home) and runs every turn under
 * the GOOSE_PATH_ROOT/XDG redirect at the session home. The GOOSE_*
 * turn environment rides the child environment through the per-turn
 * adapter chain, never argv.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loginHome } from "../harness-health.js";
import { gooseDataDir } from "../harness-state-roots.js";
import type { TurnAgentProfile, TurnCommandInput } from "./turn-driver-core.js";
import type { MoveRun } from "./turn-driver-move.js";
import { gooseSessionHermeticAssignments } from "./turn-driver-homes.js";
import { gooseBannerSessionId } from "../goose-answer.js";
import { acpAsks } from "./acp-ask-mode.js";
import {
  buildGooseExportCommand,
  buildGooseImportCommand,
  gooseImportedSessionId,
  retargetGooseExport,
  buildGooseSessionCommand,
  buildGooseAcpCommand,
  gooseSessionCapabilities,
  parseGooseSessionTurn,
} from "./goose-session.js";

const moveAssignments = (input: TurnCommandInput): readonly string[] | undefined =>
  input.hermeticHome === null ? undefined : gooseSessionHermeticAssignments(input.hermeticHome, input.projectSettings === true);

/** The directory Goose keeps this session's state in, which every sandbox
 * mode lets it read: the session's private or caller-supplied home, else
 * Goose's own data directory (the one src/sandbox-runtime-grants.ts
 * grants, where its session store already holds the conversation). */
export function gooseMoveParent(input: Pick<TurnCommandInput, "hermeticHome" | "callerHome">, environment: NodeJS.ProcessEnv = process.env): string {
  // The XDG root alone: it always reaches the child, and the directory
  // the sandbox grants does not follow GOOSE_PATH_ROOT.
  return input.hermeticHome ?? input.callerHome ??
    gooseDataDir({ XDG_DATA_HOME: environment.XDG_DATA_HOME }, loginHome(environment));
}

/** `--rebind-cwd` on Goose (turn-driver-move.ts): export, name the new
 * directory in codemux's copy of the document, import. The import takes a
 * file. It holds the conversation, so it never goes into the working
 * directory, where a killed codemux would leave it in the project tree
 * (review 9 S3): it is written 0600 in a directory codemux creates 0700
 * under gooseMoveParent, and the directory is removed after the import. */
async function copyGooseSession(run: MoveRun, target: { sessionId: string; cwd: string }): Promise<string | null> {
  const exported = await run("export", (input) => buildGooseExportCommand(target.sessionId, moveAssignments(input)));
  if (exported === null) return null;
  const document = retargetGooseExport(exported, target.cwd);
  let directory: string | null = null;
  let imported: string | null;
  try {
    imported = await run("import", (input) => {
      if (directory === null) {
        const parent = gooseMoveParent(input);
        mkdirSync(parent, { recursive: true, mode: 0o700 });
        directory = mkdtempSync(join(parent, "codemux-session-move-"));
        writeFileSync(join(directory, "session.json"), document, { flag: "wx", mode: 0o600 });
      }
      return buildGooseImportCommand(join(directory, "session.json"), moveAssignments(input));
    });
  } finally {
    if (directory !== null) rmSync(directory, { recursive: true, force: true });
  }
  if (imported === null) return null;
  const id = gooseImportedSessionId(imported);
  if (id === null) throw new Error("the import named no session id");
  return id;
}

export const GOOSE_DRIVER_PROFILE: TurnAgentProfile = {
  agent: "goose",
  capabilities: gooseSessionCapabilities(),
  identity: "deferred",
  promptCarrier: "argv",
  buildTurnCommand: (input) => acpAsks(input) ? buildGooseAcpCommand(moveAssignments(input)) :
    buildGooseSessionCommand({
      resumeSessionId: input.sessionId ?? undefined,
      prompt: input.text,
      hermeticEnvAssignments:
        input.hermeticHome === null
          ? undefined
          : gooseSessionHermeticAssignments(input.hermeticHome, input.projectSettings === true),
      // `--tools none` reapplies on every turn (the resumed-session
      // promise the run path makes).
      ...(input.tools !== undefined ? { tools: input.tools } : {}),
      // The sandbox-scoped Playwright server reapplies the same way
      // (src/goose-playwright.ts); the session gate refused a
      // non-sandboxed session long before this could be set.
      ...(input.playwrightMcp === true ? { playwrightMcp: true, autonomy: input.autonomy } : {}),
    }),
  interruptedSessionId: gooseBannerSessionId,
  copyMove: { copy: copyGooseSession },
  parseTurnOutput: (stdout, knownSessionId) => {
    const parsed = parseGooseSessionTurn(stdout, { knownSessionId });
    return {
      answer: parsed.answer,
      usage: parsed.usage,
      modelEffective: null,
      sessionId: parsed.sessionId,
      noSessionId: parsed.noSessionId,
      wrongSession: parsed.wrongSession,
      noWire: parsed.noWire,
      failed: parsed.failureReason !== undefined,
      failureReason: parsed.failureReason ?? null,
    };
  },
};
