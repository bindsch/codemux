/**
 * The launch side of `codemux tui --max-budget-usd` (src/tui-budget.ts)
 * beyond tests/tui-budget.test.ts: `--print-sandbox`, a limit that is
 * reached while the TUI runs, a malformed provider override, and a harness
 * without a carrier. Fixtures only; no harness is run.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAdapter } from "../src/adapters/index.js";
import type { ClaudeAdapter } from "../src/adapters/claude.js";
import type { CursorAdapter } from "../src/adapters/cursor.js";
import { CLAUDE_RECORD_POLL_MS } from "../src/claude-record-budget.js";
import { guardedWait } from "../src/process-guarded-wait.js";
import { openHarnessTuiBudget, type HarnessTuiBudgetInput } from "../src/tui-budget.js";
import { openTuiMeter, type TuiMeterInput } from "../src/tui-meter.js";
import { UsageRefusalError } from "../src/validation.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/fix/tui-budget-launch-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let homes = 0;
const home = (): string => { const path = join(root, `home-${homes++}`); mkdirSync(path, { recursive: true }); return path; };
const input = (extra: Partial<TuiMeterInput> = {}): TuiMeterInput => ({ model: undefined, maxBudgetUsd: 1, networkRestricted: false, printOnly: false, ...extra });

const MODEL = "claude-opus-5"; // 5 USD per million input tokens
const assistant = (id: string, tokens: number): string =>
  `${JSON.stringify({ type: "assistant", sessionId: "s", message: { id, model: MODEL, role: "assistant", usage: { input_tokens: tokens, output_tokens: 0 } } })}\n`;

test("claude: --print-sandbox opens no monitor, so records written afterward are not read and nothing is printed", async () => {
  const own = home(), cwd = join(own, "work");
  mkdirSync(cwd, { recursive: true });
  const adapter = getAdapter("claude", { PATH: "", HOME: own }) as ClaudeAdapter;
  const meter = openTuiMeter(adapter, input({ cwd, printOnly: true }))!;
  const project = adapter.recordProjectDir(cwd, [])!;
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "c.jsonl"), assistant("m1", 1_000_000));
  expect(await meter.end()).toEqual([]);
});

test("cursor: --print-sandbox still requires a model with a list price, and then opens no monitor", async () => {
  const adapter = getAdapter("cursor", { PATH: "", HOME: home() }) as CursorAdapter;
  expect(() => openTuiMeter(adapter, input({ model: "composer-2.5", printOnly: true }))).toThrow("has none");
  const meter = openTuiMeter(adapter, input({ model: "gpt-6-sol", printOnly: true }))!;
  expect(await meter.end()).toEqual([]);
});

test("claude: a launch whose records reach the limit while the TUI runs stops the TUI process", async () => {
  const own = home(), cwd = join(own, "work");
  mkdirSync(cwd, { recursive: true });
  const adapter = getAdapter("claude", { PATH: "", HOME: own }) as ClaudeAdapter;
  const meter = openTuiMeter(adapter, input({ cwd, maxBudgetUsd: 2 }))!;
  // The process that stands for the TUI: codemux waits on it as it does on a harness.
  const tui = guardedWait(() => Bun.spawn(["/bin/sleep", "30"], { stdout: "ignore", stderr: "ignore", stdin: "ignore" }));
  const project = adapter.recordProjectDir(cwd, [])!;
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "c.jsonl"), assistant("m1", 1_000_000));
  // The monitor's next reading sees 5 USD against a limit of 2 and stops the process.
  expect(await tui).toBe(143);
  expect(await meter.end()).toEqual([
    "codemux: Claude Code's conversation record: 1 model request(s); spent 5 of 2 USD at list prices",
    "codemux: the TUI launch reached its spend limit of 2 USD; the TUI was stopped"]);
}, CLAUDE_RECORD_POLL_MS * 10);

test("claude: a launch that names no config directory is refused, because its records cannot be found", () => {
  const adapter = getAdapter("claude", { PATH: "" });
  expect(() => openTuiMeter(adapter, input())).toThrow("this launch names no config directory, so codemux cannot find the conversation records");
});

// Regression: the refusal read "codemux's provider meter has no route in front of this launch's endpoint".
test("a malformed provider override is refused with the override's own error", () => {
  const own = home();
  const adapter = getAdapter("claude", { PATH: "", HOME: own, CODEMUX_CLAUDE_PROVIDER_BASE_URL: "not a url", CODEMUX_CLAUDE_PROVIDER_API_KEY: "synthetic-key",
    CODEMUX_CLAUDE_PROVIDER_MODEL: "model-1" });
  let thrown: unknown;
  try { openTuiMeter(adapter, input()); } catch (error) { thrown = error; }
  expect(thrown).toBeInstanceOf(Error);
  expect((thrown as Error).message).toContain("CODEMUX_CLAUDE_PROVIDER_BASE_URL");
  // No record monitor was opened for it: the own-login carrier was not chosen.
  expect(readdirSync(own)).toEqual([]);
});

test("a harness without a TUI spend-limit carrier is refused by name", () => {
  const carrier: HarnessTuiBudgetInput = { limitUsd: 1, request: { agent: "codex", prompt: "" }, cwd: undefined, networkRestricted: false, printOnly: false,
    meterLines: () => [] };
  const open = () => openHarnessTuiBudget(getAdapter("codex", { PATH: "", HOME: home() }), carrier);
  expect(open).toThrow(UsageRefusalError);
  expect(open).toThrow("--max-budget-usd is not supported on tui for codex");
});
