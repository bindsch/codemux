/**
 * The per-run config file behind opencode's provider override.
 *
 * OpenCode has no environment variables for a custom provider; it reads them
 * from config layers. `OPENCODE_CONFIG` names a config file merged between
 * the global and project layers (opencode.ai/docs/config, precedence order),
 * so codemux writes its own file — a provider on `@ai-sdk/openai-compatible`
 * with the override's base URL, a declared model, and an `apiKey` of
 * `{env:…}` referencing a name the adapter itself provides — and points
 * `OPENCODE_CONFIG` at it. The key never touches disk, argv, or an operator
 * file: it rides the environment codemux provides, which is also what lets
 * the override survive `--hermetic` (there the env prefix keeps its
 * `env -u OPENCODE_CONFIG{,_DIR,_CONTENT}` removal and appends
 * `OPENCODE_CONFIG=<path>` after it, so the blanked-variable leak stays
 * closed; nothing else changes). The override's token caps ride the model
 * entry's `limit` object (opencodeLimit below), written only as the pair the
 * schema requires.
 *
 * The file lives under the real OpenCode data directory in `.codemux/`, a
 * directory no OpenCode discovery scans (config comes from the XDG config
 * home, project directories, and the env passthroughs the hermetic run
 * neutralizes) and one scode keeps reachable as harness state; never under
 * the temp root, whose Linux sandbox mount would hide it. It is removed at
 * exit and swept once it is stale (two days) and its owning codemux process
 * is gone.
 */

import { upkeep } from "./upkeep.js";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pidProbeAlive } from "./process-table.js";
import type { ProviderOverride } from "./provider-override.js";
import {
  assertTrustedParentUnchanged,
  recordTrustedParent,
  removeUnderTrustedParent,
  removeUnderTrustedParentOrThrow,
  reportingHook,
  type TrustedParentRecord,
} from "./safe-remove.js";
import { UsageRefusalError } from "./validation.js";

export interface OpencodeProviderConfig {
  /** The value for `OPENCODE_CONFIG`: the file OpenCode merges in. */
  path: string;
  /** Removes the file and its directory. */
  finalize: () => void;
}

const PARENT_DIR_NAME = ".codemux";
const DIR_PREFIX = "provider-";

/**
 * The environment name the file's `{env:…}` apiKey references. The adapter
 * provides the value itself; the file records only the name.
 */
export const OPENCODE_PROVIDER_KEY_ENV = "CODEMUX_OPENCODE_PROVIDER_API_KEY";

/** The provider id the config declares; models select as `<id>/<model>`. */
export const OPENCODE_PROVIDER_ID = "codemux";

/** The `--model` value an override serves: the config's provider id plus model. */
export function opencodeProviderModel(model: string): string {
  return model.startsWith(`${OPENCODE_PROVIDER_ID}/`)
    ? model
    : `${OPENCODE_PROVIDER_ID}/${model}`;
}

/**
 * The model entry's `limit` object, when the override carries caps: OpenCode
 * enforces both through one object whose published schema requires exactly
 * `context` and `output` (`limit` under a model in opencode.ai/config.json —
 * `required: ["context","output"]`, `additionalProperties: false`), so the
 * pair is written whole or not at all. A one-sided cap is refused loudly —
 * writing only the half the schema allows would silently drop the other.
 * Returns undefined when the override carries neither cap.
 */
export function opencodeLimit(
  override: ProviderOverride
): { context: number; output: number } | undefined {
  if (
    override.maxContextTokens === undefined &&
    override.maxOutputTokens === undefined
  ) {
    return undefined;
  }
  if (
    override.maxContextTokens === undefined ||
    override.maxOutputTokens === undefined
  ) {
    const missing =
      override.maxContextTokens === undefined
        ? "CODEMUX_OPENCODE_PROVIDER_MAX_CONTEXT_TOKENS"
        : "CODEMUX_OPENCODE_PROVIDER_MAX_OUTPUT_TOKENS";
    throw new UsageRefusalError(
      "the opencode provider override cannot carry a one-sided token cap: " +
        "the config schema's model limit object requires both context and " +
        `output (opencode.ai/config.json, additionalProperties false); also set ${missing}`
    );
  }
  return { context: override.maxContextTokens, output: override.maxOutputTokens };
}

/**
 * The model id the config declares under its provider: an override value
 * that already carries the provider prefix (`--model codemux/glm-5.3` or
 * the same in `CODEMUX_OPENCODE_PROVIDER_MODEL`) minus that prefix.
 * OpenCode splits a selector on its first `/`, so the entry must be keyed
 * by the bare id or the selector names a model the config does not carry.
 * Braces are refused: config text is `{env:…}`/`{file:…}`-substituted
 * before parsing (packages/opencode/src/config/variable.ts), so a model
 * carrying them would make OpenCode splice an environment variable or an
 * arbitrary file's content into the config codemux wrote.
 */
export function opencodeBareModel(model: string): string {
  const bare = model.startsWith(`${OPENCODE_PROVIDER_ID}/`)
    ? model.slice(OPENCODE_PROVIDER_ID.length + 1)
    : model;
  if (bare.length === 0) {
    throw new UsageRefusalError("the opencode provider override model is empty after the provider prefix");
  }
  if (bare.includes("{") || bare.includes("}")) {
    throw new UsageRefusalError(
      "the opencode provider override model must not contain '{' or '}': OpenCode substitutes {env:…} and {file:…} inside config files"
    );
  }
  return bare;
}

/** Native configuration shared by file-backed runs and environment-backed TUI launches. */
export function opencodeProviderConfig(
  override: ProviderOverride & { baseUrl: string; apiKey: string },
  model: string
) {
  const bareModel = opencodeBareModel(model);
  const limit = opencodeLimit(override);
  return {
    $schema: "https://opencode.ai/config.json",
    provider: {
      [OPENCODE_PROVIDER_ID]: {
        npm: "@ai-sdk/openai-compatible",
        name: "codemux provider override",
        options: { baseURL: override.baseUrl, apiKey: `{env:${OPENCODE_PROVIDER_KEY_ENV}}` },
        models: { [bareModel]: { name: bareModel, ...(limit === undefined ? {} : { limit }) } },
      },
    },
    model: opencodeProviderModel(bareModel),
  };
}

// A codemux that died without its exit handler leaves the file behind; it is
// swept only once older than any run could still be reading it.
const STALE_DIR_MS = 2 * 86_400_000;

/** Removes directories left behind by codemux processes that no longer exist. */
function sweepStaleDirectories(parent: string, record: TrustedParentRecord): void {
  let entries: string[];
  try {
    entries = readdirSync(parent);
  } catch {
    return;
  }
  for (const entry of entries) {
    const match = /^provider-(\d+)-/.exec(entry);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid || pidProbeAlive(pid)) continue;
    const path = join(parent, entry);
    let age: number;
    try {
      age = Date.now() - statSync(path).mtimeMs;
    } catch {
      continue;
    }
    if (age < STALE_DIR_MS) continue;
    // One bad entry must not block the run, or every later run: the entry
    // stays, the sweep moves on, and the operator learns why (an entry the
    // sweep cannot remove is never cleaned up by retrying it either). The
    // removal revalidates the recorded parent first (src/safe-remove.ts,
    // review round 381): the enumeration and the removals are separate
    // steps, and a parent swapped for a symlink in between must be caught
    // at the removal, never recursed through — the hermetic sweep's rule
    // (review round 292).
    removeUnderTrustedParent(path, record, `the stale opencode provider config directory ${path}`);
  }
}

/**
 * Writes the provider config. `dataDir` is the real OpenCode data directory
 * (`<XDG data parent>/opencode`); `model` is the model id the provider
 * serves (a leading provider prefix is normalized away), already validated.
 */
export function writeOpencodeProviderConfig(
  dataDir: string,
  override: ProviderOverride & { baseUrl: string; apiKey: string },
  model: string,
  printOnly = false
): OpencodeProviderConfig {
  // Refused before anything is created: an unwritable cap leaves no
  // directory behind for the sweep to find.
  const config = opencodeProviderConfig(override, model);
  if (printOnly) return { path: join(dataDir, PARENT_DIR_NAME, "preview", "opencode.json"), finalize: () => {} };
  const parent = join(dataDir, PARENT_DIR_NAME);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  // A run with write access to the data directory could have replaced the
  // parent with a symlink, pointing a removal elsewhere; every removal the
  // sweep makes and the finalizer revalidates the recorded parent
  // (src/safe-remove.ts; the sweep's guard is review round 381).
  const parentRecord = recordTrustedParent(parent);
  upkeep(() => sweepStaleDirectories(parent, parentRecord));
  // A parent the sweep found swapped kept its entries and reported; this
  // run's own directory must not be created through the replacement either
  // (the run-directory parent's rule, review round 295).
  assertTrustedParentUnchanged(parentRecord, "the opencode provider config parent");
  const dir = join(parent, `${DIR_PREFIX}${process.pid}-${randomBytes(6).toString("hex")}`);
  // Everything between the directory's creation and its finalizer's
  // registration is guarded (review round 123): a write that fails here
  // removes the just-made directory at once — through the same revalidated
  // removal the finalizer uses, never a bare rm — and the original error
  // reaches the caller. Without the guard, an ENOSPC or quota failure left
  // the private directory behind for the days-later stale sweep.
  const path = join(dir, "opencode.json");
  // Created outside the guard: a mkdir that fails made nothing, and what
  // already sits at the name is not this run's to remove (review round 124).
  mkdirSync(dir, { mode: 0o700 });
  try {
    writeFileSync(path, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  } catch (error) {
    removeUnderTrustedParent(dir, parentRecord, `the opencode provider config directory ${dir}`);
    throw error;
  }

  let finalized = false;
  const finalize = (): void => {
    if (finalized) return;
    // Thrown when refused or failed, so the run's cleanup reports the kept
    // directory; it stays retryable, and the exit hook retries and reports
    // (review round 97).
    removeUnderTrustedParentOrThrow(dir, parentRecord, `the opencode provider config directory ${dir}`);
    finalized = true;
    process.off("exit", atExit);
  };
  const atExit = reportingHook(finalize);
  process.once("exit", atExit);

  return { path, finalize };
}
