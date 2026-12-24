import { expect, test } from "bun:test";
import { TuiProbe, tuiProbePrompt, type TuiProbeAction } from "../src/tui-probe-screen.js";

// The probe's state machine only: no terminal, no harness, no model.
const timings = { settleMs: 100, forceTypeMs: 1_000, submitDelayMs: 50, resubmitMs: 400, timeoutMs: 5_000 };
const NONCE = "abcdefgh";
const { prompt, answer } = tuiProbePrompt(NONCE);
const writes = (actions: TuiProbeAction[]) => actions.flatMap((action) => action.kind === "write" ? [action.data] : []);

// Seen live on 2026-12-13: Kimi 2.10.0 draws its fullscreen interface and
// discards what was typed while it started, so the prompt never appeared.
test("a prompt the interface never showed is typed once more, then submitted", () => {
  const probe = new TuiProbe(NONCE, timings, [], 0);
  probe.feed("\x1b[?1049h\x1b[2JWelcome\r\n> ", 600);
  expect(writes(probe.tick(700))).toEqual([prompt]);
  // No echo: the interface dropped the input.
  expect(writes(probe.tick(750))).toEqual(["\r"]);
  expect(probe.tick(1_000)).toEqual([]);
  // At the resubmit time the screen holds no trace of the word: type again.
  expect(writes(probe.tick(1_150))).toEqual([prompt]);
  probe.feed(prompt, 1_160);
  expect(writes(probe.tick(1_200))).toEqual(["\r"]);
  probe.feed(`\r\n${answer}\r\n> `, 1_300);
  expect(probe.tick(1_310)).toEqual([{ kind: "pass", line: answer }]);
});

test("a prompt that is on the screen is not typed again: only Enter is repeated", () => {
  const probe = new TuiProbe(NONCE, timings, [], 0);
  probe.feed("\x1b[?1049h\x1b[2JWelcome\r\n> ", 600);
  expect(writes(probe.tick(700))).toEqual([prompt]);
  probe.feed(prompt, 710);
  expect(writes(probe.tick(760))).toEqual(["\r"]);
  expect(writes(probe.tick(1_200))).toEqual(["\r"]);
});

test("the prompt is retyped at most once", () => {
  const probe = new TuiProbe(NONCE, timings, [], 0);
  probe.feed("\x1b[?1049h\x1b[2JWelcome\r\n> ", 600);
  const typed: string[] = [];
  for (let now = 700; now < 4_900; now += 50) typed.push(...writes(probe.tick(now)));
  expect(typed.filter((data) => data === prompt)).toHaveLength(2);
});
