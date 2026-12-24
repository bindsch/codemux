/**
 * The model that served an agy run, read from agy's own record.
 *
 * agy's stream and result envelope name no model. agy 1.5.25 refuses a
 * `--model` name it does not offer ("invalid model selection"), but
 * nothing on the wire confirms which model answered an accepted name or
 * a run without one. agy does record every model
 * request of a conversation in `<home>/.gemini/antigravity-cli/
 * conversations/<conversation id>.db`, table `gen_metadata`, with the
 * provider's `response_model` (src/agy-experiment-evidence.ts). That field
 * is the served-model evidence of every agy run, on agy's own login.
 */
import { lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readAgyModelRequests, type AgyModelRequest } from "./agy-experiment-evidence.js";
import { readFileBytesBounded } from "./file-io.js";

const MAX_DATABASE_BYTES = 256 * 1024 * 1024;
const CONVERSATION_ID = /^[A-Za-z0-9-]{1,64}$/;

/** The conversation a run's stream names: the result frame's, else the
 * first frame that carries one. Null when frames disagree or name none. */
export function agyConversationId(stdout: string): string | null {
  const ids = new Set<string>();
  for (const line of stdout.split("\n")) {
    if (!line.includes("conversation_id")) continue;
    let frame: unknown;
    try { frame = JSON.parse(line); } catch { continue; }
    if (frame === null || typeof frame !== "object" || Array.isArray(frame)) continue;
    const top = frame as { conversation_id?: unknown; result?: { conversation_id?: unknown }; step_update?: { conversation_id?: unknown } };
    for (const id of [top.conversation_id, top.result?.conversation_id, top.step_update?.conversation_id]) {
      if (typeof id === "string" && id !== "") ids.add(id);
    }
  }
  if (ids.size !== 1) return null;
  const [id] = [...ids];
  return CONVERSATION_ID.test(id!) ? id! : null;
}

/** Every model request the conversation's record holds, oldest first, or
 * null: no record, or an unreadable one. Never throws. The database is
 * copied out first (with its write-ahead files) and read from the copy,
 * so nothing is opened in place inside a tree the harness can write. */
export function agyConversationRequests(home: string | undefined, conversationId: string | null): AgyModelRequest[] | null {
  if (home === undefined || conversationId === null || !CONVERSATION_ID.test(conversationId)) return null;
  let copy: string | null = null;
  try {
    const conversations = join(home, ".gemini", "antigravity-cli", "conversations");
    // No directory on the way may be a link: the record must be this home's own.
    for (let directory = conversations; directory !== home && directory !== dirname(directory); directory = dirname(directory)) {
      if (!lstatSync(directory).isDirectory()) return null;
    }
    if (realpathSync(conversations) !== join(realpathSync(home), ".gemini", "antigravity-cli", "conversations")) return null;
    copy = mkdtempSync(join(tmpdir(), "codemux-agy-served-"));
    let found = false;
    for (const name of readdirSync(conversations)) {
      const suffix = name.startsWith(`${conversationId}.db`) ? name.slice(conversationId.length) : null;
      if (suffix === null || !/^\.db(-wal|-shm)?$/.test(suffix)) continue;
      const data = readFileBytesBounded(join(conversations, name), { maxBytes: MAX_DATABASE_BYTES, label: "agy conversation database", noFollow: true });
      writeFileSync(join(copy, `conversation${suffix}`), data, { mode: 0o600, flag: "wx" });
      if (suffix === ".db") found = true;
    }
    return found ? readAgyModelRequests(join(copy, "conversation.db")) : null;
  } catch {
    return null;
  } finally {
    if (copy !== null) rmSync(copy, { recursive: true, force: true });
  }
}

/** The one model every recorded request of the conversation was answered
 * by, or null: no record, an unreadable record, a request without a model,
 * or more than one model. Never throws. */
export function agyServedModel(home: string | undefined, conversationId: string | null): string | null {
  const requests = agyConversationRequests(home, conversationId);
  if (requests === null || requests.length === 0) return null;
  const models = new Set(requests.map((request) => request.responseModel ?? ""));
  if (models.size !== 1) return null;
  const [model] = [...models];
  return model === "" ? null : model!;
}

const normalized = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/** Whether the served model is not the one asked for. agy's ids carry an
 * effort suffix (`gemini-4-neon-high`) and its display names spell the
 * same model with spaces (`Gemini 4 Neon (High)`); the record names the
 * base model (`gemini-4-neon`). A request that names the served model, or
 * names it with one effort suffix (AGY_EFFORT_SUFFIX), matches. A request
 * that extends the served name with any other word is another model
 * (`gpt-4o-mini` served as `gpt-4o`, `gemini-2.5-flash-lite` served as
 * `gemini-2.5-flash`), which a plain prefix rule once accepted (review
 * a34). The other direction matches only a release of the
 * requested name: a dated or numbered snapshot (`-001`, `-05-20`,
 * `-2026-08-06`), a release channel (`-preview`, `-latest`, `-exp`), or
 * a channel with a snapshot (`-preview-05-20`). A served name that extends the request with a word is
 * another model of the family (`gemini-2.5-flash-lite` for
 * `gemini-2.5-flash`), which the suffix rule once accepted (review a32). */
export function agyModelMismatch(requested: string | undefined, served: string | null): boolean {
  if (requested === undefined || served === null) return false;
  const asked = normalized(requested), got = normalized(served);
  if (asked === "" || got === "") return false;
  if (asked === got || asked.replace(AGY_EFFORT_SUFFIX, "") === got) return false;
  return !(got.startsWith(`${asked}-`) && SNAPSHOT_SUFFIX.test(got.slice(asked.length + 1)));
}

/** The effort suffix of an agy model id or display name, normalized: the
 * levels agy's `--effort` takes, and `minimal`. */
const AGY_EFFORT_SUFFIX = /-(?:minimal|low|medium|high|xhigh|max)$/;

const SNAPSHOT_SUFFIX = /^(?:(?:preview|latest|exp)(?:-(?:\d{3,}|\d{2}-\d{2}|\d{4}-\d{2}-\d{2}))?|\d{3,}|\d{2}-\d{2}|\d{4}-\d{2}-\d{2})$/;
