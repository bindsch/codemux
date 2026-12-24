/** Review round 3 on project settings and the private homes: one test per
 * finding. Live on 2026-12-09 on Linux: a Goose 1.50.1 project-settings
 * session turn repeated the working directory's code word; an agy 1.5.25
 * project-settings session was resumed with the flag; a first Goose turn
 * interrupted after its banner stayed resumable. */
import { afterAll, describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CWD_ANCESTOR_ONLY_NAMES, CWD_PROJECT_SETTINGS_AGENTS, ancestorProjectNames, validateCwdProjectSettings,
} from "../src/cwd-project-settings.js";
import { GOOSE_NO_CONTEXT_FILES } from "../src/goose-hermetic.js";
import { gooseBannerSessionId, parseGooseTranscript } from "../src/goose-answer.js";
import { openQwenSessionStrictHome } from "../src/qwen-strict-home.js";
import { GOOSE_DRIVER_PROFILE } from "../src/session/goose-driver.js";
import { readRegistry } from "../src/session/registry.js";
import { gooseSessionHermeticAssignments } from "../src/session/turn-driver-homes.js";
import { cleanups, of, send, startSession, waitFor } from "./helpers/session-agy-e2e.js";
import { engineSession, fakeTurnProcess, wireProfile, type FakeTurnProcess } from "./helpers/session-turn-engine.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review3-")));
afterAll(async () => {
  for (const clean of cleanups.reverse()) await clean();
  rmSync(root, { recursive: true, force: true });
});
const dir = (path: string) => { mkdirSync(path, { recursive: true }); return path; };
const file = (path: string, text = "x") => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path; };

describe("review round 3", () => {
  test("1: a goose project-settings session turn keeps the working directory's context files", () => {
    expect(gooseSessionHermeticAssignments("/h")).toContain(GOOSE_NO_CONTEXT_FILES);
    expect(gooseSessionHermeticAssignments("/h", true)).not.toContain(GOOSE_NO_CONTEXT_FILES);
    expect(gooseSessionHermeticAssignments("/h", true)).toContain("GOOSE_PATH_ROOT=/h");
    const turn = { text: "p", sessionId: null, firstTurn: true, hermeticHome: "/h", autonomy: "low" as const };
    expect(GOOSE_DRIVER_PROFILE.buildTurnCommand(turn)).toContain(GOOSE_NO_CONTEXT_FILES);
    expect(GOOSE_DRIVER_PROFILE.buildTurnCommand({ ...turn, projectSettings: true })).not.toContain(GOOSE_NO_CONTEXT_FILES);
  });

  test("2: an agy project-settings session is recorded as one, so a resume with the flag matches", async () => {
    for (const projectSettings of [true, false]) {
      const session = await startSession({ projectSettings });
      send(session.driver, { type: "user", text: "scenario:basic one" });
      await waitFor(session.events, of("turn_completed"), "turn_completed");
      const registry = readRegistry(session.options.registryPath as string);
      if (registry.outcome !== "ok") throw new Error("registry unreadable");
      expect(registry.file.sessions.find((record) => record.agent === "agy")?.project_settings).toBe(projectSettings);
      send(session.driver, { type: "shutdown" });
      await session.code;
    }
  });

  test.each([...CWD_PROJECT_SETTINGS_AGENTS])("3: %s refuses its executable configuration and credential names in every directory above the working directory", (agent) => {
    const top = dir(join(root, `ancestors-${agent}`));
    const cwd = dir(join(top, "a/project"));
    const fenced = (path: string, options: { throwIfNoEntry: false }) =>
      path.startsWith(`${root}/`) ? lstatSync(path, options) : undefined;
    const request = { agent, hermetic: true, sandbox: true, cwd };
    expect(() => validateCwdProjectSettings(request, fenced)).not.toThrow();
    for (const name of CWD_ANCESTOR_ONLY_NAMES[agent]) {
      expect(ancestorProjectNames(agent)).toContain(name);
      for (const above of [join(top, "a"), top]) {
        const planted = file(join(above, name, "leaf"));
        expect(() => validateCwdProjectSettings(request, fenced)).toThrow("refuses a working directory below");
        rmSync(join(above, name.split("/")[0]!), { recursive: true, force: true });
        void planted;
      }
      // The same name in the working directory itself is the project's own,
      // except Qwen's environment files, which can redirect the operator's
      // key and are refused there too (review round 12).
      file(join(cwd, name, "leaf"));
      if (agent === "qwen" && name.split("/").pop() === ".env") {
        expect(() => validateCwdProjectSettings(request, fenced)).toThrow("qwen loads it into its environment");
      } else {
        expect(() => validateCwdProjectSettings(request, fenced)).not.toThrow();
      }
      rmSync(join(cwd, name.split("/")[0]!), { recursive: true, force: true });
    }
    // The names the reviewer listed are covered.
    expect(ancestorProjectNames("goose")).toContain(".goose");
    expect(ancestorProjectNames("agy")).toEqual(expect.arrayContaining([join(".gemini", ".env"), join(".gemini", "config")]));
    expect(ancestorProjectNames("qwen")).toContain(".env");
  });

  test("4: a symlinked strict-sessions directory or session home is refused on every turn", () => {
    const SESSION = "0b6f2c1e-3a4d-4e5f-8a9b-0c1d2e3f4a5b";
    const elsewhere = dir(join(root, "elsewhere"));
    // The sessions directory is a link Qwen planted.
    const first = dir(join(root, "qwen-a"));
    dir(join(first, ".codemux-hermetic"));
    symlinkSync(elsewhere, join(first, ".codemux-hermetic", "strict-sessions"));
    expect(() => openQwenSessionStrictHome(first, SESSION, true)).toThrow("is not a directory this user owns");
    expect(readdirSync(elsewhere)).toEqual([]);
    // A later turn finds its own home replaced by a link.
    const second = dir(join(root, "qwen-b"));
    const home = openQwenSessionStrictHome(second, SESSION, true).home;
    rmSync(home, { recursive: true });
    symlinkSync(elsewhere, home);
    file(join(second, "settings.json"), "{}");
    expect(() => openQwenSessionStrictHome(second, SESSION, true)).toThrow("is not a directory this user owns");
    expect(readdirSync(elsewhere)).toEqual([]);
    // A regular file in either place is refused too; real directories pass again.
    const third = dir(join(root, "qwen-c"));
    file(join(third, ".codemux-hermetic", "strict-sessions"));
    expect(() => openQwenSessionStrictHome(third, SESSION, true)).toThrow("is not a directory this user owns");
    expect(openQwenSessionStrictHome(dir(join(root, "qwen-d")), SESSION, true).home).toContain("strict-sessions");
  });

  test("5: a first goose turn interrupted after its banner keeps the session it named", async () => {
    const banner = readFileSync(join(import.meta.dir, "fixtures/goose-1.50.1-interrupted-banner.txt"), "utf8");
    expect(gooseBannerSessionId(banner)).toBe("20261209_11");
    // The transcript reader alone has nothing to read: that was the lost session.
    expect(parseGooseTranscript(banner)).toBeNull();
    // An id quoted after structured output is not a banner.
    expect(gooseBannerSessionId('{"messages":[]}\n   \\____)    20261209_99 · /x\n')).toBeNull();
    expect(gooseBannerSessionId("goose is ready\n")).toBeNull();
    const procs: FakeTurnProcess[] = [];
    const session = engineSession({ options: { mintedSessionId: null,
      spawnTurn: async () => { const proc = fakeTurnProcess(); proc.requestStop = () => proc.exit(143); procs.push(proc); return proc; },
      profile: wireProfile({}, { agent: "goose", identity: "deferred", capabilities: { ...wireProfile().capabilities, interrupt: true },
        parseTurnOutput: GOOSE_DRIVER_PROFILE.parseTurnOutput, interruptedSessionId: GOOSE_DRIVER_PROFILE.interruptedSessionId }) } });
    session.user("long task");
    await session.until(() => procs.length === 1);
    for (const line of banner.split("\n")) session.line(line);
    session.send(JSON.stringify({ type: "interrupt" }));
    const turn = await session.wait("turn_completed");
    expect(turn.finish).toBe("interrupted");
    expect(String(turn.session_id)).toContain("20261209_11");
    session.shutdown();
    await session.code();
  });

  test("6: the isolation table no longer says every Qwen run passes safe mode", () => {
    const doc = readFileSync(join(import.meta.dir, "../docs/isolation.md"), "utf8");
    expect(doc).not.toContain("| Qwen | Every codemux run passes `--safe-mode`");
    expect(doc).toContain("| Qwen | Every codemux run except an `--experiment-project-settings` run passes `--safe-mode`");
  });
});
