import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentsSupporting } from "../src/parity/index.js";
import { openQwenSessionStrictHome } from "../src/qwen-strict-home.js";
import { QWEN_DRIVER_PROFILE } from "../src/session/qwen-driver.js";
import { buildQwenSessionCommand } from "../src/session/qwen-session.js";

// session.experiment-project-settings for qwen: the session runs from a
// private Qwen home kept for the session, without the operator's settings
// file, and its turns drop safe mode so the working directory's QWEN.md,
// AGENTS.md and .qwen load (the run path's rule, src/adapters/qwen.ts).
const ID = "11111111-2222-4333-8444-555555555555";

test("a project-settings turn drops safe mode on the first turn and on a resume", () => {
  for (const firstTurn of [true, false]) {
    const argv = buildQwenSessionCommand({ sessionId: ID, firstTurn, autonomy: "low", projectSettings: true });
    expect(argv).not.toContain("--safe-mode");
    expect(argv).toContain(firstTurn ? "--session-id" : "--resume");
    expect(buildQwenSessionCommand({ sessionId: ID, firstTurn, autonomy: "low" })).toContain("--safe-mode");
  }
});

test("the turn profile passes the mode from the turn input", () => {
  const input = { text: "x", sessionId: ID, firstTurn: true, hermeticHome: null, autonomy: "low" as const, cwd: "/w" };
  const build = QWEN_DRIVER_PROFILE.buildTurnCommand as unknown as (input: Record<string, unknown>) => string[];
  expect(build({ ...input, projectSettings: true })).not.toContain("--safe-mode");
  expect(build(input)).toContain("--safe-mode");
});

test("the session home of a project-settings session never holds the operator's settings file", () => {
  const operator = mkdtempSync(join(tmpdir(), "codemux-qwen-project-"));
  try {
    const brandHome = join(operator, ".qwen");
    mkdirSync(brandHome);
    writeFileSync(join(brandHome, "settings.json"), '{"operator":true}');
    const inherited = openQwenSessionStrictHome(brandHome, ID, true);
    expect(existsSync(join(inherited.home, "settings.json"))).toBe(true);
    // The same session reopened in project-settings mode: the file goes.
    const project = openQwenSessionStrictHome(brandHome, ID, true, false);
    expect(project.home).toBe(inherited.home);
    expect(existsSync(join(project.home, "settings.json"))).toBe(false);
  } finally { rmSync(operator, { recursive: true, force: true }); }
});

test("the declaration lists qwen", () => {
  expect(agentsSupporting("session.experiment-project-settings")).toContain("qwen");
});
