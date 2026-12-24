/** A session's `--max-budget-usd` on Z.AI, Pi and Cursor
 * (src/session/session-budget-carriers.ts). One test per harness and
 * carrier. Fixtures only; no harness is run. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import type { CursorAdapter } from "../src/adapters/cursor.js";
import { buildPiSessionCommand } from "../src/session/pi-session.js";
import { buildEvent } from "../src/session/protocol.js";
import { codemuxFatalMessage } from "../src/session/process-fatal.js";
import { PI_SESSION_BUDGET, SESSION_BUDGET_HARNESSES } from "../src/session/session-budget-carriers.js";
import { openSessionMeter, sessionWantsMeter, type SessionMeter, type SessionMeterInput } from "../src/session/session-meter.js";
import { readSessionSpend, SESSION_ANNOUNCED, writeSessionSpend } from "../src/session/session-spend.js";
import type { RunRequest } from "../src/types.js";
import { TRY_UNPROVEN_ENV, UNPROVEN_CARRIERS } from "../src/unproven-carriers.js";
import { cursorReasoningBlob, cursorStateBlob, cursorSystemBlob, writeCursorChat } from "./helpers/cursor-chat.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-session-harness-budget-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const registryPath = join(root, "state", "live-sessions.json");
const open: SessionMeter[] = [];
const tried = process.env[TRY_UNPROVEN_ENV];
afterEach(async () => {
  for (const meter of open.splice(0)) await meter.end();
  SESSION_ANNOUNCED.id = null;
  if (tried === undefined) delete process.env[TRY_UNPROVEN_ENV]; else process.env[TRY_UNPROVEN_ENV] = tried;
});
let homes = 0;
const home = (): string => { const path = join(root, `home-${homes++}`); mkdirSync(path, { recursive: true }); return path; };
const input = (runLike: RunRequest, extra: Partial<SessionMeterInput> = {}): SessionMeterInput =>
  ({ model: runLike.model, maxBudgetUsd: runLike.maxBudgetUsd, overrides: [], networkRestricted: false, printOnly: false, registryPath, resumeId: undefined, runLike, ...extra });

/** The session spend-limit carriers that still wait for a live run. */
const SESSION_UNPROVEN = ["cursor", "pi"];
test("the three harnesses have a carrier each, and those without a live run are listed with their proof command", () => {
  expect([...SESSION_BUDGET_HARNESSES].sort()).toEqual(["cursor", "pi", "zai"]);
  expect(Object.keys(UNPROVEN_CARRIERS["session.max-budget-usd"]).sort()).toEqual(SESSION_UNPROVEN);
  for (const cell of Object.values(UNPROVEN_CARRIERS)) for (const command of Object.values(cell)) expect(command).toStartWith("CODEMUX_TRY_UNPROVEN=1 ");
});

// Live on 2026-12-24 (macOS, Cursor 2026.12.23): the turn driver announces the session with buildEvent, which did not
// name the id, so the session's spend was not recorded and Cursor's chat record was read as empty.
test("every session_started announcement names the id the spend is recorded under", () => {
  buildEvent(1, "", "session_started", null, {});
  expect(SESSION_ANNOUNCED.id).toBeNull();
  buildEvent(2, "turn-driver-session", "turn_started", null, {});
  expect(SESSION_ANNOUNCED.id).toBeNull();
  buildEvent(3, "turn-driver-session", "session_started", null, {});
  expect(SESSION_ANNOUNCED.id).toBe("turn-driver-session");
  const record = readFileSync(join(import.meta.dir, "..", "src/session/turn-driver-record.ts"), "utf8");
  expect(record).toContain('buildEvent(++this.seq, this.sessionIdOrEmpty(), "session_started"');
});

describe("zai: the provider meter keeps a session's spend limit", () => {
  const env = (): NodeJS.ProcessEnv => ({ PATH: "", HOME: home(), ZAI_API_KEY: "synthetic-zai-key-0123456789", CODEMUX_ZAI_PROVIDER_INPUT_USD_PER_MTOK: "1", CODEMUX_ZAI_PROVIDER_OUTPUT_USD_PER_MTOK: "1" });

  test("on Z.AI's own key every turn's ANTHROPIC_BASE_URL is the meter's, Claude Code's own flag is not passed, and the spend is recorded; it has a live run, so nothing asks to try it", async () => {
    delete process.env[TRY_UNPROVEN_ENV];
    const adapter = getAdapter("zai", env());
    const runLike: RunRequest = { agent: "zai", prompt: "", maxBudgetUsd: 2 };
    expect(sessionWantsMeter(adapter, 2, runLike)).toBe(true);
    const meter = openSessionMeter(adapter, input(runLike))!;
    expect(runLike.maxBudgetUsd).toBeUndefined();
    expect(adapter.getEnv().ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/.*\/api\/anthropic$/);
    SESSION_ANNOUNCED.id = "zai-session";
    const lines = await meter.end();
    expect(lines[0]).toBe("codemux: provider meter: 0 model request(s); spent 0 of 2 USD");
    expect(readSessionSpend(registryPath, "zai-session")).toEqual({ limit_usd: 2, spent_usd: 0, requests: 0 });
    expect(adapter.getEnv().ANTHROPIC_BASE_URL).toBe("https://api.z.ai/api/anthropic");
  });

  test("on a provider override the meter stands in front of the override endpoint", async () => {
    delete process.env[TRY_UNPROVEN_ENV];
    const adapter = getAdapter("zai", { ...env(), CODEMUX_ZAI_PROVIDER_BASE_URL: "http://127.0.0.1:9/anthropic", CODEMUX_ZAI_PROVIDER_API_KEY: "synthetic-key", CODEMUX_ZAI_PROVIDER_MODEL: "model-1" });
    const override = adapter.providerOverride();
    const meter = openSessionMeter(adapter, input({ agent: "zai", prompt: "", maxBudgetUsd: 2 }, { overrides: [override] }))!;
    open.push(meter);
    expect(adapter.getEnv().ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
    expect(adapter.getEnv().ANTHROPIC_BASE_URL).not.toContain(":9/");
  });
});

describe("pi: the budget extension keeps a session's spend limit", () => {
  test("the carrier has no live run yet: the session is refused until it asks to try it", () => {
    delete process.env[TRY_UNPROVEN_ENV];
    expect(() => sessionWantsMeter(getAdapter("pi", { PATH: "", HOME: home() }), 1)).toThrow("--max-budget-usd is not supported on a session for pi: the carrier is implemented");
  });

  test("every turn loads the extension, written with what the session spent so far; the spend is recorded and a resume starts from it", async () => {
    process.env[TRY_UNPROVEN_ENV] = "1";
    const own = home();
    const adapter = getAdapter("pi", { PATH: "", HOME: own });
    const runLike: RunRequest = { agent: "pi", prompt: "", maxBudgetUsd: 2 };
    expect(sessionWantsMeter(adapter, 2, runLike)).toBe(true);
    const meter = openSessionMeter(adapter, input(runLike))!;
    // The run's own extension is not prepared again on each turn.
    expect(runLike.maxBudgetUsd).toBeUndefined();
    const budget = PI_SESSION_BUDGET.current!;
    const first = budget.write();
    expect(buildPiSessionCommand({ sessionId: "s1", autonomy: "read-only", budgetExtensionPath: first }).join(" ")).toContain(`--extension ${first}`);
    expect(buildPiSessionCommand({ sessionId: "s1", autonomy: "read-only" })).not.toContain("--extension");
    expect(readFileSync(first, "utf8")).toContain("limit:2, spent:0,");
    const evidence = /appendFileSync\("([^"]+)"/.exec(readFileSync(first, "utf8"))![1]!;
    appendFileSync(evidence, `${JSON.stringify({ kind: "charge", total: 0.75, status: "active" })}\n`);
    expect(readFileSync(budget.write(), "utf8")).toContain("limit:2, spent:0.75,");
    SESSION_ANNOUNCED.id = "pi-session";
    expect((await meter.end()).slice(1)).toEqual(["codemux: pi budget: 1 charged request(s); spent 0.75 of 2 USD at Pi's own prices"]);
    expect(PI_SESSION_BUDGET.current).toBeNull();
    expect(existsSync(first)).toBe(false);
    expect(readSessionSpend(registryPath, "pi-session")).toEqual({ limit_usd: 2, spent_usd: 0.75, requests: 1 });

    const resumed = openSessionMeter(adapter, input({ agent: "pi", prompt: "", maxBudgetUsd: 2 }, { resumeId: "pi-session" }))!;
    expect(readFileSync(PI_SESSION_BUDGET.current!.write(), "utf8")).toContain("limit:2, spent:0.75,");
    expect((await resumed.end())[1]).toBe("codemux: pi budget: 0 charged request(s); spent 0.75 of 2 USD at Pi's own prices");
    writeSessionSpend(registryPath, "pi-session", { limit_usd: 2, spent_usd: 2.5, requests: 3 });
    expect(() => openSessionMeter(adapter, input({ agent: "pi", prompt: "", maxBudgetUsd: 2 }, { resumeId: "pi-session" })))
      .toThrow("session pi-session has reached its spend limit: 2.5 USD spent of 2 USD");
  });

  test("a provider override is refused by the adapter, as on a run", () => {
    const adapter = getAdapter("pi", { PATH: "", HOME: home(), CODEMUX_PI_PROVIDER_BASE_URL: "http://127.0.0.1:9/v1", CODEMUX_PI_PROVIDER_API_KEY: "synthetic-key", CODEMUX_PI_PROVIDER_MODEL: "model-1" });
    expect(() => adapter.forMeteredCommand().validateRunRequest({ agent: "pi", prompt: "x", maxBudgetUsd: 1, autonomy: "read-only" })).toThrow("Pi USD budgets require native model prices");
  });
});

describe("cursor: the chat record keeps a session's spend limit", () => {
  const CHAT = "33333333-3333-4333-8333-333333333333";

  test("the carrier has no live run yet: the session is refused until it asks to try it", () => {
    delete process.env[TRY_UNPROVEN_ENV];
    expect(() => sessionWantsMeter(getAdapter("cursor", { PATH: "", HOME: home() }), 1)).toThrow("--max-budget-usd is not supported on a session for cursor: the carrier is implemented");
  });

  test("the session's chat is read while the process lives; at the limit the session is ended with the reason, and the spend is recorded", async () => {
    process.env[TRY_UNPROVEN_ENV] = "1";
    const adapter = getAdapter("cursor", { PATH: "", HOME: home() }) as CursorAdapter;
    expect(() => openSessionMeter(adapter, input({ agent: "cursor", prompt: "", model: "composer-2.5", maxBudgetUsd: 1 }))).toThrow("has none");
    const runLike: RunRequest = { agent: "cursor", prompt: "", model: "gpt-6-sol", maxBudgetUsd: 1 };
    const meter = openSessionMeter(adapter, input(runLike))!;
    // The run's own monitor, a stdout sink, is not attached to the turns.
    expect(runLike.maxBudgetUsd).toBeUndefined();
    const stopped: string[] = [];
    meter.onLimit!((message) => { stopped.push(message); });
    SESSION_ANNOUNCED.id = CHAT;
    writeCursorChat(adapter.recordStateRoot(), CHAT, [cursorSystemBlob("gpt-6-sol"), cursorReasoningBlob("gpt-6-sol"), cursorStateBlob(9_000_000)]);
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    expect(stopped).toEqual(["the session reached its spend limit of 1 USD"]);
    expect(codemuxFatalMessage({ kind: "spend-limit", error: stopped[0], bytes: 0 })).toBe("the session reached its spend limit of 1 USD");
    const lines = await meter.end();
    expect(lines[0]).toContain("session.max-budget-usd on cursor has no live proof yet");
    expect(lines[1]).toMatch(/^codemux: Cursor's chat record: 1 model request\(s\); spent [\d.]+ of 1 USD at list prices$/);
    expect(lines[2]).toBe("codemux: the session reached its spend limit of 1 USD; the session was ended");
    const recorded = readSessionSpend(registryPath, CHAT)!;
    expect(recorded.spent_usd).toBeGreaterThanOrEqual(1);
    expect(() => openSessionMeter(adapter, input({ agent: "cursor", prompt: "", model: "gpt-6-sol", maxBudgetUsd: 1 }, { resumeId: CHAT }))).toThrow(`session ${CHAT} has reached its spend limit`);
  });
});
