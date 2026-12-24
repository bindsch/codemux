/** A supported broad cell cites a test file, and that file must name the
 * feature, not only the harness (tests/helpers/parity-citations.ts). */
import { expect, test } from "bun:test";
import { citationProblem, citationProblems } from "./helpers/parity-citations.js";

test("the cited test of every supported broad cell names the feature", () => {
  expect(citationProblems()).toEqual([]);
});

test("the check refuses a test of another feature", () => {
  expect(citationProblem("session.provider-override", "describe('gemini session', () => { resume(); })")).toContain("override");
  expect(citationProblem("tui.model", "the provider override maps the model for kimi")).toContain("never names tui");
  expect(citationProblem("tui.model", "kimi tui --model")).toBeNull();
  expect(citationProblem("run.hermetic.any-cwd", "copilot hermetic home links the login")).toContain("cwd");
  expect(citationProblem("run.hermetic.any-cwd", "copilot --hermetic in a --cwd with instructions")).toBeNull();
  expect(citationProblem("session.interrupt", "goose session resumes")).toContain("interrupt");
});
