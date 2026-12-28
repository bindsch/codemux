/**
 * The endpoint of a harness that sends its model requests through litellm
 * (Aider, OpenHands), asked of the harness's own litellm.
 *
 * litellm serves more than a hundred providers, and where a request goes
 * depends on the model's prefix, on per-provider variables, and on the
 * installed version (Mistral's base URL gains `/v1`, Gemini's replaces
 * `…/v1beta`). A table of them in codemux would go stale with every
 * release. So codemux runs resources/own-route-litellm.py with the
 * interpreter the installed console script names: it loads the harness's
 * litellm with every HTTP client replaced, records the URL of the request
 * litellm builds, and sends nothing. See that file for the method.
 *
 * The child gets the environment the harness would get, already
 * sanitized, and a placeholder key in every call. Its answer holds model
 * names, provider names and URLs. Codemux starts it and, on a timeout,
 * stops that one child.
 */
import { createHash } from "node:crypto";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { consoleScriptInterpreter } from "./aider-launcher.js";
import { pathEntersRoot, resolveTrustedExecutable } from "./executable-security.js";
import { spawnSyncGuarded } from "./guarded-spawn.js";
import { internalBoundMs } from "./throttle.js";
import type { AgentId } from "./types.js";
import { litellmCacheKey, readLitellmCache, writeLitellmCache } from "./own-route-litellm-cache.js";

export const LITELLM_HELPER_PATH = fileURLToPath(new URL("../resources/own-route-litellm.py", import.meta.url));

export interface LitellmModel { model: string; api_base?: string | null }
/** The flags of the run that decide Aider's models: `--model`, `--model-settings-file`, `--config`.
 * `isolated` is a run that loads none of Aider's own files (`--hermetic`). */
export interface AiderQuestion { model?: string; settings_file: string; config_file?: string; isolated: boolean }
export interface LitellmQuery {
  /** The console script whose interpreter holds the harness's litellm. */
  script: "aider" | "openhands";
  /** The environment the harness would run in. */
  environment: Record<string, string>;
  cwd?: string;
  /** Models to resolve as given. */
  models?: LitellmModel[];
  /** Aider chooses its own models (aliases, the default, the weak and editor models). */
  aider?: AiderQuestion;
  /** Where answers are kept between launches (src/own-route-litellm-cache.ts); none without it. */
  cacheFile?: string | null;
}
/** `path` is what litellm adds to a base URL for the model's requests; `wire_model` is the name the request body states. */
export interface LitellmEntry { model: string; provider?: string; upstream?: string; path?: string; wire_model?: string; error?: string }
export interface LitellmAnswer { entries: LitellmEntry[]; shared_extra_params?: boolean }
/** The answer, a reason there is none, or null when the harness is not installed. */
export type LitellmResolver = (query: LitellmQuery) => LitellmAnswer | { failed: string } | null;

export const LITELLM_HELPER_TIMEOUT_MS = 60_000;
/** The harnesses whose launch can start the helper (src/own-route.ts). */
export const LITELLM_HELPER_AGENTS: readonly AgentId[] = ["aider", "openhands"];

function scriptOnPath(name: string, pathEnv: string | undefined): string | null {
  for (const directory of (pathEnv ?? "").split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    const path = join(directory, name);
    try {
      if (!statSync(path).isFile()) continue;
      accessSync(path, constants.X_OK);
      return path;
    } catch { /* not in this directory */ }
  }
  return null;
}

function parse(stdout: string): LitellmAnswer | null {
  for (const line of stdout.split("\n").reverse()) {
    if (!line.startsWith("{\"codemux_own_route\"")) continue;
    try {
      const answer = (JSON.parse(line) as { codemux_own_route?: LitellmAnswer }).codemux_own_route;
      return answer !== undefined && Array.isArray(answer.entries) ? answer : null;
    } catch { return null; }
  }
  return null;
}

let helperSha: string | null = null;
/** A digest of the helper file: a changed helper asks again. */
function helperDigest(): string {
  helperSha ??= createHash("sha256").update(readFileSync(LITELLM_HELPER_PATH)).digest("hex").slice(0, 16);
  return helperSha;
}

export const runLitellmHelper: LitellmResolver = (query) => {
  const script = scriptOnPath(query.script, query.environment.PATH);
  if (script === null) return null;
  const interpreter = consoleScriptInterpreter(script);
  if (interpreter === null) return { failed: `the ${query.script} command names no Python interpreter codemux can start` };
  // The helper runs as the operator, outside the sandbox. Its interpreter and
  // the packages beside it must be the operator's installation: not a file of
  // the working directory, not reached through a link there, and not
  // writable by another user.
  const workdir = query.cwd ?? process.cwd();
  for (const path of [script, interpreter]) {
    if (pathEntersRoot(path, workdir)) {
      return { failed: `the ${query.script} command on PATH (${path}) is inside the working directory or reached through a link there, so codemux does not start its interpreter outside the sandbox` };
    }
  }
  try { resolveTrustedExecutable(interpreter, `${query.script} interpreter`, workdir); }
  catch (error) { return { failed: error instanceof Error ? error.message : String(error) }; }
  const input = JSON.stringify(query.aider !== undefined ? { aider: query.aider } : { models: query.models ?? [] });
  // An answer kept from an earlier launch of the same harness, question, environment and files.
  const versioned = query.cacheFile ? litellmCacheKey(query, interpreter) : null;
  const key = versioned === null ? null : `${versioned}:${helperDigest()}`;
  const kept = key === null ? null : readLitellmCache(query.cacheFile!, key) as LitellmAnswer | null;
  if (kept !== null && Array.isArray(kept.entries)) return kept;
  // The interpreter is the harness's own, so it starts through the guarded function (src/guarded-spawn.ts).
  let child: ReturnType<typeof spawnSyncGuarded>;
  try {
    child = spawnSyncGuarded([interpreter, "-I", LITELLM_HELPER_PATH], {
      stdin: Buffer.from(input), env: query.environment, ...(query.cwd === undefined ? {} : { cwd: query.cwd }), timeout: internalBoundMs(LITELLM_HELPER_TIMEOUT_MS),
      maxBuffer: 4 * 1024 * 1024, stdout: "pipe", stderr: "ignore",
    });
  } catch {
    return { failed: `${query.script}'s own litellm gave no endpoint (the helper did not start)` };
  }
  const answer = child.exitCode === 0 ? parse(child.stdout?.toString() ?? "") : null;
  if (answer !== null && key !== null) writeLitellmCache(query.cacheFile!, key, answer);
  return answer ?? { failed: `${query.script}'s own litellm gave no endpoint (the helper ${child.exitCode === null ? "did not finish" : `ended with status ${child.exitCode}`})` };
};

let baseline: LitellmResolver = runLitellmHelper;
let resolver: LitellmResolver = baseline;
const memo = new Map<string, ReturnType<LitellmResolver>>();

/** Asks the harness's litellm. One process holds one answer per question. */
export function resolveLitellm(query: LitellmQuery): ReturnType<LitellmResolver> {
  // A digest: no second copy of the environment's values is kept.
  const key = createHash("sha256").update(JSON.stringify([query.script, query.cwd, query.models, query.aider, Object.entries(query.environment).sort()])).digest("hex");
  if (!memo.has(key)) memo.set(key, resolver(query));
  return memo.get(key)!;
}

/** Tests replace the helper; `null` restores the baseline. The suite's preload sets the
 * baseline to "not installed", so no test depends on a harness installed on the machine. */
export function setLitellmResolverForTests(replacement: LitellmResolver | null, asBaseline = false): void {
  if (asBaseline && replacement !== null) baseline = replacement;
  resolver = replacement ?? baseline;
  memo.clear();
}
