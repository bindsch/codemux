import { expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAdapter } from "../../src/adapters/index.js";
import { cursorListCost } from "../../src/adapters/cursor-spend.js";
import { cursorServedModel } from "../../src/cursor-chat-record.js";
import { PARITY, type ParityFeature } from "../../src/parity/index.js";

/** The message blobs of a Cursor chat store, in the shapes recorded live
 * on 2026-12-13 (Cursor 2026.12.10). */
export const cursorSystemBlob = (model: string): string => JSON.stringify({ role: "system", content: "You are an AI coding assistant.",
  providerOptions: { cursor: { systemPromptFingerprint: { content: "b61awc", mode: "3", model, agentType: "cli" } } } });
export const cursorReasoningBlob = (model: string, text = "OK"): string => JSON.stringify({ role: "assistant",
  content: [{ type: "reasoning", text: "", signature: "sig", providerOptions: { cursor: { modelName: model } } }, { type: "text", text }],
  id: "msg_1", providerOptions: { cursor: { modelProviderMessageId: "msg_1" } } });
export const cursorTextBlob = (text = "OK"): string => JSON.stringify({ role: "assistant", content: [{ type: "text", text }], id: "msg_2",
  providerOptions: { cursor: { modelProviderMessageId: "msg_2", openaiPhase: "final_answer" } } });

const varint = (value: number): number[] => {
  const bytes: number[] = [];
  for (let rest = value; ; rest = Math.floor(rest / 128)) {
    if (rest < 128) { bytes.push(rest); return bytes; }
    bytes.push((rest % 128) | 0x80);
  }
};
const delimited = (field: number, payload: number[]): number[] => [...varint(field * 8 + 2), ...varint(payload.length), ...payload];

/** A conversation state blob (`ConversationStateStructure`, 2026.12.10):
 * one turn id of 32 bytes in field 8 and the token details in field 5
 * (`used_tokens` 1, `max_tokens` 2). The options build blobs that are not
 * a state. */
export function cursorStateBlob(usedTokens: number, shape: { turns?: number; turnBytes?: number; details?: boolean } = {}): Uint8Array {
  const turn = delimited(8, Array.from({ length: shape.turnBytes ?? 32 }, (_, index) => index));
  const details = delimited(5, [...varint(1 * 8), ...varint(usedTokens), ...varint(2 * 8), ...varint(272000)]);
  // Field 10 is the conversation mode, a plain number.
  return Uint8Array.from([...(shape.details === false ? [] : details), ...Array.from({ length: shape.turns ?? 1 }).flatMap(() => turn), ...varint(10 * 8), 3]);
}

/** Writes one chat's store under a state root; with `append`, adds blobs to the store that is there. */
export function writeCursorChat(root: string, chat: string, blobs: Array<string | Uint8Array>, append = false, project = "7408cdfe753bf199ae5e7233d705c6d6"): void {
  const directory = join(root, "chats", project, chat);
  mkdirSync(directory, { recursive: true });
  const database = new Database(join(directory, "store.db"));
  // Write-ahead mode, as cursor-agent keeps its stores: after the close the
  // log is folded in and the file alone remains.
  database.run("PRAGMA journal_mode = WAL");
  if (!append) {
    database.run("CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB)");
    database.run("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
  }
  const count = (database.query("SELECT COUNT(*) AS n FROM blobs").get() as { n: number }).n;
  blobs.forEach((blob, index) => database.run("INSERT INTO blobs VALUES (?, ?)", [`blob-${count + index}`, typeof blob === "string" ? Buffer.from(blob) : blob]));
  database.close();
}

/** A new state root that holds one chat. The caller removes it. */
export function cursorStateRoot(chat: string, blobs: Array<string | Uint8Array>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-cursor-chat-")));
  writeCursorChat(root, chat, blobs);
  return root;
}

/** The executable check behind Cursor's served-model, cost and spend-limit
 * run cells, which codemux keeps from Cursor's own reports
 * (src/cursor-chat-record.ts, src/adapters/cursor-spend.ts). */
export function cursorRecordOutcome(feature: ParityFeature, chat: string): { message: string | null; code: number | null } | undefined {
  if (feature !== "run.served-model-evidence" && feature !== "run.cost" && feature !== "run.max-budget-usd") return undefined;
  expect(PARITY.cursor[feature].state, feature).toBe("supported");
  if (feature === "run.served-model-evidence") {
    const root = cursorStateRoot(chat, [cursorSystemBlob("parity"), cursorReasoningBlob("parity-served")]);
    try { expect(cursorServedModel(root, chat)).toBe("parity-served"); }
    finally { rmSync(root, { recursive: true, force: true }); }
  } else if (feature === "run.cost") {
    const usage = { input_tokens: 1_000_000, output_tokens: 0, cached_input_tokens: 0, total_tokens: 1_000_000, cost_usd: null };
    expect(cursorListCost(usage, "gpt-6-sol", "gpt-6-sol-none", "2026-12-13T00:00:00Z")).toBe(2);
  } else {
    const request = { agent: "cursor" as const, prompt: "parity", resultJson: true, maxBudgetUsd: 1, model: "gpt-6-sol", autonomy: "high" as const };
    expect(() => getAdapter("cursor", { PATH: "" }).forMeteredCommand().validateRunRequest(request)).not.toThrow();
    expect(() => getAdapter("cursor", { PATH: "" }).validateRunRequest(request)).toThrow("cursor has no spend limit flag; --max-budget-usd is unsupported");
    expect(() => getAdapter("cursor", { PATH: "" }).forMeteredCommand().validateRunRequest({ ...request, model: "composer-2.5" })).toThrow("has none");
  }
  return { message: null, code: null };
}
