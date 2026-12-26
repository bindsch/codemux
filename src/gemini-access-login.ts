/**
 * The login a strict Gemini launch's private home receives.
 *
 * A strict sandbox grants the private home read-write. A hard link to the
 * operator's `oauth_creds.json` there would let the sandboxed child read
 * the refresh token and overwrite the file that unsandboxed Gemini later
 * loads (review of 2026-12-09). The private home therefore gets a copy
 * that holds the access token and no refresh token, as Qwen's private
 * homes do (src/qwen-access-login.ts). Without a refresh token the Google
 * auth library cannot renew the access token, so a token at or near
 * expiry refuses the launch; the operator's own Gemini renews the real
 * file. `google_accounts.json` names the active account and holds no
 * secret; it is copied, never linked.
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { readFileBytesBounded } from "./file-io.js";
import { removePrivateFile, writePrivateFile } from "./private-write.js";
import { registerRunSecret } from "./run-secrets.js";

export const GEMINI_LOGIN_FILE = "oauth_creds.json";
export const GEMINI_ACCOUNTS_FILE = "google_accounts.json";
const MAX_BYTES = 1024 * 1024;
const MINIMUM_REMAINING_MS = 60_000;

function refuse(source: string, reason: string): never {
  throw new Error(`gemini: the OAuth login at ${source} ${reason}`);
}

function isRegularFile(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

/** Writes the access-only login and the accounts file into `directory`
 * from the operator's `sourceDir`. A source file that is absent, or is
 * not a regular file, is skipped; without a source login, the login copy
 * an earlier call left in `directory` is removed. Returns whether a login was written. */
export function writeGeminiAccessOnlyLogin(sourceDir: string, directory: string, now: number = Date.now()): boolean {
  const accounts = join(sourceDir, GEMINI_ACCOUNTS_FILE);
  if (isRegularFile(accounts)) {
    const bytes = readFileBytesBounded(accounts, { maxBytes: MAX_BYTES, label: "Gemini accounts file", noFollow: true });
    writePrivateFile(directory, GEMINI_ACCOUNTS_FILE, new TextDecoder().decode(bytes));
  }
  const source = join(sourceDir, GEMINI_LOGIN_FILE);
  if (!isRegularFile(source)) {
    // The operator logged out: a copy from an earlier turn must not keep authenticating.
    // The child can write the private home, so `directory` is checked before the removal.
    removePrivateFile(directory, GEMINI_LOGIN_FILE);
    return false;
  }
  const bytes = readFileBytesBounded(source, { maxBytes: MAX_BYTES, label: "Gemini OAuth credentials", noFollow: true });
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { refuse(source, "is not a parseable credential object"); }
  if (value === null || typeof value !== "object" || Array.isArray(value)) refuse(source, "is not a credential object");
  const { refresh_token: _refresh, ...access } = value as Record<string, unknown>;
  if (typeof access.access_token !== "string" || access.access_token === "" || typeof access.expiry_date !== "number") {
    refuse(source, "lacks an access token or an expiry date");
  }
  registerRunSecret(access.access_token, access.id_token); // the child can read the copy
  if (access.expiry_date - now < MINIMUM_REMAINING_MS) {
    refuse(source, "holds an expired access token; run gemini once outside codemux to refresh it, then retry " +
      "(a strict sandbox never receives the refresh token)");
  }
  writePrivateFile(directory, GEMINI_LOGIN_FILE, `${JSON.stringify(access)}\n`);
  return true;
}
