/** Review of 2026-12-24: an `interrupt` that arrives after the turn's own
 * process exited, while a descendant still holds its pipes, marked the turn
 * interrupted. The shared turn driver then never parsed the answer, aider
 * removed the answer from its history, and OpenCode reported an answered
 * turn as `interrupted`. An exited harness has answered: the interrupt
 * stops nothing and the turn keeps its own verdict. */
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AiderSessionDriver } from "../src/session/aider-driver.js";
import { aiderSessionHistoryPath } from "../src/session/aider-session.js";
import { OpenCodeSessionDriver, type OpenCodeDriverOptions } from "../src/session/opencode-driver.js";
import type { SessionChildOutcome, SessionProcess } from "../src/session/process.js";
import { engineSession, fakeTurnProcess, wireProfile } from "./helpers/session-turn-engine.js";

const interrupt = JSON.stringify({ type: "interrupt" });
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
async function flushed() { for (let turn = 0; turn < 20; turn++) await Promise.resolve(); }

/** A turn process whose exit and tree settlement are separate steps. */
function splitProcess() {
  const exited = Promise.withResolvers<SessionChildOutcome>();
  const settled = Promise.withResolvers<void>();
  let stops = 0;
  const process = Object.assign(fakeTurnProcess(), {
    exited: exited.promise, settled: settled.promise,
    requestStop: () => { stops++; },
    repeatRawUntilExit: () => ({ ok: true }),
  }) as unknown as SessionProcess;
  return { process, exit: () => exited.resolve({ code: 0, signal: null }), settle: () => settled.resolve(), stops: () => stops };
}

function scratch(prefix: string): string {
  const base = join(import.meta.dir, "../scratch/fix");
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, prefix));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

describe("an interrupt after the harness exited does not discard its answer", () => {
  test("shared turn driver: the answer is parsed and the turn ends normally", async () => {
    const child = splitProcess();
    const session = engineSession({ options: {
      profile: wireProfile({ answer: "The answer" }, { capabilities: { ...wireProfile().capabilities, interrupt: true } }),
      spawnTurn: async () => child.process } });
    session.user("question");
    await session.wait("turn_started");
    await flushed();
    child.exit();
    await flushed();
    session.send(interrupt);
    child.settle();
    const turn = await session.wait("turn_completed");
    expect(turn.finish).toBe("end");
    expect(child.stops()).toBe(0);
    expect(session.events.find((event) => event.type === "assistant_message")?.text).toBe("The answer");
    session.shutdown();
    expect(await session.code()).toBe(0);
  });

  test("an interrupt before the exit still interrupts", async () => {
    const child = splitProcess();
    const session = engineSession({ options: {
      profile: wireProfile({}, { capabilities: { ...wireProfile().capabilities, interrupt: true } }),
      spawnTurn: async () => child.process } });
    session.user("question");
    await session.wait("turn_started");
    await flushed();
    session.send(interrupt);
    expect(child.stops()).toBe(1);
    child.exit(); child.settle();
    expect((await session.wait("turn_completed")).finish).toBe("interrupted");
    session.shutdown();
    expect(await session.code()).toBe(0);
  });

  test("aider: the stored answer stays in the history and is reported", async () => {
    const root = scratch("late-interrupt-aider-");
    const historyPath = aiderSessionHistoryPath(root, crypto.randomUUID());
    const events: Record<string, any>[] = [];
    const child = splitProcess();
    const driver = new AiderSessionDriver({
      sessionId: crypto.randomUUID(), resume: false, autonomy: "high", cwd: root,
      hermetic: false, sandboxed: false, sandboxTrust: "standard", sandboxNoNet: false,
      sandboxScrubEnv: false, passEnv: [], authorPrefix: false, sessionTimeoutMs: null,
      registryPath: null, harnessHome: root, providerBaseUrl: null, historyPath,
      spawnTurn: async () => child.process,
      sink: (line) => { events.push(JSON.parse(line)); },
    });
    cleanups.push(() => driver.dispose());
    expect(driver.recordBeforeSpawn()).toBeNull();
    const code = driver.run();
    driver.handleCallerLine(JSON.stringify({ type: "user", text: "question" }));
    await flushed();
    appendFileSync(historyPath, "#### question\n\nStored answer.\n");
    child.exit();
    await flushed();
    driver.handleCallerLine(interrupt);
    child.settle();
    await flushed();
    expect(child.stops()).toBe(0);
    expect(events.find((event) => event.type === "turn_completed")?.finish).toBe("end");
    expect(readFileSync(historyPath, "utf8")).toContain("Stored answer.");
    driver.handleCallerLine(JSON.stringify({ type: "shutdown" }));
    expect(await code).toBe(0);
  });

  test("opencode: the answered turn is not reported as interrupted", async () => {
    const root = scratch("late-interrupt-opencode-");
    const events: Record<string, any>[] = [];
    const child = splitProcess();
    const options: OpenCodeDriverOptions = {
      resumeSessionId: "ses_late1234567890", autonomy: "low", cwd: root, hermetic: false,
      sandboxed: false, sandboxTrust: "standard", sandboxNoNet: false, sandboxScrubEnv: false,
      passEnv: [], authorPrefix: false, sessionTimeoutMs: null, registryPath: null,
      harnessHome: root, providerBaseUrl: null,
      spawnTurn: async () => child.process,
      sink: (line) => { events.push(JSON.parse(line)); },
    };
    const driver = new OpenCodeSessionDriver(options);
    cleanups.push(() => driver.dispose());
    const code = driver.run();
    driver.handleCallerLine(JSON.stringify({ type: "user", text: "question" }));
    await flushed();
    child.exit();
    await flushed();
    driver.handleCallerLine(interrupt);
    child.settle();
    await flushed();
    expect(child.stops()).toBe(0);
    // The fake wrote no answer text, so the turn's own verdict is the
    // empty-answer failure; before the fix it was `interrupted`.
    expect(events.find((event) => event.type === "turn_completed")).toMatchObject({ finish: "failed", reason: "empty answer" });
    driver.handleCallerLine(JSON.stringify({ type: "shutdown" }));
    await code;
    expect(events.at(-1)?.type).toBe("session_ended");
  });
});
