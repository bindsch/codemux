// The session registry reader of codemux 2.2.0, copied from that release's
// src/session/registry/format.ts (constants, validRecord, validRegistryFile)
// with only the exports and types changed. It is the reader an installed
// older codemux runs on a registry a newer one wrote: a file it rejects is
// one it backs up and replaces with an empty registry. Do not update it
// when the current reader changes; that is the point of the copy.
import { isAbsolute } from "node:path";
import { calendarValid } from "../../src/calendar.js";
import type { AutonomyLevel } from "../../src/types.js";
import { MAX_PASSTHROUGH_ENV_NAMES } from "../../src/validation.js";
import { MAX_ID_CHARS } from "../../src/session/protocol.js";
import { SAFE_SESSION_ID_PATTERN } from "../../src/session/id-pattern.js";
import { MAX_PID } from "../../src/process-table.js";

type SandboxTrust = "untrusted" | "standard" | "trusted";
type SessionRecord = Record<string, any>;
interface RegistryFile { version: 1; sessions: SessionRecord[] }
const REGISTRY_MAX_ENTRIES = 1000;

/** Whether codemux 2.2.0 reads this parsed registry file as valid. */
export function reader220Accepts(value: unknown): boolean {
  return validRegistryFile(value) !== null;
}

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const AUTONOMY_REACH: Record<AutonomyLevel, number> = {
  "read-only": 0,
  medium: 1,
  high: 2,
  low: 3,
};
const TRUST_RANK: Record<SandboxTrust, number> = {
  untrusted: 0,
  standard: 1,
  trusted: 2,
};
function isNonEmptyString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function validRecord(value: unknown): value is SessionRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const expected = [
    "id", "agent", "created_at", "last_activity", "cwd", "hermetic",
    "harness_home", "caller_owned_home", "model", "model_alias", "autonomy", "sandboxed",
    "sandbox_trust", "sandbox_no_net", "sandbox_scrub_env", "sandbox_block", "sandbox_strict", "sandbox_no_login_store", "sandbox_login_store", "sandbox_provider_net",
    "pass_env", "playwright_mcp", "provider_base_url", "project_settings",
    "final", "owner_pid", "owner_start", "ended",
  ];
  if (keys.some((key) => !expected.includes(key))) return false;
  // Only `provider_base_url`, `project_settings`, `sandbox_block`, `final`, `model_alias`,
  // `caller_owned_home`, and the later LEGACY_OPTIONAL_KEYS may be the missing keys:
  // records an older codemux wrote before the
  // field existed. Sessions refused every provider override before 0.10.0
  // and the project-settings mode before 2.0.0, accepted no
  // `--sandbox-block` before 2.0.0, and had no `--final` before 2.0.0, so
  // an absent field reads as exactly what those releases could have
  // written — an operator-login session, a plain session, an empty block
  // list, an ordinary resumable session, no alias, and no caller-owned home —
  // and refusing it would poison
  // every existing registry as corrupt (review D3). Any other missing
  // key is still corrupt.
  // The tolerance is one-directional by design (review D7, correctness-2
  // 3): newer records read fine here, but a co-installed older binary's
  // stricter exact-key validator reads a whole newer-written registry as
  // corrupt — it refuses every resume and stops recording. That breakage
  // is documented in the release notes (CHANGELOG) as the
  // downgrade/co-install cost; widening this validator cannot fix
  // the old binary.
  const LEGACY_OPTIONAL_KEYS = new Set(["provider_base_url", "project_settings", "sandbox_block", "final", "model_alias", "caller_owned_home", "sandbox_strict", "sandbox_no_login_store", "sandbox_login_store", "sandbox_provider_net"]);
  const missing = expected.filter((key) => !keys.includes(key) && !LEGACY_OPTIONAL_KEYS.has(key));
  if (missing.length > 0) {
    return false;
  }
  if (!isNonEmptyString(record["id"], MAX_ID_CHARS) || !SAFE_SESSION_ID_PATTERN.test(record["id"] as string)) return false;
  if (!isNonEmptyString(record["agent"], 64)) return false;
  // The writers stamp new Date().toISOString(); pruning orders
  // last_activity as text, so any other string would sort wherever its
  // characters put it and evict a valid session in its place (round 93).
  if (!canonicalStamp(record["created_at"]) || !canonicalStamp(record["last_activity"])) return false;
  if (typeof record["cwd"] !== "string" || record["cwd"].length === 0) return false;
  if (typeof record["hermetic"] !== "boolean") return false;
  if (typeof record["harness_home"] !== "string" || record["harness_home"].length === 0) return false;
  if (record["caller_owned_home"] !== undefined && typeof record["caller_owned_home"] !== "boolean") return false;
  if (record["model"] !== null && typeof record["model"] !== "string") return false;
  if (record["model_alias"] !== undefined && record["model_alias"] !== null && typeof record["model_alias"] !== "string") {
    return false;
  }
  // Object.hasOwn, never `in`: `"constructor" in AUTONOMY_REACH` is true
  // through the prototype chain, and a tampered record carrying such a key
  // would pass validation with a rank that is not a rank (review live11).
  if (typeof record["autonomy"] !== "string" || !Object.hasOwn(AUTONOMY_REACH, record["autonomy"])) return false;
  if (typeof record["sandboxed"] !== "boolean") return false;
  if (typeof record["sandbox_trust"] !== "string" || !Object.hasOwn(TRUST_RANK, record["sandbox_trust"])) return false;
  if (typeof record["sandbox_no_net"] !== "boolean" || !["undefined", "boolean"].includes(typeof record["sandbox_provider_net"]) ||
      (record["sandbox_provider_net"] === true && record["sandbox_no_net"] !== true)) return false;
  if (typeof record["sandbox_scrub_env"] !== "boolean") return false;
  if (record["sandbox_strict"] !== undefined && typeof record["sandbox_strict"] !== "boolean") return false;
  if (record["sandbox_no_login_store"] !== undefined && typeof record["sandbox_no_login_store"] !== "boolean") return false;
  if (record["sandbox_login_store"] !== undefined && typeof record["sandbox_login_store"] !== "boolean") return false;
  // The record's block spelling is canonical (absolute, no NUL); a
  // relative or padded entry is a record no writer of this shape makes.
  const block = record["sandbox_block"];
  if (
    block !== undefined &&
    (!Array.isArray(block) ||
      !block.every(
        (path) => typeof path === "string" && isAbsolute(path) && !path.includes("\0")
      ))
  ) {
    return false;
  }
  const passEnv = record["pass_env"];
  if (
    !Array.isArray(passEnv) ||
    passEnv.length > MAX_PASSTHROUGH_ENV_NAMES ||
    !passEnv.every((name) => typeof name === "string" && ENV_NAME_PATTERN.test(name))
  ) {
    return false;
  }
  if (typeof record["playwright_mcp"] !== "boolean") return false;
  if (record["project_settings"] !== undefined && typeof record["project_settings"] !== "boolean") {
    return false;
  }
  if (record["final"] !== undefined && typeof record["final"] !== "boolean") {
    return false;
  }
  const provider = record["provider_base_url"];
  if (provider !== undefined && provider !== null && typeof provider !== "string") return false;
  if (typeof provider === "string" && provider.length === 0) return false;
  const ownerPid = record["owner_pid"];
  if (!Number.isSafeInteger(ownerPid) || (ownerPid as number) <= 0 || (ownerPid as number) > MAX_PID) return false;
  if (record["owner_start"] !== null && typeof record["owner_start"] !== "string") return false;
  // `ended` is null while the session is open, and resume checks owner
  // liveness only while it is null, so any string the old check accepted
  // silently ended the session and a live owner's record resumed under it.
  // The writer stamps new Date().toISOString(); nothing but null or that
  // calendar shape is a record a writer makes (review round 90).
  const ended = record["ended"];
  if (ended !== null && !validStamp(ended)) return false;
  return true;
}

/** A whole registry timestamp: a UTC ISO stamp, with or without a
 * fraction, and nothing after it. calendarValid checks the calendar fields
 * but only the prefix, so a trailing `garbage` or an impossible offset
 * would pass without the pattern (review round 91). */
const REGISTRY_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const validStamp = (value: unknown): boolean =>
  typeof value === "string" && REGISTRY_STAMP.test(value) && calendarValid(value);
/** The writers' exact form, `YYYY-MM-DDTHH:mm:ss.sssZ`: the stamps pruning
 * orders as text must all have one width, or `.1Z` sorts after the later
 * `.11Z` and a bare `Z` after `.999Z` (review round 94). */
const canonicalStamp = (value: unknown): boolean =>
  validStamp(value) && (value as string).length === 24 && (value as string)[19] === ".";

/** The first session id that appears twice in a parsed file's sessions
 * array (each entry read for its id alone), or null. Resume lookup
 * returns only the first record for an id and pruning collapses sizes by
 * id, so a duplicated id is a file no reader can interpret one way —
 * invalid like any other shape failure (review round 73). */
function duplicateRegistrySessionId(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const sessions = (value as Record<string, unknown>)["sessions"];
  if (!Array.isArray(sessions)) return null;
  const seen = new Set<string>();
  for (const entry of sessions) {
    const id = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>)["id"] : undefined;
    if (typeof id !== "string") continue;
    if (seen.has(id)) return id;
    seen.add(id);
  }
  return null;
}

function validRegistryFile(value: unknown): RegistryFile | null {
  if (typeof value !== "object" || value === null) return null;
  const file = value as Record<string, unknown>;
  if (file["version"] !== 1) return null;
  if (!Array.isArray(file["sessions"])) return null;
  if (file["sessions"].length > REGISTRY_MAX_ENTRIES) return null;
  if (!file["sessions"].every(validRecord)) return null;
  if (duplicateRegistrySessionId(file) !== null) return null;
  // Normalize the legacy shape: a 0.9.0 record that predates
  // `provider_base_url` (valid above) reads as operator login, a
  // pre-2.0.0 record that predates `project_settings` reads as a plain
  // session, a pre-2.0.0 record that predates `sandbox_block` reads
  // as an empty block list, a pre-2.0.0 record that predates `final`
  // reads as an ordinary resumable session, and a pre-2.0.0 record
  // that predates `model_alias` reads as a raw-id session, so no use
  // site can ever see an `undefined` the type does not promise. The
  // next write persists the explicit values.
  return {
    version: 1,
    sessions: file["sessions"].map((entry) => ({
      ...entry,
      provider_base_url: entry["provider_base_url"] ?? null,
      project_settings: entry["project_settings"] ?? false,
      sandbox_block: entry["sandbox_block"] ?? [],
      sandbox_strict: entry["sandbox_strict"] ?? false,
      sandbox_no_login_store: entry["sandbox_no_login_store"] ?? false,
      // sandbox_login_store stays absent when the record lacks it: a record
      // from before 2.0.4 had a Keychain-backed login, and the resume rule
      // tells "absent" from a recorded false (judgeResumeEntry).
      final: entry["final"] ?? false,
      model_alias: entry["model_alias"] ?? null,
    })),
  };
}
