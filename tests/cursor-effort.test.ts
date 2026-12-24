import { describe, expect, test } from "bun:test";
import { CursorAdapter } from "../src/adapters/cursor.js";
import { CURSOR_EFFORT_LEVELS, CURSOR_NONE_FAMILIES, cursorEffortModel, cursorListPriceModel, cursorNoneFallback } from "../src/cursor-effort.js";
import { resolveEffortForAdapter } from "../src/cli-runtime/options.js";
import { RUN_DECLARATIONS } from "../src/parity/declarations-run.js";
import { TUI_DECLARATIONS } from "../src/parity/declarations-tui.js";
import { CURSOR_DRIVER_PROFILE } from "../src/session/cursor-driver.js";

// The effort carrier for Cursor: the model id. Live on 2026-12-11 (Cursor
// 2026.12.10, macOS): `run -m grok-4.7 --effort low` exited 0 and the chat
// store recorded modelName grok-4.7-low; an id the account does not list
// exited 1 with "Cannot use this model".

const modelOf = (argv: string[]): string | undefined => argv[argv.indexOf("--model") + 1];

describe("cursor effort model id", () => {
  test("the tier is appended to the family, before a -fast suffix", () => {
    expect(cursorEffortModel("grok-4.7", "low")).toBe("grok-4.7-low");
    expect(cursorEffortModel("claude-opus-5-5", "max")).toBe("claude-opus-5-5-max");
    expect(cursorEffortModel("gpt-5.3-codex-fast", "xhigh")).toBe("gpt-5.3-codex-xhigh-fast");
    for (const level of CURSOR_EFFORT_LEVELS) expect(cursorEffortModel("m", level)).toBe(`m-${level}`);
  });

  test("no effort leaves the model unchanged", () => {
    expect(cursorEffortModel("grok-4.7-high", undefined)).toBe("grok-4.7-high");
    expect(cursorEffortModel(undefined, undefined)).toBeUndefined();
  });

  test("an effort without a model family, with bracket parameters, or over a named tier is refused", () => {
    expect(() => cursorEffortModel(undefined, "high")).toThrow("cursor --effort needs --model with a model family");
    expect(() => cursorEffortModel("auto", "high")).toThrow("cursor --effort needs --model with a model family");
    expect(() => cursorEffortModel("grok-4.7[effort=high]", "low")).toThrow("cannot be combined with bracket parameters");
    expect(() => cursorEffortModel("grok-4.7-high", "low")).toThrow("already names the effort 'high'; pass the family (grok-4.7)");
    expect(() => cursorEffortModel("grok-4.7-high-fast", "low")).toThrow("already names the effort 'high'");
    expect(cursorEffortModel("grok-4.7-high", "high")).toBe("grok-4.7-high");
    expect(() => cursorEffortModel("grok-4.7", "minimal" as never)).toThrow("cursor does not support reasoning effort 'minimal'");
  });
});

describe("cursor effort on the run and session commands", () => {
  const adapter = new CursorAdapter(() => null, { HOME: "/nonexistent-home", PATH: "/usr/bin" });

  test("the run command passes the id that carries the tier", () => {
    const argv = adapter.buildRunCommand({ agent: "cursor", prompt: "p", model: "grok-4.7", effort: "medium", autonomy: "high" });
    expect(modelOf(argv)).toBe("grok-4.7-medium");
    expect(modelOf(adapter.buildRunCommand({ agent: "cursor", prompt: "p", model: "grok-4.7", autonomy: "high" }))).toBe("grok-4.7");
    expect(() => adapter.buildRunCommand({ agent: "cursor", prompt: "p", effort: "medium", autonomy: "high" })).toThrow("needs --model");
  });

  test("the session turn passes the same id, on first and resumed turns", () => {
    const input = { text: "p", sessionId: "1b91a970-7a85-421e-b9d0-09b06665b637", firstTurn: true, hermeticHome: null,
      autonomy: "high" as const, cwd: "/work", model: "grok-4.7", effort: "high" as const };
    expect(modelOf(CURSOR_DRIVER_PROFILE.buildTurnCommand(input))).toBe("grok-4.7-high");
    const resumed = { ...input, firstTurn: false };
    expect(modelOf(CURSOR_DRIVER_PROFILE.buildTurnCommand(resumed))).toBe("grok-4.7-high");
  });

  test("the capabilities list the tiers, none included, and the TUI carries an effort", () => {
    expect(adapter.capabilities().effortLevels).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
    expect(adapter.supportsTuiEffort()).toBe(true);
    expect(TUI_DECLARATIONS.cursor["tui.effort"].state).toBe("supported");
  });

  test("the TUI command passes the id that carries the tier and refuses what a run refuses", () => {
    expect(modelOf(adapter.buildTuiCommand("grok-4.7", "read-only", "low", true))).toBe("grok-4.7-low");
    expect(modelOf(adapter.buildTuiCommand("grok-4.7", "read-only", undefined, true))).toBe("grok-4.7");
    expect(adapter.buildTuiCommand(undefined, "read-only", undefined, true)).not.toContain("--model");
    expect(() => adapter.buildTuiCommand(undefined, "read-only", "low", true)).toThrow("needs --model");
    expect(() => adapter.buildTuiCommand("grok-4.7-high", "read-only", "low", true)).toThrow("already names the effort 'high'");
  });
});

// `--effort none`: the id ending in -none, on the families whose list has
// one (cursor-agent --list-models, 2026.12.10). Live on 2026-12-13, macOS:
// `run -m gpt-6-sol --effort none` exited 0 and the chat record held a
// text part only, where the same prompt on composer-2.5 recorded a
// reasoning part.
describe("cursor --effort none", () => {
  const adapter = new CursorAdapter(() => null, { HOME: "/nonexistent-home", PATH: "/usr/bin" });
  const caps = adapter.capabilities();

  test("a family with a -none id carries it, before a -fast suffix", () => {
    for (const family of CURSOR_NONE_FAMILIES) {
      expect(cursorNoneFallback(family)).toBeNull();
      expect(cursorNoneFallback(`${family}-fast`)).toBeNull();
      expect(cursorEffortModel(family, "none")).toBe(`${family}-none`);
      expect(cursorEffortModel(`${family}-fast`, "none")).toBe(`${family}-none-fast`);
      expect(cursorEffortModel(`${family}-none`, "none")).toBe(`${family}-none`);
    }
    const argv = adapter.buildRunCommand({ agent: "cursor", prompt: "p", model: "gpt-6-sol", effort: "none", autonomy: "high" });
    expect(modelOf(argv)).toBe("gpt-6-sol-none");
  });

  test("every other model keeps its default and the launch says so in one line", () => {
    for (const model of ["grok-4.7", "claude-opus-5-5", "composer-2.5", "auto", undefined, "gpt-6-sol[effort=low]", "gpt-6-sol-low"]) {
      const lines: string[] = [];
      const effort = resolveEffortForAdapter("cursor", caps, "none", { adapter, model, passthroughEnv: [], warn: (line) => lines.push(line) });
      expect(effort, String(model)).toBeUndefined();
      expect(lines, String(model)).toEqual([
        `Warning: cursor --effort none: reasoning could not be turned off on model '${model ?? "default"}': Cursor lists an id ending in -none for gpt-6-sol, gpt-5.6-sol, gpt-5.5 only; no effort setting was sent`]);
    }
    const lines: string[] = [];
    expect(resolveEffortForAdapter("cursor", caps, "none", { adapter, model: "gpt-5.5", passthroughEnv: [], warn: (line) => lines.push(line) })).toBe("none");
    expect(lines).toEqual([]);
  });

  test("the cell is supported and its note states both halves", () => {
    const cell = RUN_DECLARATIONS.cursor["run.effort.none-native"];
    expect(cell.state).toBe("supported");
    if (cell.state === "supported") {
      expect(cell.note).toContain("no effort setting");
      expect(cell.note).toContain("warning");
    }
  });
});

describe("the provider model a Cursor id names, for a list price", () => {
  test("the prefix, the tier and the thinking marker are removed", () => {
    expect(cursorListPriceModel("claude-opus-5-5-high")).toBe("claude-opus-5-5");
    expect(cursorListPriceModel("claude-opus-5-thinking-xhigh")).toBe("claude-opus-5");
    expect(cursorListPriceModel("gpt-6-sol-none")).toBe("gpt-6-sol");
    expect(cursorListPriceModel("gpt-5.5-extra-high")).toBe("gpt-5.5");
    expect(cursorListPriceModel("cursor-grok-4.6-low")).toBe("grok-4.6");
    expect(cursorListPriceModel("gpt-5.2")).toBe("gpt-5.2");
    expect(cursorListPriceModel("composer-2.5")).toBe("composer-2.5");
  });

  test("a fast id, a bracket id and an empty id have no list price model", () => {
    expect(cursorListPriceModel("gpt-6-sol-none-fast")).toBeNull();
    expect(cursorListPriceModel("composer-2.5-fast")).toBeNull();
    expect(cursorListPriceModel("claude-opus-4-8[effort=high]")).toBeNull();
    expect(cursorListPriceModel(" ")).toBeNull();
  });
});
