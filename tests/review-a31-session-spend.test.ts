/** Review a31, majors 1 and 2: every carrier of a session's `--max-budget-usd` marks its record when the process's spend
 * is not fully known and refuses a resume of a marked record, and a Cursor chat that cannot be read does not take the
 * spend already read out of the record. Fixtures only; no harness is run. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import type { CursorAdapter } from "../src/adapters/cursor.js";
import { cursorChatDirectory } from "../src/cursor-chat-record.js";
import { CursorRecordBudget } from "../src/cursor-record-budget.js";
import { piEvidenceReading } from "../src/pi-launch-budget.js";
import { PI_SESSION_BUDGET } from "../src/session/session-budget-carriers.js";
import { openSessionMeter, type SessionMeter, type SessionMeterInput } from "../src/session/session-meter.js";
import { readSessionSpend, SESSION_ANNOUNCED, writeSessionSpend } from "../src/session/session-spend.js";
import type { RunRequest } from "../src/types.js";
import { TRY_UNPROVEN_ENV } from "../src/unproven-carriers.js";
import { cursorReasoningBlob, cursorStateBlob, cursorSystemBlob, writeCursorChat } from "./helpers/cursor-chat.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-a31-spend-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const registryPath = join(root, "state", "live-sessions.json");
const open: SessionMeter[] = [];
const tried = process.env[TRY_UNPROVEN_ENV];
afterEach(async () => {
  for (const meter of open.splice(0)) await meter.end();
  SESSION_ANNOUNCED.id = null;
  SESSION_ANNOUNCED.turns = 0;
  if (tried === undefined) delete process.env[TRY_UNPROVEN_ENV]; else process.env[TRY_UNPROVEN_ENV] = tried;
});
let homes = 0;
const home = (): string => { const path = join(root, `home-${homes++}`); mkdirSync(path, { recursive: true }); return path; };
const input = (runLike: RunRequest, extra: Partial<SessionMeterInput> = {}): SessionMeterInput =>
  ({ model: runLike.model, maxBudgetUsd: runLike.maxBudgetUsd, overrides: [], networkRestricted: false, printOnly: false, registryPath, resumeId: undefined, runLike, ...extra });
const zaiEnv = (): NodeJS.ProcessEnv => ({ PATH: "", HOME: home(), ZAI_API_KEY: "synthetic-zai-key-0123456789", CODEMUX_ZAI_PROVIDER_INPUT_USD_PER_MTOK: "1", CODEMUX_ZAI_PROVIDER_OUTPUT_USD_PER_MTOK: "1",
  CODEMUX_ZAI_PROVIDER_BASE_URL: "http://127.0.0.1:9/anthropic", CODEMUX_ZAI_PROVIDER_API_KEY: "synthetic-key", CODEMUX_ZAI_PROVIDER_MODEL: "model-1" });
const CHAT = "44444444-4444-4444-8444-444444444444";

describe("a resume under a spend limit is refused on every carrier while the record's spend is unknown", () => {
  const marked = (id: string): void => writeSessionSpend(registryPath, id, { limit_usd: 2, spent_usd: 0.1, requests: 1, unpriced: "a model response could not be priced" });
  const refusal = (id: string): string => `session ${id}'s spend is unknown (a model response could not be priced), so its spend limit cannot be kept`;

  test("the provider meter (Z.AI)", () => {
    marked("zai-marked");
    expect(() => openSessionMeter(getAdapter("zai", zaiEnv()), input({ agent: "zai", prompt: "", maxBudgetUsd: 2 }, { resumeId: "zai-marked" }))).toThrow(refusal("zai-marked"));
  });

  test("the provider meter on an override (Codex)", () => {
    marked("codex-marked");
    const adapter = getAdapter("codex", { PATH: "", HOME: home(), CODEMUX_CODEX_PROVIDER_BASE_URL: "http://127.0.0.1:9/v1", CODEMUX_CODEX_PROVIDER_API_KEY: "synthetic-key", CODEMUX_CODEX_PROVIDER_MODEL: "model-1" });
    expect(() => openSessionMeter(adapter, input({ agent: "codex", prompt: "", maxBudgetUsd: 2 }, { resumeId: "codex-marked", overrides: [adapter.providerOverride()] }))).toThrow(refusal("codex-marked"));
  });

  test("Pi's budget extension", () => {
    process.env[TRY_UNPROVEN_ENV] = "1";
    marked("pi-marked");
    expect(() => openSessionMeter(getAdapter("pi", { PATH: "", HOME: home() }), input({ agent: "pi", prompt: "", maxBudgetUsd: 2 }, { resumeId: "pi-marked" }))).toThrow(refusal("pi-marked"));
    expect(PI_SESSION_BUDGET.current).toBeNull();
  });

  test("Cursor's chat record", () => {
    process.env[TRY_UNPROVEN_ENV] = "1";
    marked("cursor-marked");
    expect(() => openSessionMeter(getAdapter("cursor", { PATH: "", HOME: home() }), input({ agent: "cursor", prompt: "", model: "gpt-6-sol", maxBudgetUsd: 2 }, { resumeId: "cursor-marked" })))
      .toThrow(refusal("cursor-marked"));
  });
});

describe("a session process whose spend is not fully known marks its record", () => {
  test("the provider meter: a model request that got no answer stops the meter as unpriced, and the record says so", async () => {
    const adapter = getAdapter("zai", zaiEnv());
    const meter = openSessionMeter(adapter, input({ agent: "zai", prompt: "", maxBudgetUsd: 2 }, { overrides: [adapter.providerOverride()] }))!;
    open.push(meter);
    const env = adapter.getEnv();
    const response = await fetch(`${env.ANTHROPIC_BASE_URL}/v1/messages`, { method: "POST",
      headers: { "content-type": "application/json", "x-api-key": String(env.ANTHROPIC_AUTH_TOKEN ?? env.ANTHROPIC_API_KEY) },
      body: JSON.stringify({ model: "model-1", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }) });
    expect(response.status).toBe(502); // nothing listens on the override endpoint
    SESSION_ANNOUNCED.id = "zai-unpriced";
    const lines = await open.splice(0)[0]!.end();
    expect(lines.join("\n")).toContain("codemux: the session's spend is unknown (a model response could not be priced), so its spend limit cannot be kept; a resume with --max-budget-usd is refused");
    expect(readSessionSpend(registryPath, "zai-unpriced")?.unpriced).toBe("a model response could not be priced");
    expect(() => openSessionMeter(getAdapter("zai", zaiEnv()), input({ agent: "zai", prompt: "", maxBudgetUsd: 2 }, { resumeId: "zai-unpriced" }))).toThrow("spend is unknown");
  });

  test("Pi: a failure in the budget evidence", async () => {
    process.env[TRY_UNPROVEN_ENV] = "1";
    const adapter = getAdapter("pi", { PATH: "", HOME: home() });
    const meter = openSessionMeter(adapter, input({ agent: "pi", prompt: "", maxBudgetUsd: 2 }))!;
    const extension = PI_SESSION_BUDGET.current!.write();
    const evidence = /appendFileSync\("([^"]+)"/.exec(readFileSync(extension, "utf8"))![1]!;
    appendFileSync(evidence, `${JSON.stringify({ kind: "charge", total: 0.25, status: "active" })}\n${JSON.stringify({ kind: "failure", message: "a response stated no cost" })}\n`);
    SESSION_ANNOUNCED.id = "pi-unpriced";
    await meter.end();
    expect(readSessionSpend(registryPath, "pi-unpriced")).toEqual({ limit_usd: 2, spent_usd: 0.25, requests: 1, unpriced: "a response stated no cost" });
  });

  test("Pi: a charge whose total is not an amount is a failure, never a charge of nothing", () => {
    const reading = piEvidenceReading(`${JSON.stringify({ kind: "charge", total: 0.5 })}\n${JSON.stringify({ kind: "charge", total: "1.5" })}\n`, 2);
    expect(reading).toEqual({ spentUsd: 0.5, charges: 2, exhausted: false, failure: "the budget evidence holds a charge without a valid total" });
  });

  test("Cursor: a chat store that stops opening keeps the spend already read, and the record is marked", async () => {
    process.env[TRY_UNPROVEN_ENV] = "1";
    const adapter = getAdapter("cursor", { PATH: "", HOME: home() }) as CursorAdapter;
    const meter = openSessionMeter(adapter, input({ agent: "cursor", prompt: "", model: "gpt-6-sol", maxBudgetUsd: 1000 }))!;
    meter.onLimit!(() => {});
    SESSION_ANNOUNCED.id = CHAT;
    writeCursorChat(adapter.recordStateRoot(), CHAT, [cursorSystemBlob("gpt-6-sol"), cursorReasoningBlob("gpt-6-sol"), cursorStateBlob(9_000_000)]);
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    writeFileSync(join(cursorChatDirectory(adapter.recordStateRoot(), CHAT)!, "store.db"), "not a database");
    await meter.end();
    const recorded = readSessionSpend(registryPath, CHAT)!;
    expect(recorded.spent_usd).toBeGreaterThan(0);
    expect(recorded.requests).toBe(1);
    expect(recorded.unpriced).toContain("Cursor's chat record could not be read");
  });

  test("Cursor: turns that ran with no request in the chat record leave the spend unknown", async () => {
    process.env[TRY_UNPROVEN_ENV] = "1";
    const adapter = getAdapter("cursor", { PATH: "", HOME: home() }) as CursorAdapter;
    const meter = openSessionMeter(adapter, input({ agent: "cursor", prompt: "", model: "gpt-6-sol", maxBudgetUsd: 1 }))!;
    SESSION_ANNOUNCED.id = "55555555-5555-4555-8555-555555555555";
    SESSION_ANNOUNCED.turns = 2;
    await meter.end();
    expect(readSessionSpend(registryPath, "55555555-5555-4555-8555-555555555555")?.unpriced).toBe("Cursor's chat recorded no model request for 2 turn(s)");
  });
});

describe("CursorRecordBudget: a reading that cannot read a chat is partial", () => {
  test("the counts of the reading before it are kept, and the reading names the store", () => {
    const stateRoot = join(root, "cursor-state");
    const monitor = new CursorRecordBudget(stateRoot, 1000, "gpt-6-sol", () => {}, () => CHAT, 60_000);
    monitor.poll(); // the baseline: the chat holds nothing yet
    writeCursorChat(stateRoot, CHAT, [cursorSystemBlob("gpt-6-sol"), cursorReasoningBlob("gpt-6-sol"), cursorStateBlob(9_000_000)]);
    monitor.poll();
    writeFileSync(join(cursorChatDirectory(stateRoot, CHAT)!, "store.db"), "not a database");
    const reading = monitor.end();
    expect(reading.requests).toBe(1);
    expect(reading.spentUsd).toBeGreaterThan(0);
    expect(reading.unreadable).toContain("did not open");
  });
});
