import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OpenHandsAdapter } from "../src/adapters/openhands.js";
import { RUN_DECLARATIONS } from "../src/parity/declarations-run.js";
import {
  OPENHANDS_BASE_STATE, openhandsConversationId, openhandsTurnUsage, openhandsUsageFromState, readOpenhandsConversationUsage, readOpenhandsUsage,
} from "../src/result-envelope/openhands-usage.js";
import { SESSION_DECLARATIONS } from "../src/parity/declarations-session.js";
import { OPENHANDS_DRIVER_PROFILE } from "../src/session/openhands-driver.js";

// Token usage of an openhands run comes from the saved state of the
// conversation the run names on stdout (OpenHands 1.16.0). The state shape
// below is the one a live run wrote on 2026-12-11.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });

const ID = "c63bbf9f0eba43ea944b158c063ee29e";
const tokens = (prompt: number, completion: number, read: number, write: number) => ({
  model_name: "openai/m", accumulated_cost: 0,
  accumulated_token_usage: { model: "openai/m", prompt_tokens: prompt, completion_tokens: completion,
    cache_read_tokens: read, cache_write_tokens: write, reasoning_tokens: 0, context_window: 0, per_turn_token: 1, response_id: "" },
});
const state = (metrics: unknown) => JSON.stringify({ id: ID, agent: { llm: { model: "openai/m" } }, stats: { usage_to_metrics: metrics } });
const event = JSON.stringify({ kind: "MessageEvent", source: "agent", llm_message: { role: "assistant", content: [{ type: "text", text: "OK" }] } });
const stdout = `${event}\nGoodbye! \u{1F44B}\n\u001b[36mConversation ID: ${ID}\u001b[0m\nHint: run openhands --resume ${ID} to resume this conversation.\n`;

describe("openhands run usage", () => {
  test("the cell is declared supported", () => {
    expect(RUN_DECLARATIONS.openhands["run.usage"].state).toBe("supported");
  });

  test("reads the conversation id from the last lines of stdout only", () => {
    expect(openhandsConversationId(stdout)).toBe(ID);
    expect(openhandsConversationId(`${event}\nGoodbye!\n`)).toBeNull();
    expect(openhandsConversationId(`Conversation ID: ${ID}\n${"line\n".repeat(20)}`)).toBeNull();
    expect(openhandsConversationId("Conversation ID: not-hex\n")).toBeNull();
  });

  test("sums the usage ids and separates cached input from uncached", () => {
    expect(openhandsUsageFromState(state({ agent: tokens(13962, 22, 768, 0), condenser: tokens(100, 5, 0, 32) })))
      .toEqual({ input_tokens: 13262, output_tokens: 27, cached_input_tokens: 800, total_tokens: 14089, cost_usd: null });
  });

  test("reports nothing rather than a partial or impossible count", () => {
    const empty = { input_tokens: null, output_tokens: null, cached_input_tokens: null, total_tokens: null, cost_usd: null };
    const broken = tokens(10, 1, 0, 0);
    (broken.accumulated_token_usage as Record<string, unknown>).cache_read_tokens = "many";
    for (const text of ["not json", "{}", state({}), state({ agent: broken }), state({ agent: tokens(10, 1, 20, 0) }), state([])]) {
      expect(openhandsUsageFromState(text)).toEqual(empty);
    }
  });

  test("a run's result carries the usage of its own conversation", () => {
    mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
    const home = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/openhands-usage-")));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const conversations = join(home, ".openhands", "conversations");
    mkdirSync(join(conversations, ID), { recursive: true });
    writeFileSync(join(conversations, ID, OPENHANDS_BASE_STATE), state({ agent: tokens(3051, 83, 0, 0) }));
    const expected = { input_tokens: 3051, output_tokens: 83, cached_input_tokens: 0, total_tokens: 3134, cost_usd: null };
    expect(readOpenhandsUsage(stdout, conversations)).toEqual(expected);
    expect(readOpenhandsUsage(stdout, join(home, "absent")).total_tokens).toBeNull();
    const adapter = new OpenHandsAdapter({ HOME: home, PATH: "/usr/bin:/bin" });
    const raw = { stdout, stderr: "", exitCode: 0, success: true };
    const envelope = adapter.processRunResult(raw, { agent: "openhands", prompt: "p", resultJson: true });
    expect(JSON.parse(envelope.stdout).codemux.usage).toEqual(expected);
    expect(envelope.usage).toEqual(expected);
    expect(adapter.processRunResult(raw, { agent: "openhands", prompt: "p" }).usage).toEqual(expected);
    // A relocated conversations directory is the one read.
    const moved = new OpenHandsAdapter({ HOME: home, PATH: "/usr/bin:/bin", OPENHANDS_CONVERSATIONS_DIR: join(home, "elsewhere") });
    expect(moved.processRunResult(raw, { agent: "openhands", prompt: "p" }).usage?.total_tokens).toBeNull();
  });

  // Live on 2026-12-11: a two-turn session against the stand-in provider
  // (5 input and 1 output tokens per request) reported 5 and 1 on each
  // turn and 10 and 2 for the session.
  test("a session turn reports the difference between the saved state after and before it", () => {
    expect(SESSION_DECLARATIONS.openhands["session.usage"].state).toBe("supported");
    mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
    const home = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/openhands-turn-usage-")));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const conversations = join(home, ".openhands", "conversations");
    mkdirSync(join(conversations, ID), { recursive: true });
    const write = (prompt: number, completion: number, read: number) =>
      writeFileSync(join(conversations, ID, OPENHANDS_BASE_STATE), state({ agent: tokens(prompt, completion, read, 0) }));
    const dashed = `${ID.slice(0, 8)}-${ID.slice(8, 12)}-${ID.slice(12, 16)}-${ID.slice(16, 20)}-${ID.slice(20)}`;
    const profile = OPENHANDS_DRIVER_PROFILE;
    const turn = (firstTurn: boolean) => {
      const settled: (() => void)[] = [];
      profile.buildTurnCommand({ firstTurn, sessionId: firstTurn ? null : dashed, text: "p", callerHome: home, hermeticHome: null,
        onSettled: (dispose: () => void) => { settled.push(dispose); } } as never);
      return () => { for (const dispose of settled) dispose(); };
    };
    // First turn: the conversation does not exist before it.
    let done = turn(true);
    write(100, 10, 20);
    expect(profile.parseTurnOutput!(stdout, null).usage)
      .toEqual({ input_tokens: 80, output_tokens: 10, cached_input_tokens: 20, total_tokens: 110, cost_usd: null });
    done();
    // Resumed turn: only what the turn added.
    done = turn(false);
    write(250, 15, 120);
    expect(profile.parseTurnOutput!(stdout, dashed).usage)
      .toEqual({ input_tokens: 50, output_tokens: 5, cached_input_tokens: 100, total_tokens: 155, cost_usd: null });
    done();
    // A resumed turn whose earlier state is unreadable reports nothing.
    writeFileSync(join(conversations, ID, OPENHANDS_BASE_STATE), "not json");
    done = turn(false);
    write(300, 20, 120);
    expect(profile.parseTurnOutput!(stdout, dashed).usage.total_tokens).toBeNull();
    done();
    expect(readOpenhandsConversationUsage(dashed, conversations)?.total_tokens).toBe(320);
    expect(readOpenhandsConversationUsage("../escape", conversations)).toBeNull();
    const zero = { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, total_tokens: 0, cost_usd: null };
    expect(openhandsTurnUsage({ ...zero, total_tokens: 9 }, zero).total_tokens).toBeNull();
    expect(openhandsTurnUsage(null, zero).total_tokens).toBeNull();
  });
});
