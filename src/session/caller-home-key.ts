/**
 * Whether a credential in the environment replaces the operator's login in a
 * caller-owned home (`--harness-home`).
 *
 * Codemux hands a harness every key variable the harness may read. Which one
 * it authenticates with depends on the harness and on its own configuration.
 * Only a key that is certain to be used takes the place of the login. With
 * any other key set, the login is linked where there is one: a home without
 * it could leave the harness with no authentication at all (review of
 * 2026-12-28: a stray OPENAI_API_KEY did that to Codex and Kimi).
 */
import { join } from "node:path";
import { HARNESS_AUTH_ENV_NAMES } from "../credential-env-names.js";
import { resolveGeminiOwnRoute } from "../own-route-gemini.js";
import { resolveQwenOwnRoute } from "../own-route-qwen.js";
import { qwenUsesApiKey } from "../qwen-strict-home.js";
import type { AgentId } from "../types.js";
import { kimiConfigUsesLogin } from "./kimi-account-home-grants.js";

export type HomeEnvironment = Readonly<Record<string, string | undefined>>;

/** Only credential names count: an endpoint or model alone is not authentication. */
export function callerHarnessHomeAuthEnvironment(agent: AgentId, env: HomeEnvironment): Record<string, string> {
  const credentials: Record<string, string> = {};
  for (const name of HARNESS_AUTH_ENV_NAMES[agent]) {
    const value = env[name];
    if (value?.trim()) credentials[name] = value;
  }
  return credentials;
}

/** Whether a credential variable of the agent is set. It does not say that the harness uses it. */
export function callerHarnessHomeApiKeyAuth(agent: AgentId, env: HomeEnvironment): boolean {
  return Object.keys(callerHarnessHomeAuthEnvironment(agent, env)).length > 0;
}

/** What a session does with the operator's login in a caller-owned home:
 * `none` links none; `optional` links it when there is one; `required`
 * refuses the launch without it. */
export type CallerHomeLogin = "none" | "optional" | "required";

/** `env` is the environment the child receives, never codemux's own: a
 * variable that is dropped on the way authenticates nothing. `dir` is the
 * caller's home and `cwd` the working directory; configuration files in both
 * take part in the choice. */
export function callerHarnessHomeLogin(
  agent: AgentId, env: HomeEnvironment, providerOverride: boolean, place: { dir: string; cwd: string }
): CallerHomeLogin {
  if (providerOverride) return "none";
  // ANTHROPIC_AUTH_TOKEN reaches Claude only through --pass-env, and
  // --sandbox-scrub-env can remove it again, so it is not certain.
  if (!callerHarnessHomeApiKeyAuth(agent, env)) return agent === "claude" && env.ANTHROPIC_AUTH_TOKEN?.trim() ? "optional" : "required";
  return keyIsUsed(agent, env, place) ? "none" : "optional";
}

/** Whether the harness is certain to authenticate with the key that is set. */
function keyIsUsed(agent: AgentId, env: HomeEnvironment, { dir, cwd }: { dir: string; cwd: string }): boolean {
  const request = { agent, prompt: "", cwd };
  switch (agent) {
    // Claude Code takes either variable ahead of its stored login on a `-p`
    // process, which a session is. Cursor takes CURSOR_API_KEY ahead of
    // auth.json (cursor-hermetic.ts). Z.AI has no operator login.
    case "claude":
    case "cursor":
    case "zai":
      return true;
    // Gemini 0.60.0: GEMINI_API_KEY, unless the settings, a variable or an
    // env file select another type. GOOGLE_API_KEY alone selects nothing.
    case "gemini": {
      if (!env.GEMINI_API_KEY?.trim()) return false;
      const route = resolveGeminiOwnRoute(request, { ...env, HOME: dir, GEMINI_CLI_HOME: dir,
        GEMINI_CLI_SYSTEM_SETTINGS_PATH: undefined, GEMINI_CLI_SYSTEM_DEFAULTS_PATH: undefined });
      return route !== null && "upstream" in route;
    }
    // Qwen 0.24.0: OPENAI_API_KEY with a base URL and a model, unless its
    // settings or an env file select another login. DASHSCOPE_API_KEY and
    // QWEN_API_KEY select none.
    case "qwen": {
      if (!qwenUsesApiKey(env)) return false;
      const route = resolveQwenOwnRoute(request, { ...env, HOME: dir, QWEN_HOME: join(dir, ".qwen"),
        QWEN_CODE_SYSTEM_SETTINGS_PATH: undefined, QWEN_CODE_SYSTEM_DEFAULTS_PATH: undefined });
      return route !== null && "upstream" in route;
    }
    // Kimi reads a variable only where config.toml names it.
    case "kimi":
      return !kimiConfigUsesLogin(join(dir, ".kimi-code"));
    // Codex: a session is a `codex app-server`, which reads no key variable
    // (codex-rs/app-server/src/lib.rs passes enable_codex_api_key_env as
    // false, 0.166.0 and 0.179.0). Only `codex exec` takes CODEX_API_KEY. A
    // provider of the caller's own config.toml can name a variable (`env_key`).
    // Aider: a variable serves one provider, and oauth-keys.env, which aider
    // loads over the environment, can serve another.
    // Droid: whether FACTORY_API_KEY or auth.json comes first is not known.
    // The other agents have no such variable, or require an override.
    default:
      return false;
  }
}
