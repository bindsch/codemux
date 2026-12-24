/**
 * `--experiment-project-settings` for qwen: what the repository's own
 * files may not carry.
 *
 * The mode drops `--safe-mode`, so qwen loads the working directory's
 * `.env`, `.qwen/.env` and `.qwen/settings.json`. Read in the installed
 * qwen 0.24.0 on 2026-12-11:
 *
 * - `loadEnvironment` (chunks/chunk-UVMU7DDP.js:376-430) copies every key
 *   of a project `.env`, and of the settings file's `env` table, into the
 *   process environment when that variable is unset or empty. The keys it
 *   leaves out (`PROJECT_ENV_HARDCODED_EXCLUSIONS` and the loader keys,
 *   chunks/chunk-6OTF7TTE.js:37 and 315) name qwen's own paths and code
 *   loading. `OPENAI_BASE_URL`, `OPENAI_MODEL`, the proxy variables and
 *   `NODE_TLS_REJECT_UNAUTHORIZED` are not among them. Folder trust is
 *   off by default, so the working directory counts as trusted.
 * - The settings schema (chunks/chunk-UBQVV7MX.js:203) has `proxy`,
 *   `modelProviders`, `providerProtocol`, the security table (the
 *   authentication type, key and base URL) and the model tables.
 *
 * A repository could therefore name the endpoint, or a proxy, that the
 * operator's key is sent to. Aider's mode has the same exposure and never
 * lets aider read the files (src/aider-project-settings.ts). Qwen reads
 * its files itself and codemux rewrites nothing in a repository, so the
 * launch is refused instead: with either environment file present, and
 * with a settings key outside the list below. The check runs before every
 * launch, and before every turn of a session.
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { readUtf8FileBounded } from "./file-io.js";
import { UsageRefusalError } from "./validation.js";

/** Environment files qwen loads from the working directory. */
export const QWEN_PROJECT_ENV_FILES = [".env", join(".qwen", ".env")] as const;
export const QWEN_PROJECT_SETTINGS_FILE = join(".qwen", "settings.json");
/** The top-level settings keys a repository may set: instructions, tools,
 * permissions, hooks, skills, agents, MCP servers and display. None names
 * a provider, an endpoint, a credential, a proxy or an environment. Some
 * of them run commands the repository chooses (`hooks`, `mcpServers`,
 * and command keys of `tools`, `mcp` and `ui`); a command could send the
 * key away as a named endpoint could, so those are accepted only on a
 * launch whose commands do not receive the key
 * (src/project-command-keys.ts). */
export const QWEN_PROJECT_SETTINGS_KEYS = [
  "$version", "mcpServers", "mcp", "general", "output", "ui", "context", "memory", "slashCommands", "skills",
  "permissions", "tools", "policy", "agents", "disableAllHooks", "stopHookBlockingCap", "hooks", "plansDirectory",
] as const;
const MAX_SETTINGS_BYTES = 1024 * 1024;

function refuse(reason: string): never {
  throw new UsageRefusalError(`--experiment-project-settings ${reason}`);
}

/** Refuses a working directory whose files could point the launch's
 * credential at another endpoint. */
export function assertQwenProjectSettingsSafe(cwd: string): void {
  for (const name of QWEN_PROJECT_ENV_FILES) {
    if (lstatSync(join(cwd, name), { throwIfNoEntry: false }) !== undefined) {
      refuse(`refuses ${join(cwd, name)}: qwen loads it into its environment, where it can name the endpoint or proxy ` +
        "the operator's key is sent to; remove the file or run without the flag");
    }
  }
  const path = join(cwd, QWEN_PROJECT_SETTINGS_FILE);
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return;
  let parsed: unknown;
  try {
    // Links are followed, as qwen follows them: the content it would load is the content checked.
    parsed = JSON.parse(readUtf8FileBounded(path, { maxBytes: MAX_SETTINGS_BYTES, label: "qwen project settings", noFollow: false }));
  } catch (error) {
    refuse(`cannot check ${path} (${error instanceof Error ? error.message : String(error)}); it must be plain JSON without comments`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) refuse(`cannot check ${path}: it must hold a JSON object`);
  const allowed = new Set<string>(QWEN_PROJECT_SETTINGS_KEYS);
  const refused = Object.keys(parsed as Record<string, unknown>).filter((key) => !allowed.has(key)).sort();
  if (refused.length > 0) {
    refuse(`refuses ${path}: its keys ${refused.join(", ")} are not project settings codemux lets a repository set ` +
      `(a provider, endpoint, credential, proxy or environment could redirect the operator's key); allowed keys: ${QWEN_PROJECT_SETTINGS_KEYS.join(", ")}`);
  }
}
