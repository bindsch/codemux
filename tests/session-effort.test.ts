/** `--effort` in OpenHands sessions: the settings carrier of a session that
 * keeps a home of its own (src/session/openhands-turn.ts) and of a plain session's turn
 * (src/session/openhands-session.ts). Files only; no harness is run.
 *
 * Live on 2026-12-23 (Linux, OpenHands 1.16.0, provider
 * override on a local endpoint): a plain `session --effort low` turn
 * answered, and its model request carried the level (reasoning_effort). */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { OPENHANDS_AGENT_SETTINGS, OPENHANDS_NO_TOOLS_REGEX } from "../src/openhands-agent-settings.js";
import { buildOpenhandsSessionCommand } from "../src/session/openhands-session.js";
import { prepareOpenhandsSessionTurn } from "../src/session/openhands-turn.js";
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
