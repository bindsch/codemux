/**
 * The stale plaintext Claude login on macOS.
 *
 * On macOS Claude Code keeps its login in the Keychain. A
 * `.credentials.json` in the Claude login directory is a plaintext
 * fallback from an older release or a copy. One that holds an expired
 * access token and no refresh token cannot authenticate and cannot be
 * refreshed. `codemux doctor` reports it and never removes it.
 *
 * Only the JSON shape and the expiry number are read. No token value is
 * returned, compared, or printed.
 */
import { join } from "node:path";
import { claudeLoginDirectory } from "./claude-login.js";
import { readUtf8FileBounded } from "./file-io.js";
import type { EnvironmentRow } from "./doctor-model.js";

const MAX_BYTES = 1024 * 1024;

export interface StalePlaintextLogin {
  /** The file, with the home directory written as `~`. */
  label: string;
}

/** The stale file, or null: not macOS, no file, an unreadable file, a
 * refresh token present, or an access token that has not expired. */
export function staleClaudePlaintextLogin(
  home: string,
  environment: NodeJS.ProcessEnv = {},
  platform: NodeJS.Platform = process.platform,
  now: number = Date.now()
): StalePlaintextLogin | null {
  if (platform !== "darwin") return null;
  const directory = claudeLoginDirectory({ ...environment, HOME: home });
  const path = join(directory, ".credentials.json");
  let oauth: unknown;
  try {
    const parsed = JSON.parse(readUtf8FileBounded(path, { maxBytes: MAX_BYTES, label: "the Claude credential file" })) as unknown;
    oauth = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>).claudeAiOauth : undefined;
  } catch {
    return null;
  }
  if (typeof oauth !== "object" || oauth === null || Array.isArray(oauth)) return null;
  const { refreshToken, expiresAt } = oauth as Record<string, unknown>;
  const refreshEmpty = refreshToken === undefined || refreshToken === null ||
    (typeof refreshToken === "string" && refreshToken.trim() === "");
  if (!refreshEmpty || typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt > now) return null;
  return { label: path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path };
}

/** The doctor's environment row for the stale file. */
export function stalePlaintextLoginRow(stale: StalePlaintextLogin): EnvironmentRow {
  return {
    state: "stale-plaintext-login",
    severity: "warn",
    detail: `${stale.label} holds an expired access token and no refresh token, while Claude's login store on macOS is the Keychain; ` +
      "it cannot authenticate or be refreshed",
    remedy: `move ${stale.label} to the trash`,
  };
}
