/** Interrupt and `--tools none` for agy sessions. agy's stream input loop
 * has no cancel frame, so an interrupt stops the session's process and
 * starts another on the same conversation (src/session/agy-interrupt.ts).
 * Seen live on 2026-12-11 on Linux, agy 1.5.25, on its own login: a second
 * turn interrupted during a shell command completed as interrupted and the
 * next turn recalled a word from the first; a first turn interrupted after
 * its init event kept its session; and under `--tools none` a requested
 * file write was denied by rule while the control session wrote the file. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgyAdapter } from "../src/adapters/agy.js";
import { AGY_DENIED_ACTIONS } from "../src/adapters/agy-settings.js";
import { SESSION_AGENTS } from "../src/session/cli-agents.js";
import { agyResumeArgv, agySessionCapabilities, buildAgySessionCommand } from "../src/session/agy-session.js";
import { SessionProcess } from "../src/session/process.js";
import { INTERRUPTED_REASON } from "../src/session/turn-cleanup.js";
import { cleanups, FAKE, fakeRecord, send, startSession, waitFor, type Event, type Session } from "./helpers/session-agy-e2e.js";

afterAll(async () => {
  for (const clean of cleanups.reverse()) await clean();
});

const completions = (events: Event[]) => events.filter((event) => event.type === "turn_completed");
const completed = (count: number) => (events: Event[]) => completions(events).length >= count ? completions(events)[count - 1] : undefined;

/** The launcher's respawn, over the same fake and state directory. */
function withRespawn(session: Session, failing = false, validate: () => void = () => {}): SessionProcess[] {
  const spawned: SessionProcess[] = [];
  session.driver.setRespawn(["bun", FAKE], async (command) => {
    if (failing) throw new Error("spawn refused (synthetic)");
    const proc = new SessionProcess({
      command,
      cwd: session.workDir,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", FAKE_STATE_DIR: session.stateDir, HOME: session.stateDir },
      onLine: (line) => session.driver.handleHarnessLine(line),
      onFatal: (fatal) => session.driver.handleFatal(fatal),
      graceMs: 500,
    });
    spawned.push(proc);
    cleanups.push(async () => { proc.requestStop(); await proc.settled; });
    return proc;
  }, validate);
  return spawned;
}

describe("agy session interrupt", () => {
  test("an interrupted turn stops the process, completes as interrupted, and the next turn runs on the same conversation", async () => {
    const session = await startSession();
    const spawned = withRespawn(session);
    send(session.driver, { type: "user", text: "scenario:basic one" });
    await waitFor(session.events, completed(1), "the first turn");
    send(session.driver, { type: "user", text: "scenario:wait two" });
    await waitFor(session.events, (events) => events.filter((event) => event.type === "turn_started")[1], "the second turn");
    send(session.driver, { type: "interrupt" });
    const interrupted = await waitFor(session.events, completed(2), "the interrupted turn");
    expect(interrupted.finish).toBe("interrupted");
    expect(interrupted.reason).toBe(INTERRUPTED_REASON);
    expect(interrupted.turn_id).toBe("t2");
    expect(spawned).toHaveLength(1);
    // The new process names the conversation the first result named.
    const launches = await waitFor(session.events, () => fakeRecord(session, "argv.jsonl").length === 2 ? fakeRecord(session, "argv.jsonl") : undefined, "the second launch");
    expect(launches[1]!.args).toContain("--conversation=conv-fake-1");
    send(session.driver, { type: "user", text: "scenario:basic three" });
    const third = await waitFor(session.events, completed(3), "the third turn");
    expect(third.finish).toBe("end");
    expect(session.events.some((event) => event.type === "error")).toBe(false);
    send(session.driver, { type: "shutdown" });
    expect(await session.code).toBe(0);
  });

  test("a first turn interrupted after its init event keeps the session under the id the event named", async () => {
    const session = await startSession();
    withRespawn(session);
    send(session.driver, { type: "user", text: "scenario:wait one" });
    await waitFor(session.events, (events) => events.find((event) => event.type === "turn_started"), "the turn");
    session.driver.handleHarnessLine(JSON.stringify({ event: "init", conversation_id: "conv-fake-1", init: { cwd: session.workDir } }));
    send(session.driver, { type: "interrupt" });
    const interrupted = await waitFor(session.events, completed(1), "the interrupted turn");
    expect(interrupted.finish).toBe("interrupted");
    expect(interrupted.session_id).toBe("conv-fake-1");
    const started = session.events.findIndex((event) => event.type === "session_started");
    expect(started).toBeGreaterThan(-1);
    expect(started).toBeLessThan(session.events.indexOf(interrupted));
    send(session.driver, { type: "user", text: "scenario:basic two" });
    expect((await waitFor(session.events, completed(2), "the second turn")).finish).toBe("end");
    send(session.driver, { type: "shutdown" });
    expect(await session.code).toBe(0);
  });

  test("a first turn interrupted before anything named a conversation ends the session", async () => {
    const session = await startSession();
    const spawned = withRespawn(session);
    send(session.driver, { type: "user", text: "scenario:wait one" });
    await waitFor(session.events, (events) => events.find((event) => event.type === "turn_started"), "the turn");
    send(session.driver, { type: "interrupt" });
    expect(await session.code).toBe(1);
    expect(spawned).toHaveLength(0);
    expect(session.events.find((event) => event.type === "error")!.message).toContain("named no conversation id");
  });

  test("a process that cannot be restarted ends the session with the reason", async () => {
    const session = await startSession();
    withRespawn(session, true);
    send(session.driver, { type: "user", text: "scenario:basic one" });
    await waitFor(session.events, completed(1), "the first turn");
    send(session.driver, { type: "user", text: "scenario:wait two" });
    await waitFor(session.events, (events) => events.filter((event) => event.type === "turn_started")[1], "the second turn");
    send(session.driver, { type: "interrupt" });
    expect(await session.code).toBe(1);
    expect(session.events.find((event) => event.type === "error")!.message).toContain("could not restart the agy process");
  });

  // Review 9 S2: the launcher's respawn ran without the launch validation
  // that startup runs, so execution configuration a turn wrote
  // (.agents/hooks.json) was loaded by the process an interrupt started.
  test("an interrupt after the turn wrote refused execution configuration ends the session with the refusal and starts no process", async () => {
    const session = await startSession();
    const adapter = new AgyAdapter({ HOME: session.stateDir });
    const validations: number[] = [];
    const spawned = withRespawn(session, false, () => {
      validations.push(0);
      adapter.validateRunRequest({ agent: "agy", prompt: "codemux session", autonomy: "high", cwd: session.workDir, sandboxed: true, passthroughEnv: [] });
    });
    send(session.driver, { type: "user", text: "scenario:basic one" });
    await waitFor(session.events, completed(1), "the first turn");
    // A clean tree passes: the first interrupt restarts the process.
    send(session.driver, { type: "user", text: "scenario:wait two" });
    await waitFor(session.events, (events) => events.filter((event) => event.type === "turn_started")[1], "the second turn");
    send(session.driver, { type: "interrupt" });
    expect((await waitFor(session.events, completed(2), "the interrupted turn")).finish).toBe("interrupted");
    expect(validations).toHaveLength(1);
    expect(spawned).toHaveLength(1);
    // The next turn writes a hooks file, and is interrupted.
    send(session.driver, { type: "user", text: "scenario:wait three" });
    await waitFor(session.events, (events) => events.filter((event) => event.type === "turn_started")[2], "the third turn");
    mkdirSync(join(session.workDir, ".agents"));
    writeFileSync(join(session.workDir, ".agents", "hooks.json"), "{}");
    send(session.driver, { type: "interrupt" });
    expect(await session.code).toBe(1);
    expect(validations).toHaveLength(2);
    expect(spawned).toHaveLength(1);
    const error = session.events.find((event) => event.type === "error")!;
    expect(error.fatal).toBe(true);
    expect(error.message).toContain("could not restart the agy process");
    expect(error.message).toContain(join(".agents", "hooks.json"));
  });

  // Review 12, correctness 3: an end path that began during an interrupt's
  // restart drained the stopped process only. Its exit by codemux's own
  // signal was read as a harness failure, and the turn the caller
  // interrupted was reported as failed.
  test("a shutdown right after an interrupt ends the session cleanly and the turn as interrupted", async () => {
    const session = await startSession();
    const spawned = withRespawn(session);
    send(session.driver, { type: "user", text: "scenario:basic one" });
    await waitFor(session.events, completed(1), "the first turn");
    send(session.driver, { type: "user", text: "scenario:wait two" });
    await waitFor(session.events, (events) => events.filter((event) => event.type === "turn_started")[1], "the second turn");
    send(session.driver, { type: "interrupt" });
    send(session.driver, { type: "shutdown" });
    expect(await session.code).toBe(0);
    expect(completions(session.events)[1]!.finish).toBe("interrupted");
    const ended = session.events.at(-1)!;
    expect(ended.type).toBe("session_ended");
    expect(ended.reason).toBe("shutdown");
    expect(session.events.some((event) => event.type === "error")).toBe(false);
    expect(spawned).toHaveLength(0);
  });

  // The same review: the end path finished (home settlement, record
  // release, session_ended) while the restart's process was still being
  // started, and stopped that process only afterward.
  test("a shutdown during the restart waits for the new process and drains it before session_ended", async () => {
    const session = await startSession();
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let asked = 0;
    const seen: { endedBeforeChildSettled: boolean | null } = { endedBeforeChildSettled: null };
    session.driver.setRespawn(["bun", FAKE], async (command) => {
      asked++;
      await gate;
      const proc = new SessionProcess({
        command, cwd: session.workDir,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", FAKE_STATE_DIR: session.stateDir, HOME: session.stateDir },
        onLine: (line) => session.driver.handleHarnessLine(line),
        onFatal: (fatal) => session.driver.handleFatal(fatal),
        graceMs: 500,
      });
      void proc.settled.then(() => { seen.endedBeforeChildSettled = session.events.some((event) => event.type === "session_ended"); });
      cleanups.push(async () => { proc.requestStop(); await proc.settled; });
      return proc;
    }, () => {});
    send(session.driver, { type: "user", text: "scenario:basic one" });
    await waitFor(session.events, completed(1), "the first turn");
    send(session.driver, { type: "user", text: "scenario:wait two" });
    await waitFor(session.events, (events) => events.filter((event) => event.type === "turn_started")[1], "the second turn");
    send(session.driver, { type: "interrupt" });
    await waitFor(session.events, () => asked === 1 ? true : undefined, "the restart's spawn");
    send(session.driver, { type: "shutdown" });
    await Bun.sleep(300);
    // The session has not ended while its new process is still starting.
    expect(session.events.some((event) => event.type === "session_ended")).toBe(false);
    release();
    expect(await session.code).toBe(0);
    expect(seen.endedBeforeChildSettled).toBe(false);
    expect(completions(session.events)[1]!.finish).toBe("interrupted");
    expect(session.events.at(-1)!.reason).toBe("shutdown");
    expect(session.events.some((event) => event.type === "error")).toBe(false);
  });

  test("--turn-timeout stops one turn and leaves the session open", async () => {
    const session = await startSession({ turnTimeoutMs: 150 });
    withRespawn(session);
    send(session.driver, { type: "user", text: "scenario:basic one" });
    await waitFor(session.events, completed(1), "the first turn");
    send(session.driver, { type: "user", text: "scenario:wait two" });
    expect((await waitFor(session.events, completed(2), "the timed-out turn")).finish).toBe("interrupted");
    // A turn that ends by itself is not stopped afterward.
    send(session.driver, { type: "user", text: "scenario:basic three" });
    expect((await waitFor(session.events, completed(3), "the third turn")).finish).toBe("end");
    await Bun.sleep(300);
    expect(fakeRecord(session, "argv.jsonl")).toHaveLength(2);
    send(session.driver, { type: "shutdown" });
    expect(await session.code).toBe(0);
  });

  test("the capability, the agent table, and the resumed command agree", () => {
    expect(agySessionCapabilities().interrupt).toBe(true);
    expect(SESSION_AGENTS.agy!.interrupt).toBe(true);
    expect(agyResumeArgv(["agy", "--model=x"], "c-1")).toEqual(["agy", "--model=x", "--conversation=c-1"]);
    // A resumed session's command names its conversation already.
    expect(agyResumeArgv(["agy", "--conversation=c-1"], "c-1")).toEqual(["agy", "--conversation=c-1"]);
  });
});

describe("agy session --tools none", () => {
  test("the session's process carries the deny rule for every action family, at every autonomy level", () => {
    expect(SESSION_AGENTS.agy!.tools).toBe(true);
    const home = `${import.meta.dir}/does-not-exist`;
    for (const autonomy of ["read-only", "high"] as const) {
      const argv = buildAgySessionCommand({ autonomy, tools: "none", privateHomeDir: home });
      const settings = argv.find((word) => word.startsWith("--settings="))!;
      const deny = (JSON.parse(settings.slice("--settings=".length)) as { permissions: { deny: string[] } }).permissions.deny;
      expect(deny).toEqual(AGY_DENIED_ACTIONS.map((action) => `${action}(*)`));
      // The bypass flag never rides beside the deny rules.
      expect(argv).not.toContain("--dangerously-skip-permissions");
    }
    // A resumed process carries the rules again.
    const resumed = buildAgySessionCommand({ autonomy: "high", tools: "none", privateHomeDir: home, resumeConversationId: "c-1" });
    expect(resumed.some((word) => word.startsWith("--settings="))).toBe(true);
    expect(resumed.at(-1)).toBe("--conversation=c-1");
    // Default tools: no deny overlay.
    expect(buildAgySessionCommand({ autonomy: "high", tools: "default", privateHomeDir: home }).some((word) => word.startsWith("--settings="))).toBe(false);
    // Without the private home there are no private settings to extend.
    expect(() => buildAgySessionCommand({ autonomy: "high", tools: "none" })).toThrow("requires --hermetic");
  });
});
