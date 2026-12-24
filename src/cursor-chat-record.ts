/**
 * The model that served a Cursor run, read from the run's chat record.
 *
 * cursor-agent's stream names no model id: the init frame carries the
 * display name of the model the client selected, and the usage frames
 * and the result line carry token counts only. The run's chat record
 * does name it. cursor-agent keeps each chat in
 * `<state root>/chats/<md5 of the working directory>/<chat id>/store.db`
 * (SQLite, tables `meta` and `blobs`), and the chat id is the stream's
 * `session_id`. Each message is one JSON blob, and two fields of those
 * blobs name the model:
 *
 * - An assistant message's reasoning part carries
 *   `providerOptions.cursor.modelName`, the full id (`composer-2.5`,
 *   `grok-4.7-low`). A reply without a reasoning part has none: a run on
 *   `gpt-6-sol-none` recorded a text part only.
 * - The system message carries
 *   `providerOptions.cursor.systemPromptFingerprint.model`, the model the
 *   backend built the prompt for, without the tier (`gpt-6-sol` for
 *   `gpt-6-sol-none`).
 *
 * The client writes neither field: no module of the 2026.12.10 bundle
 * holds either name, and the blobs arrive from Cursor's backend with the
 * conversation state. So both are the backend's record. The served model
 * is the assistant messages' one name, else the system message's. Live on
 * 2026-12-13, macOS, Cursor 2026.12.10: a run with `--model composer-2.5`
 * recorded `composer-2.5` in both fields, a run without `--model` (the
 * account default) recorded `composer-2.5` too, while the chat's own
 * `lastUsedModel` field was absent, and a run on `gpt-6-sol-none`
 * recorded `gpt-6-sol` in the system message only.
 *
 * The record is copied out and read from the copy, so nothing is opened
 * in place inside a tree the harness can write.
 */
import { Database } from "bun:sqlite";
import { lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileBytesBounded } from "./file-io.js";

const MAX_STORE_BYTES = 256 * 1024 * 1024;
const MAX_BLOBS = 20_000;
const MAX_CHAT_DIRECTORIES = 100_000;
const CHAT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ASSISTANT_PREFIX = '{"role":"assistant"';
const SYSTEM_PREFIX = '{"role":"system"';
const named = (name: unknown): name is string => typeof name === "string" && name !== "" && name.length <= 256;

/** The chat a run's stream names: the one `session_id` its frames carry.
 * Null when frames disagree or name none. */
export function cursorChatId(stdout: string): string | null {
  const ids = new Set<string>();
  for (const line of stdout.split("\n")) {
    if (!line.includes('"session_id"')) continue;
    let frame: unknown;
    try { frame = JSON.parse(line); } catch { continue; }
    if (frame === null || typeof frame !== "object" || Array.isArray(frame)) continue;
    const id = (frame as { session_id?: unknown }).session_id;
    if (typeof id === "string" && id !== "") ids.add(id);
  }
  if (ids.size !== 1) return null;
  const [id] = [...ids];
  return CHAT_ID.test(id!) ? id! : null;
}

/** The chat's directory under the state root, or null. No directory on
 * the way may be a link: the record must be this state root's own. */
export function cursorChatDirectory(stateRoot: string, chatId: string): string | null {
  if (!CHAT_ID.test(chatId)) return null;
  try {
    const chats = join(stateRoot, "chats");
    if (!lstatSync(stateRoot).isDirectory() || !lstatSync(chats).isDirectory()) return null;
    if (realpathSync(chats) !== join(realpathSync(stateRoot), "chats")) return null;
    const projects = readdirSync(chats);
    if (projects.length > MAX_CHAT_DIRECTORIES) return null;
    for (const project of projects) {
      const directory = join(chats, project, chatId);
      const found = lstatSync(directory, { throwIfNoEntry: false });
      if (found === undefined) continue;
      return found.isDirectory() && lstatSync(join(chats, project)).isDirectory() ? directory : null;
    }
  } catch { /* an unreadable state root holds no record */ }
  return null;
}

/** The model names of one assistant blob's content parts. */
function assistantModels(text: string): string[] {
  let message: unknown;
  try { message = JSON.parse(text); } catch { return []; }
  const content = (message as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return [];
  const models: string[] = [];
  for (const part of content) {
    const name = (part as { providerOptions?: { cursor?: { modelName?: unknown } } } | null)?.providerOptions?.cursor?.modelName;
    if (named(name)) models.push(name);
  }
  return models;
}

/** The model one system blob's prompt fingerprint names, or null. */
function systemModel(text: string): string | null {
  let message: unknown;
  try { message = JSON.parse(text); } catch { return null; }
  const name = (message as { providerOptions?: { cursor?: { systemPromptFingerprint?: { model?: unknown } } } } | null)
    ?.providerOptions?.cursor?.systemPromptFingerprint?.model;
  return named(name) ? name : null;
}

/** One protobuf field of a message: a varint's value, or a length-delimited payload. */
type ProtoField = { field: number; value?: number; bytes?: Buffer };

/** The top-level fields of a protobuf message, or null when the bytes are
 * not one. Fixed-width fields are skipped. */
function protoFields(bytes: Buffer): ProtoField[] | null {
  const fields: ProtoField[] = [];
  let at = 0;
  const varint = (): number | null => {
    let value = 0, shift = 1;
    for (let count = 0; count < 10; count += 1) {
      if (at >= bytes.length) return null;
      const byte = bytes[at++]!;
      value += (byte & 0x7f) * shift;
      if (byte < 0x80) return value;
      shift *= 128;
    }
    return null;
  };
  while (at < bytes.length) {
    const key = varint();
    if (key === null || key < 8) return null;
    const field = Math.floor(key / 8), wire = key % 8;
    if (wire === 0) { const value = varint(); if (value === null) return null; fields.push({ field, value }); }
    else if (wire === 2) {
      const length = varint();
      if (length === null || at + length > bytes.length) return null;
      fields.push({ field, bytes: bytes.subarray(at, at + length) });
      at += length;
    } else if (wire === 1 || wire === 5) { at += wire === 1 ? 8 : 4; if (at > bytes.length) return null; }
    else return null;
  }
  return fields;
}

/** The token count a conversation state blob records, or null when the
 * blob is not one. A state is the `ConversationStateStructure` message of
 * the 2026.12.10 bundle: `turns` (field 8, blob ids of 32 bytes) and
 * `token_details` (field 5: `used_tokens` 1, `max_tokens` 2). */
function stateUsedTokens(bytes: Buffer): number | null {
  const fields = protoFields(bytes);
  if (fields === null) return null;
  const turns = fields.filter((entry) => entry.field === 8);
  const details = fields.filter((entry) => entry.field === 5);
  if (turns.length === 0 || details.length !== 1 || turns.some((entry) => entry.bytes?.length !== 32) || details[0]!.bytes === undefined) return null;
  const inner = protoFields(details[0]!.bytes);
  const used = inner?.find((entry) => entry.field === 1)?.value, max = inner?.find((entry) => entry.field === 2)?.value;
  return used !== undefined && max !== undefined && used > 0 && Number.isSafeInteger(used) ? used : null;
}

export interface CursorChatRecord {
  /** Every model the chat's assistant messages name, each once; when none
   * of them names one, every model its system messages name. */
  models: string[];
  /** The token count of each model request so far, oldest first: the
   * prompt and the reply together. Cursor's backend sends a new
   * conversation state after each model request, and each state records
   * the tokens that request used (`token_details.used_tokens`). The
   * client stores every state, usually twice, so equal neighbors are one
   * request. Live on 2026-12-13: a run of one request recorded 24801,
   * the run's own total. */
  requests: number[];
}

/** The chat's record as it stands; null without a readable record. Never
 * throws. The store is copied out and read from the copy. */
export function readCursorChatRecord(directory: string | null): CursorChatRecord | null {
  if (directory === null) return null;
  let copy: string | null = null;
  let database: Database | undefined;
  try {
    copy = mkdtempSync(join(tmpdir(), "codemux-cursor-chat-"));
    let found = false;
    for (const suffix of ["", "-wal", "-shm"]) {
      const file = join(directory, `store.db${suffix}`);
      if (lstatSync(file, { throwIfNoEntry: false }) === undefined) continue;
      const data = readFileBytesBounded(file, { maxBytes: MAX_STORE_BYTES, label: "cursor chat store", noFollow: true });
      writeFileSync(join(copy, `store.db${suffix}`), data, { mode: 0o600, flag: "wx" });
      if (suffix === "") found = true;
    }
    if (!found) return null;
    // The copy is private, and a store in write-ahead mode whose log was
    // already folded in cannot be opened read-only: SQLite has to create
    // the shared-memory file beside it.
    database = new Database(join(copy, "store.db"));
    // In the order the client stored them.
    const rows = database.query("SELECT data FROM blobs ORDER BY rowid LIMIT ?").all(MAX_BLOBS + 1) as Array<{ data: Uint8Array | string | null }>;
    if (rows.length > MAX_BLOBS) return null;
    const assistant = new Set<string>(), system = new Set<string>();
    const requests: number[] = [];
    for (const row of rows) {
      if (row.data === null) continue;
      const bytes = Buffer.from(row.data);
      const head = bytes.subarray(0, ASSISTANT_PREFIX.length).toString("latin1");
      if (head === ASSISTANT_PREFIX) for (const model of assistantModels(bytes.toString("utf8"))) assistant.add(model);
      else if (head.startsWith(SYSTEM_PREFIX)) { const model = systemModel(bytes.toString("utf8")); if (model !== null) system.add(model); }
      else if (!head.startsWith("{")) {
        const used = stateUsedTokens(bytes);
        if (used !== null && requests[requests.length - 1] !== used) requests.push(used);
      }
    }
    return { models: assistant.size > 0 ? [...assistant] : [...system], requests };
  } catch {
    return null;
  } finally {
    try { database?.close(); } catch { /* the copy is removed next */ }
    if (copy !== null) rmSync(copy, { recursive: true, force: true });
  }
}

/** The models the chat record names (see CursorChatRecord); null without a readable record. */
export function cursorRecordedModels(directory: string | null): string[] | null {
  return readCursorChatRecord(directory)?.models ?? null;
}

/** The one model the chat record names, or null: no record, no name, or
 * more than one model. Never throws. */
export function cursorServedModel(stateRoot: string, chatId: string | null): string | null {
  if (chatId === null) return null;
  const models = cursorRecordedModels(cursorChatDirectory(stateRoot, chatId));
  return models !== null && models.length === 1 ? models[0]! : null;
}
