/** `--effort` in Gemini and OpenHands sessions: the settings carrier of a
 * session that keeps a home of its own (src/session/session-effort.ts,
 * src/session/openhands-turn.ts) and of a plain session's turn
 * (src/session/openhands-session.ts). Files only; no harness is run.
 *
 * Live on 2026-12-23 (Linux, Gemini CLI and OpenHands 1.16.0, provider
 * override on a local endpoint): a plain `session --effort low` turn of
 * each harness answered, and its model request carried the level
 * (thinkingConfig on Gemini, reasoning_effort on OpenHands). */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { geminiSettingsWithEffort } from "../src/gemini-settings.js";
import { OPENHANDS_AGENT_SETTINGS, OPENHANDS_NO_TOOLS_REGEX } from "../src/openhands-agent-settings.js";
import { prepareGeminiSessionSettings } from "../src/session/gemini-settings.js";
import { buildOpenhandsSessionCommand } from "../src/session/openhands-session.js";
import { prepareOpenhandsSessionTurn } from "../src/session/openhands-turn.js";
import { GEMINI_SESSION_EFFORT_RECORD, geminiSessionEffortSettings } from "../src/session/session-effort.js";
import { turnArgvExtras } from "../src/session/turn-driver-launch.js";
import { getAdapter } from "../src/adapters/index.js";
import type { RunRequest } from "../src/types.js";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });
function scratch(): string {
  mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
  const base = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/session-effort-")));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  return base;
}
const entry = (model: string, thinkingConfig: object) => ({ match: { model }, modelConfig: { generateContentConfig: { thinkingConfig } } });

describe("gemini: the effort level of a session with a home of its own", () => {
  const operator = entry("my-model", { thinkingBudget: 7 });

  test("each turn writes its level and takes out the level of the turn before; the operator's entries stay", () => {
    const dir = scratch();
    let settings: Record<string, unknown> = { ui: { theme: "x" }, modelConfigs: { customOverrides: [operator], other: 1 } };
    settings = geminiSessionEffortSettings(dir, settings, "low", undefined);
    expect(settings).toEqual(geminiSettingsWithEffort({ ui: { theme: "x" }, modelConfigs: { customOverrides: [operator], other: 1 } }, "low"));
    expect(JSON.parse(readFileSync(join(dir, GEMINI_SESSION_EFFORT_RECORD), "utf8"))).toHaveLength(2);
    // A resume with another level: one set of entries, the new one.
    settings = geminiSessionEffortSettings(dir, settings, "high", undefined);
    expect((settings.modelConfigs as { customOverrides: unknown[] }).customOverrides).toEqual(
      [operator, entry("chat-base-3", { thinkingLevel: "HIGH" }), entry("chat-base-2.5", { thinkingBudget: 24576 })]);
    // The same level again changes nothing.
    expect(geminiSessionEffortSettings(dir, settings, "high", undefined)).toEqual(settings);
    // A resume without the option leaves the operator's settings alone and removes the record.
    settings = geminiSessionEffortSettings(dir, settings, undefined, undefined);
    expect(settings).toEqual({ ui: { theme: "x" }, modelConfigs: { customOverrides: [operator], other: 1 } });
    expect(existsSync(join(dir, GEMINI_SESSION_EFFORT_RECORD))).toBe(false);
  });

  test("with no operator entry the settings return to having no model configuration", () => {
    const dir = scratch();
    const withLevel = geminiSessionEffortSettings(dir, { ui: 1 }, "medium", "gemini-2.5-flash-lite");
    expect((withLevel.modelConfigs as { customOverrides: unknown[] }).customOverrides.length).toBeGreaterThan(0);
    expect(geminiSessionEffortSettings(dir, withLevel, undefined, undefined)).toEqual({ ui: 1 });
  });

  test("a session without the option and without a record leaves the settings as they are", () => {
    const dir = scratch();
    const settings = { modelConfigs: { customOverrides: [operator] } };
    expect(geminiSessionEffortSettings(dir, settings, undefined, undefined)).toBe(settings);
  });

  test("the session's settings file carries the level before a turn, in a private home and in a caller-owned one", () => {
    for (const callerOwned of [false, true]) {
      const home = scratch();
      mkdirSync(join(home, ".gemini"), { mode: 0o700 });
      writeFileSync(join(home, ".gemini", "settings.json"), JSON.stringify({ ui: { theme: "x" } }));
      const request: RunRequest = { agent: "gemini", prompt: "p", effort: "low", model: "gemini-2.5-flash" };
      prepareGeminiSessionSettings({ request, prepared: {}, privateHome: home, override: null, callerOwned });
      const written = JSON.parse(readFileSync(join(home, ".gemini", "settings.json"), "utf8"));
      expect(written.ui).toEqual({ theme: "x" });
      expect(written.modelConfigs.customOverrides).toEqual([entry("chat-base-3", { thinkingLevel: "LOW" }), entry("chat-base-2.5", { thinkingBudget: 1024 })]);
      // The next turn has no level: the entries are gone from the file.
      prepareGeminiSessionSettings({ request: { ...request, effort: undefined }, prepared: {}, privateHome: home, override: null, callerOwned });
      expect(JSON.parse(readFileSync(join(home, ".gemini", "settings.json"), "utf8")).modelConfigs).toBeUndefined();
    }
  });
});

describe("openhands: the effort level of a session", () => {
  function home(): string {
    const dir = join(scratch(), "home");
    mkdirSync(dir);
    return dir;
  }
  const settingsOf = (dir: string) => JSON.parse(readFileSync(join(dir, ".openhands", OPENHANDS_AGENT_SETTINGS), "utf8"));

  test("a hermetic session's turn plants the level in its agent settings and removes it when a later turn has none", () => {
    const dir = home();
    prepareOpenhandsSessionTurn({ home: dir, tools: "default", effort: "low", model: "m" });
    expect(settingsOf(dir)).toEqual({ llm: { model: "m", usage_id: "agent", reasoning_effort: "low" } });
    prepareOpenhandsSessionTurn({ home: dir, tools: "none", effort: "high", model: "m" });
    expect(settingsOf(dir)).toEqual({ llm: { model: "m", usage_id: "agent", reasoning_effort: "high" }, tools: [], include_default_tools: [], filter_tools_regex: OPENHANDS_NO_TOOLS_REGEX });
    prepareOpenhandsSessionTurn({ home: dir, tools: "none", model: "m" });
    expect(settingsOf(dir).llm.reasoning_effort).toBeUndefined();
    prepareOpenhandsSessionTurn({ home: dir, tools: "default", model: "m" });
    expect(existsSync(join(dir, ".openhands", OPENHANDS_AGENT_SETTINGS))).toBe(false);
  });

  test("a plain session's turn runs on the run's private persistence directory and the operator's conversations", () => {
    const command = buildOpenhandsSessionCommand({ firstTurn: false, conversationId: "c".repeat(32), taskFile: "/t/task",
      plainPersistence: { dir: "/o/.codemux-run/r1/.openhands", conversations: "/o/conversations" } });
    expect(command.slice(0, 4)).toEqual(["env", "OPENHANDS_PERSISTENCE_DIR=/o/.codemux-run/r1/.openhands", "OPENHANDS_CONVERSATIONS_DIR=/o/conversations", "openhands"]);
    expect(command.slice(-2)).toEqual(["--resume", "c".repeat(32)]);
    // Without a level the plain turn has no prefix, as before.
    expect(buildOpenhandsSessionCommand({ firstTurn: true, conversationId: null, taskFile: "/t/task" })[0]).toBe("openhands");
    // A hermetic session's home wins: its settings carry the level (the test above).
    expect(buildOpenhandsSessionCommand({ firstTurn: true, conversationId: null, taskFile: "/t/task", hermeticHome: "/h" })).toContain("HOME=/h");
  });

  test("the turn's extras name the prepared run directory, and nothing without one", () => {
    const adapter = getAdapter("openhands", { PATH: "", HOME: "/nonexistent-home" });
    const request: RunRequest = { agent: "openhands", prompt: "p", effort: "low" };
    const prepared = { openhandsPlainPersistence: { dir: "/o/.codemux-run/r1/.openhands", conversations: "/o/conversations", finalize: () => {} } };
    expect(turnArgvExtras("openhands", request, prepared as never, adapter)).toEqual({ openhandsPersistenceDir: "/o/.codemux-run/r1/.openhands" });
    expect(turnArgvExtras("openhands", request, {}, adapter)).toEqual({});
  });
});

// The class of edges 3 (review of 2026-12-28): a turn without an effort
// deleted whatever file had the record's name.
test("a file at the effort record's path that is not codemux's record is kept; the record itself is removed", () => {
  for (const [content, kept] of [["notes of the caller", true], ['{"mine":1}', true], ["[]", false]] as const) {
    const directory = scratch();
    const record = join(directory, GEMINI_SESSION_EFFORT_RECORD);
    writeFileSync(record, content);
    geminiSessionEffortSettings(directory, {}, undefined, undefined);
    expect([content, existsSync(record)]).toEqual([content, kept]);
  }
});
