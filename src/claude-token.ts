import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { getConfigPath } from "./config-path.js";
import { configuredClaudeAuth } from "./configured-endpoint.js";
import { readUtf8FileBounded } from "./file-io.js";
import { UsageRefusalError } from "./validation.js";

/**
 * The long-lived Claude token (`claude setup-token`) the user keeps in one
 * private file. Automated launches hand it to Claude as
 * CLAUDE_CODE_OAUTH_TOKEN, so many runs at once never renew the one stored
 * login they share. The value goes into the child's environment only.
 */
export interface ClaudeToken { path: string; value: string }

const TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN";
const MAX_TOKEN_FILE_BYTES = 4096;

/** Credentials scode's --scrub-env removes: a removed one supplies nothing. */
const KEY_ENV = ["ANTHROPIC_API_KEY", TOKEN_ENV];

/** Names that select another provider in Claude Code 2.1.337. They reach
 * the child only under --pass-env, and then the token must not: it belongs
 * to Anthropic's own endpoint. */
const PROVIDER_ENV = /^(?:ANTHROPIC_(?:BASE_URL|UNIX_SOCKET|PROFILE|FEDERATION_RULE_ID|IDENTITY_TOKEN|IDENTITY_TOKEN_FILE)|CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY|MANTLE|GATEWAY|ANTHROPIC_AWS|ANTHROPIC_GOOGLE_CLOUD))$/;

/** Beside config.yaml, in codemux's own configuration directory. */
export function claudeTokenPath(environment: NodeJS.ProcessEnv): string {
  return join(dirname(getConfigPath(environment)), "claude-token");
}

/** Whether anything is at the path. A path that cannot be inspected counts
 * as present: a caller must never take "hidden" for "not configured". */
export function claudeTokenFilePresent(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
  }
}

/** Whether the launch already has its authentication: a provider override, a
 * key or token that reaches the child, or another provider under --pass-env. */
function suppliedByUser(environment: NodeJS.ProcessEnv, passthroughEnv: readonly string[], scrubbed: boolean): boolean {
  const set = (name: string): boolean => Boolean(environment[name]?.trim());
  if (Object.keys(environment).some((name) => name.startsWith("CODEMUX_CLAUDE_PROVIDER_") && set(name))) return true;
  if (!scrubbed && (KEY_ENV.some(set) || (passthroughEnv.includes("ANTHROPIC_AUTH_TOKEN") && set("ANTHROPIC_AUTH_TOKEN")))) return true;
  return passthroughEnv.some((name) => PROVIDER_ENV.test(name) && set(name) &&
    !/^(?:0|false|no|off)$/i.test(environment[name]!.trim()));
}

/** Settings with their own authentication, or another endpoint. */
const SETTINGS_ENV = new RegExp(`${PROVIDER_ENV.source}|^(?:ANTHROPIC_AUTH_TOKEN|${KEY_ENV.join("|")})$`);

export interface ClaudeTokenLaunch {
  passthroughEnv?: readonly string[] | undefined;
  /** The sandbox removes credentials the user exported. */
  scrubbed?: boolean | undefined;
  /** --print-sandbox: names the token without opening the file. */
  printOnly?: boolean | undefined;
  /** The --harness-home directory, which holds the launch's settings. */
  harnessHome?: string | undefined;
  /** Claude does not read the operator's settings (usesPrivateConfig). */
  privateConfig?: boolean | undefined;
  /** The launch loads the project's settings. They can name an endpoint and
   * start programs, so the token stays out. */
  projectSettings?: boolean | undefined;
  /** Gets one line when a file exists and this launch does not use it. */
  note?: ((line: string) => void) | undefined;
}

/**
 * The token for one automated Claude launch, or null when the launch has
 * its own authentication or no file exists. A file that is present and
 * wrong refuses the launch: falling back to the stored login would return
 * to the shared renewal the user created the file to avoid.
 */
export function readClaudeToken(environment: NodeJS.ProcessEnv, launch: ClaudeTokenLaunch = {}): ClaudeToken | null {
  const { passthroughEnv = [], scrubbed = false, printOnly = false } = launch;
  if (suppliedByUser(environment, passthroughEnv, scrubbed)) return null;
  const path = claudeTokenPath(environment);
  if (!claudeTokenFilePresent(path)) return null;
  // The token belongs to Anthropic's own endpoint, wherever another is named.
  const other = launch.projectSettings ? "--experiment-project-settings, which loads the project's settings"
    : launch.privateConfig ? null
    : configuredClaudeAuth({ HOME: environment.HOME, CLAUDE_CONFIG_DIR: passthroughEnv.includes("CLAUDE_CONFIG_DIR") ? environment.CLAUDE_CONFIG_DIR : undefined },
      SETTINGS_ENV, launch.harnessHome);
  if (other !== null) {
    launch.note?.(`Note: claude does not use the token file ${path}, because of ${other}.`);
    return null;
  }
  if (printOnly) return { path, value: "print-only" };
  const refuse = (problem: string, fix: string): never => {
    throw new UsageRefusalError(`claude: the token file ${path} ${problem}. ${fix} The run was not started with the stored login instead.`);
  };
  const again = "Save the token again as docs/authentication.md shows, or delete the file.";
  let text: string;
  try {
    text = readUtf8FileBounded(path, {
      maxBytes: MAX_TOKEN_FILE_BYTES, label: "it", noFollow: true,
      validate: (stat) => {
        if (process.getuid === undefined) return;
        if (stat.uid !== process.getuid()) refuse("belongs to another user", again);
        if ((stat.mode & 0o077) !== 0) refuse("can be read by other users", `Run: chmod 600 '${path}'.`);
        // The sandbox hides this path only; a second name would stay readable.
        // None is left when a renewal replaced the file after it was opened.
        if (stat.nlink > 1) refuse("has a second name (a hard link)", again);
      },
    }).trim();
  } catch (error) {
    if (error instanceof UsageRefusalError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    if (code === undefined) return refuse(`cannot be used: ${(error as Error).message}`, `${again} Inside a codemux sandbox the file is hidden on purpose.`);
    return refuse(`cannot be read (${code})`, `Run: chmod 600 '${path}'. Inside a codemux sandbox the file is hidden on purpose.`);
  }
  if (text === "") return refuse("is empty", again);
  if (/[\r\n]/.test(text)) return refuse("holds more than one line", again);
  if (!/^[\x21-\x7e]+$/.test(text)) return refuse("holds characters that are not part of a token", again);
  return { path, value: text };
}

export function claudeTokenEnv(token: ClaudeToken | null | undefined): Record<string, string> {
  return token ? { [TOKEN_ENV]: token.value } : {};
}

/** The token file behind a prepared child environment, when it supplied the
 * token: the user's own variable is the only other source. */
export function claudeTokenFileUsed(childEnv: Record<string, string>, environment: NodeJS.ProcessEnv = process.env): string | undefined {
  return childEnv[TOKEN_ENV] && childEnv[TOKEN_ENV] !== environment[TOKEN_ENV] ? claudeTokenPath(environment) : undefined;
}

export function claudeTokenRejected(path: string): string {
  return `claude: the provider rejected the token in ${path}. Create a new one with \`claude setup-token\` and save it in that file as docs/authentication.md shows.`;
}

/** What `codemux doctor` says. Neither file is opened here. */
export function claudeTokenNotes(environment: NodeJS.ProcessEnv, loginFile: string): string[] {
  const path = claudeTokenPath(environment);
  return [
    claudeTokenFilePresent(path)
      ? `token file: ${path}; automated runs use it unless an API key, a token variable, or another provider is set`
      : `token file: none at ${path}; many automated runs at once can sign the stored login out; create the file with \`claude setup-token\` as docs/authentication.md shows`,
    ...(claudeTokenFilePresent(loginFile) ? [`stored login file: ${loginFile}; runs that use the token file do not use it`] : []),
  ];
}
