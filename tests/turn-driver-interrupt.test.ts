/** Stop-child interrupt in the shared turn driver (qwen, goose, openhands):
 * the turn's process is stopped, the turn completes as `interrupted`, and
 * the session takes the next input. Seen live on 2026-12-09 on Linux:
 * Qwen 0.24.0, Goose 1.50.1, and OpenHands 1.16.0 each answered a
 * follow-up question from the same session after an interrupted turn. */
import { describe, expect, test } from "bun:test";
import { INTERRUPTED_REASON } from "../src/session/turn-cleanup.js";
import { gooseSessionCapabilities } from "../src/session/goose-session.js";
import { openhandsSessionCapabilities } from "../src/session/openhands-session.js";
import { qwenSessionCapabilities } from "../src/session/qwen-session.js";
import { SESSION_AGENTS } from "../src/session/cli-agents.js";
import { engineSession, fakeTurnProcess, wireProfile, type FakeTurnProcess } from "./helpers/session-turn-engine.js";

const CAPS = { ...wireProfile().capabilities, interrupt: true };
const interrupt = JSON.stringify({ type: "interrupt" });
const completions = (events: Record<string, unknown>[]) => events.filter((event) => event.type === "turn_completed");

/** A turn process that exits 143 when asked to stop, as a stopped child does. */
function stoppable(): { spawn: () => Promise<FakeTurnProcess>; procs: FakeTurnProcess[]; stops: number[] } {
  const procs: FakeTurnProcess[] = [];
  const stops: number[] = [];
  return {
    procs, stops,
    spawn: async () => {
      const proc = fakeTurnProcess();
      const index = procs.push(proc) - 1;
      proc.requestStop = () => { stops.push(index); proc.exit(143); };
      return proc;
    },
  };
}

describe("stop-child interrupt", () => {
  test("an interrupted turn stops its process, completes as interrupted, and the next turn runs", async () => {
    const rig = stoppable();
    const session = engineSession({ options: { profile: wireProfile({}, { capabilities: CAPS }), spawnTurn: rig.spawn } });
    session.user("long task");
    await session.until(() => rig.procs.length === 1);
    session.send(interrupt);
    const turn = await session.wait("turn_completed");
    expect(turn.finish).toBe("interrupted");
    expect(turn.reason).toBe(INTERRUPTED_REASON);
    expect(rig.stops).toEqual([0]);
    // No answer of the stopped process is reported, and no failure.
    expect(session.events.some((event) => event.type === "assistant_message")).toBe(false);
    expect(session.events.some((event) => event.type === "error")).toBe(false);
    session.user("what did you do");
    await session.until(() => rig.procs.length === 2);
    rig.procs[1]!.exit(0);
    await session.until(() => completions(session.events).length === 2);
    expect(completions(session.events)[1]!.finish).toBe("end");
    session.shutdown();
    expect(await session.code()).toBe(0);
  });

  // Review of 2026-12-10: the stopped child closes its stdin; the prompt was
  // still written to it, the write failed, and the session ended as a crash.
  test("a turn interrupted while spawning gets no prompt, and a closed stdin does not end the session", async () => {
    const procs: FakeTurnProcess[] = [];
    const gate = Promise.withResolvers<void>();
    const session = engineSession({ options: { profile: wireProfile({}, { capabilities: CAPS }),
      spawnTurn: async () => {
        await gate.promise;
        const proc = fakeTurnProcess();
        procs.push(proc);
        // A stopped child: its stdin is gone, and it exits 143.
        proc.requestStop = () => { proc.failWrites = true; proc.exit(143); };
        return proc;
      } } });
    session.user("long task");
    await session.wait("turn_started");
    session.send(interrupt);
    gate.resolve();
    expect((await session.wait("turn_completed")).finish).toBe("interrupted");
    expect(procs[0]!.wrote).toEqual([]);
    expect(session.events.some((event) => event.type === "error")).toBe(false);
    session.shutdown();
    expect(await session.code()).toBe(0);
  });

  test("an interrupt that arrives while the turn process is still spawning stops it when it lands", async () => {
    const rig = stoppable();
    const gate = Promise.withResolvers<void>();
    const session = engineSession({ options: { profile: wireProfile({}, { capabilities: CAPS }),
      spawnTurn: async () => { await gate.promise; return rig.spawn(); } } });
    session.user("long task");
    await session.wait("turn_started");
    session.send(interrupt);
    gate.resolve();
    expect((await session.wait("turn_completed")).finish).toBe("interrupted");
    expect(rig.stops).toEqual([0]);
    session.shutdown();
    expect(await session.code()).toBe(0);
  });

  test("a deferred session takes its id from the stopped turn's partial output", async () => {
    const rig = stoppable();
    const session = engineSession({ options: { mintedSessionId: null, spawnTurn: rig.spawn,
      profile: wireProfile({ sessionId: "s-9" }, { capabilities: CAPS, identity: "deferred" }) } });
    session.user("long task");
    await session.until(() => rig.procs.length === 1);
    session.send(interrupt);
    const turn = await session.wait("turn_completed");
    expect(turn.finish).toBe("interrupted");
    expect(turn.session_id).toBe("s-9");
    session.shutdown();
    expect(await session.code()).toBe(0);
  });

  test("a deferred first turn stopped before it named a session ends the session: nothing can resume it", async () => {
    const rig = stoppable();
    const session = engineSession({ options: { mintedSessionId: null, spawnTurn: rig.spawn,
      profile: wireProfile({ noWire: true, sessionId: null }, { capabilities: CAPS, identity: "deferred" }) } });
    session.user("long task");
    await session.until(() => rig.procs.length === 1);
    session.send(interrupt);
    expect((await session.wait("turn_completed")).finish).toBe("failed");
    expect(await session.code()).toBe(1);
  });

  test("--turn-timeout stops one turn and leaves the session open", async () => {
    const rig = stoppable();
    const session = engineSession({ options: { profile: wireProfile({}, { capabilities: CAPS }), spawnTurn: rig.spawn, turnTimeoutMs: 30 } });
    session.user("long task");
    expect((await session.wait("turn_completed")).finish).toBe("interrupted");
    session.shutdown();
    expect(await session.code()).toBe(0);
  });

  // Review of 2026-12-11: the harness exited 0, a descendant kept the output
  // open past the deadline, and the finished turn was reported as interrupted.
  // Review 9 S4: the deadline then called requestStop, which does nothing on
  // a process whose child has exited (process.ts requestStop). What the
  // harness left running is killed by the process's own end path at the
  // exit, and `settled` resolves when the output closes or is abandoned.
  // The fake models that: its settlement comes by itself, after the
  // deadline, and no stop is requested.
  test("a deadline that passes after the harness exited leaves the turn its own outcome and requests no stop", async () => {
    const stops: number[] = [];
    const exited = Promise.withResolvers<{ code: number | null; signal: string | null }>();
    const settled = Promise.withResolvers<void>();
    const proc = Object.assign(fakeTurnProcess(), { exited: exited.promise, settled: settled.promise,
      requestStop: () => { stops.push(0); } });
    const session = engineSession({ options: { profile: wireProfile({}, { capabilities: CAPS }), spawnTurn: async () => proc, turnTimeoutMs: 40 } });
    session.user("short task");
    await new Promise((resolve) => setTimeout(resolve, 10));
    exited.resolve({ code: 0, signal: null });
    // The deadline (40 ms) passes while the output is still open.
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(session.events.some((event) => event.type === "turn_completed")).toBe(false);
    settled.resolve();
    const turn = await session.wait("turn_completed");
    expect(stops).toEqual([]);
    expect(turn.finish).toBe("end");
    session.shutdown();
    expect(await session.code()).toBe(0);
  });

  test("a turn that ends by itself clears the timer, and a harness without the capability refuses the input", async () => {
    const rig = stoppable();
    const session = engineSession({ options: { profile: wireProfile({}, { capabilities: CAPS }), spawnTurn: rig.spawn, turnTimeoutMs: 40 } });
    session.user("short task");
    await session.until(() => rig.procs.length === 1);
    rig.procs[0]!.exit(0);
    expect((await session.wait("turn_completed")).finish).toBe("end");
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(rig.stops).toEqual([]);
    session.shutdown();
    expect(await session.code()).toBe(0);
    const plain = engineSession();
    plain.send(interrupt);
    expect((await plain.wait("input_rejected")).reason).toBe("unsupported");
    plain.shutdown();
    await plain.code();
  });

  test("qwen, goose, openhands, droid, and cursor declare the interrupt", () => {
    for (const caps of [qwenSessionCapabilities(), gooseSessionCapabilities(), openhandsSessionCapabilities()]) expect(caps.interrupt).toBe(true);
    for (const agent of ["qwen", "goose", "openhands", "droid"] as const) expect(SESSION_AGENTS[agent]!.interrupt).toBe(true);
    expect(SESSION_AGENTS.cursor!.interrupt).toBe(true);
  });
});
