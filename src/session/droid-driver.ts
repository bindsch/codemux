/**
 * The droid agent's turn-per-process profile (turn-driver-core.ts): the
 * identity deferred to the first turn's completion event (the opencode
 * model — droid mints the id, codemux adopts it), the prompt on stdin,
 * `droid exec --output-format stream-json` per turn (src/session/droid-session.ts).
 * A resumed turn carries `-s <id>` where a Factory login exists. Without
 * one `-s` cannot run (Droid fetches the session from Factory first), so
 * the turn carries `--fork <id>`: Droid copies the transcript on disk
 * under a new id and runs the turn in the copy. The codemux session id
 * stays; the driver addresses Droid by the newest copy's id and records it
 * beside the registry (turn-driver-move.ts, registry/native-ids.ts). Each
 * such turn leaves one more session file in Droid's store. A hermetic
 * session runs every turn under the run path's env(1) HOME redirect
 * (turn-driver-homes.ts), and an override session rides the per-turn
 * BYOK settings file (the --settings extension the driver passes).
 */

import { basename, join } from "node:path";
import type { TurnAgentProfile } from "./turn-driver-core.js";
import { droidSessionHermeticAssignments } from "./turn-driver-homes.js";
import {
  buildDroidSessionCommand,
  droidHasFactoryLogin,
  droidSessionCapabilities,
  droidStreamSessionId,
  parseDroidSessionTurn,
} from "./droid-session.js";

// The driver of a session whose turns ask the caller, beside the profile the launcher takes with it.
export { DroidAskSessionDriver } from "./droid-ask-driver.js";

/** One profile with state of its own. A session driver takes a new one
 * (turn-driver-launch.ts), so two drivers in one process never read each
 * other's last turn. */
export function createDroidDriverProfile(): TurnAgentProfile {
  /** Whether the turn this driver built last resumes by fork. A turn's
   * command is built before its output is read, so the parse of that
   * output reads the carrier here. */
  const LAST_TURN = { forked: false };
  return {
  agent: "droid",
  capabilities: droidSessionCapabilities(),
  identity: "deferred",
  promptCarrier: "stdin",
  buildTurnCommand: (input) => {
    // The session's home is Droid's brand home (`.factory`) by default, and
    // the directory that holds it for a private or caller-owned home.
    const home = input.hermeticHome ?? input.harnessHome;
    const brandHomes = home === undefined ? [] : [join(home, ".factory"), ...(basename(home) === ".factory" ? [home] : [])];
    LAST_TURN.forked = input.sessionId !== null && brandHomes.length > 0 && !brandHomes.some((brand) => droidHasFactoryLogin(brand));
    return buildDroidSessionCommand({
      resumeSessionId: input.sessionId ?? undefined,
      fork: LAST_TURN.forked,
      resumeCwd: input.cwd,
      // The raw spelling feeds the effort mapping; the BYOK entry's id
      // (the run path's rule) feeds -m — never one field for both.
      model: input.model,
      providerModelId: input.providerModelId,
      autonomy: input.autonomy,
      effort: input.effort,
      settingsPath: input.providerSettingsPath,
      hermeticEnvAssignments:
        input.hermeticHome === null
          ? undefined
          : droidSessionHermeticAssignments(input.hermeticHome),
      // `--tools none` reapplies on every turn (the run path's
      // --only-tools carrier). A deny policy uses the same carrier: Droid
      // has no permission channel to answer, so the policy leaves the
      // model no tool that could ask.
      ...(input.denyPolicy === true ? { tools: "none" as const } : input.tools !== undefined ? { tools: input.tools } : {}),
      // The policy drops the Playwright server too: --add-tools would put
      // its tools back beside the emptied tool list.
      ...(input.playwrightMcp === true && input.denyPolicy !== true ? { playwrightMcp: true } : {}),
    });
  },
  forkedSessionId: (stdout) => LAST_TURN.forked ? droidStreamSessionId(stdout) : null,
  parseTurnOutput: (stdout, knownSessionId) => {
    const parsed = parseDroidSessionTurn(stdout, { knownSessionId, forked: LAST_TURN.forked });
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
}

/** The shared profile: the table entry and the stateless uses (previews, capabilities). */
export const DROID_DRIVER_PROFILE: TurnAgentProfile = createDroidDriverProfile();
