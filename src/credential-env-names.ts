/**
 * The environment names that carry a credential.
 *
 * One table serves the session's caller-home authentication
 * (src/session/harness-home.ts) and the scrub exemption rule
 * (src/sandbox.ts), so a name added for one is a credential for the other.
 * A credential that reached only the first table was stripped by
 * `--sandbox-scrub-env` without the keep-env preflight: Claude's
 * `CLAUDE_CODE_OAUTH_TOKEN` and the three Copilot tokens matched neither
 * `ANTHROPIC_AUTH_TOKEN` nor `*_API_KEY` (review of 2026-12-24).
 *
 * Two name tests are exported: `isCredentialEnvName` (narrow, for what a
 * sandbox keeps or refuses) and `isSecretEnvName` (wide, for redaction).
 */
import type { AgentId } from "./types.js";

/** Per harness, the credential variables a caller-owned home may authenticate with. */
export const HARNESS_AUTH_ENV_NAMES: Readonly<Record<AgentId, readonly string[]>> = {
  // agy: none. A key is never agy's authentication (sandbox-login-policy.ts),
  // so it is not a name codemux injects for a caller-owned home: it reaches
  // the child, or is scrubbed, under the ordinary environment rules. The two
  // Google key names stay credential names through the gemini entry.
  agy: [],
  aider: ["ANTHROPIC_API_KEY", "AZURE_API_KEY", "DEEPSEEK_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY",
    "GROQ_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"],
  claude: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"], cline: [],
  codex: ["CODEX_API_KEY", "OPENAI_API_KEY"], copilot: ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"],
  cursor: ["CURSOR_API_KEY"], droid: ["FACTORY_API_KEY"], gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  goose: [], kimi: ["KIMI_API_KEY", "OPENAI_API_KEY"], opencode: [], openhands: ["LLM_API_KEY"], pi: [],
  qwen: ["DASHSCOPE_API_KEY", "OPENAI_API_KEY", "QWEN_API_KEY"], zai: ["ANTHROPIC_AUTH_TOKEN", "ZAI_API_KEY"],
};

/** Credentials codemux itself puts in a child's environment that a caller
 * cannot authenticate a home with, so they are not in the table above:
 * the saved Cursor session token of a hermetic Cursor run
 * (cursor-hermetic.ts). Without this name a scrubbing sandbox whose scode
 * lacks `--keep-env` started the run without its login, where it must
 * refuse (review 29). */
export const INJECTED_CREDENTIAL_ENV_NAMES: readonly string[] = ["CURSOR_AUTH_TOKEN"];

const NAMED: ReadonlySet<string> = new Set([...Object.values(HARNESS_AUTH_ENV_NAMES).flat(), ...INJECTED_CREDENTIAL_ENV_NAMES]);

/** Whether an environment name carries a credential a harness run depends
 * on: a name in the tables above, the claude family's gateway token, any
 * provider key (`*_API_KEY`), or the bearer token of an experiment relay
 * (`CODEMUX_*_EXPERIMENT_TOKEN`).
 *
 * This is the narrow rule. Its callers decide whether a scrubbing sandbox
 * must keep a variable or refuse the launch (`withKeepEnvExemption` in
 * src/sandbox.ts, `prepareSessionEnvironment` in
 * src/session/cli-environment.ts). A wider rule there would refuse a
 * launch over a variable the harness does not authenticate with. */
export function isCredentialEnvName(name: string): boolean {
  return name === "ANTHROPIC_AUTH_TOKEN" || name.endsWith("_API_KEY") || NAMED.has(name) || /^CODEMUX_[A-Z]+_EXPERIMENT_TOKEN$/.test(name);
}

/** The endings of a variable name that holds a secret, whatever it is for:
 * `GH_TOKEN`, `HF_TOKEN`, `AWS_SESSION_TOKEN`, `AWS_SECRET_ACCESS_KEY`,
 * `AZURE_OPENAI_AD_TOKEN`, `PGPASSWORD`, `NPM_TOKEN`. A name that ends in a
 * path or count word (`*_TOKEN_FILE`, `*_TOKENS`, `*_KEY_ID`) is not one. */
const SECRET_NAME_ENDING = /(?:^|_)(?:TOKEN|SECRET|PASSWD|PASSPHRASE|API_?KEY|ACCESS_KEY|SECRET_KEY|PRIVATE_KEY)$|PASSWORD$/;

/** Whether the value of an environment variable is to be removed from what
 * codemux writes: every name of the narrow rule above, and every name with
 * a common secret ending, in either case.
 *
 * This is the wide rule. Its one caller is the redaction registration
 * (`environmentSecrets` in src/run-secrets.ts). It never decides what a
 * child receives. */
export function isSecretEnvName(name: string): boolean {
  return isCredentialEnvName(name) || SECRET_NAME_ENDING.test(name.toUpperCase());
}
