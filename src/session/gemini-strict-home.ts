/**
 * The private home of a strict Gemini session that is not hermetic.
 *
 * A strict sandbox grants nothing under the operator's `.gemini`
 * directory, so every strict Gemini launch runs from a private home
 * (src/adapters/gemini.ts, the run path). A run's home is removed when the
 * run ends. A session's turns are separate Gemini processes that load the
 * session from the store in that home, so a session keeps one home for
 * its whole life: the session-keyed directory under
 * `.codemux-hermetic` that a hermetic session uses
 * (turn-driver-homes.ts), with the run path's strict content instead of
 * the hermetic one. It inherits the operator's settings file once, when
 * the session is created, and holds no link into the operator's directory.
 *
 * The login is an access-token-only copy (src/gemini-access-login.ts).
 * The token expires, so the copy is written again before every turn; a
 * token at or near expiry refuses the turn, as it refuses a run.
 */
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { readUtf8FileBounded } from "../file-io.js";
import { writeOwnedSync } from "../fs-durable.js";
import { writeGeminiAccessOnlyLogin } from "../gemini-access-login.js";
import { GEMINI_MAX_SETTINGS_BYTES, geminiSettingsWithApiKeyAuth, geminiUsesOAuthLogin, inheritGeminiSettings } from "../gemini-settings.js";
import { sandboxIsStrict, type ScodeTrustLevel } from "../sandbox.js";

/** Whether a session is the kind that owns such a home. A hermetic
 * session has its own private home and a caller-owned home is the
 * caller's: neither takes this one. */
export function isGeminiStrictSession(input: {
  agent: string; hermetic: boolean; callerHome: boolean; sandboxed: boolean; strict: boolean; trust: ScodeTrustLevel;
}): boolean {
  return input.agent === "gemini" && !input.hermetic && !input.callerHome && input.sandboxed &&
    sandboxIsStrict({ strict: input.strict, trust: input.trust });
}

/** Fill a new session home: `<home>/.gemini` with the operator's settings.
 * Under a provider override the settings select API-key authentication,
 * as the run path's do. */
export function populateGeminiStrictSessionHome(dir: string, realGeminiDir: string, overrideActive: boolean): void {
  const geminiDir = join(dir, ".gemini");
  mkdirSync(geminiDir, { mode: 0o700 });
  chmodSync(geminiDir, 0o700); // stated whatever the umask is
  const inherited = inheritGeminiSettings(realGeminiDir, geminiDir, false, false);
  const settings = overrideActive ? geminiSettingsWithApiKeyAuth(inherited) : inherited;
  writeOwnedSync(join(geminiDir, "settings.json"), JSON.stringify(settings), 0o600);
}

/** Before every turn: write the access-token-only login again when the
 * session authenticates with the operator's OAuth login. With API-key
 * authentication or a provider override no login is copied. Throws when
 * the operator's token is at or near expiry. */
export function refreshGeminiStrictSessionLogin(
  dir: string, realGeminiDir: string, overrideActive: boolean, environment: NodeJS.ProcessEnv
): void {
  if (overrideActive) return;
  const geminiDir = join(dir, ".gemini");
  let settings: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(readUtf8FileBounded(join(geminiDir, "settings.json"), {
      maxBytes: GEMINI_MAX_SETTINGS_BYTES, label: "private gemini session settings", noFollow: true,
    }));
    if (value !== null && typeof value === "object" && !Array.isArray(value)) settings = value as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (geminiUsesOAuthLogin(settings, environment)) writeGeminiAccessOnlyLogin(realGeminiDir, geminiDir);
}
