// Steer by interrupt (src/session/overlay.ts): for every driver without a
// native steer, a `steer` line interrupts the running turn through the
// driver's own `interrupt` and runs its text as the next turn.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { STEER_FIRST_TURN_AGENTS, nativeSessionCapabilities, sessionCapabilities, sessionOverlayFor } from "../src/session/capabilities.js";
import { buildEvent, buildInputAck, buildSessionStarted, buildUserMessage } from "../src/session/protocol.js";
import { AGENT_IDS, type AgentId } from "../src/types.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/session-overlay-steer-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const settle = (ms = 30): Promise<void> => new Promise((done) => setTimeout(done, ms));
type Event = Record<string, unknown> & { seq: number; type: string };
const STEERED = AGENT_IDS.filter((agent) => agent !== "codex");

/** A driver with the native rule of every non-Codex driver: one turn at a
 * time, `steer` unsupported, `interrupt` ends the running turn. With
 * `refuseInterrupt` it answers the interrupt `unsupported` instead. */
function harness(agent: AgentId, refuseInterrupt = false) {
  const events: Event[] = [];
  const overlay = sessionOverlayFor(agent, root, (line) => { events.push(JSON.parse(line) as Event); });
  let seq = 0, inputSeq = 0, turn = 0, busy = false;
  const prompts: string[] = [], lines: string[] = [];
  const emit = (line: string): void => { void overlay.sink(line); };
  const complete = (finish: string): void => {
    emit(buildEvent(++seq, "s", "turn_completed", null, { turn_id: `t${turn}`, finish }));
    busy = false;
  };
  const driver = {
    handleCallerLine(line: string): void {
      lines.push(line);
      const input = ++inputSeq;
      const message = JSON.parse(line) as { type?: string; text?: string; author?: string };
      if (message.type === "interrupt") {
        if (!busy) { emit(buildInputAck(++seq, "s", input, false, "no_active_turn")); return; }
        if (refuseInterrupt) { emit(buildInputAck(++seq, "s", input, false, "unsupported")); return; }
        emit(buildInputAck(++seq, "s", input, true));
        complete("interrupted");
        return;
      }
      if (message.type === "steer") { emit(buildInputAck(++seq, "s", input, false, "unsupported")); return; }
      if (message.type !== "user") { emit(buildInputAck(++seq, "s", input, true)); return; }
      if (busy) { emit(buildInputAck(++seq, "s", input, false, "busy")); return; }
      busy = true;
      prompts.push(message.text as string);
      emit(buildInputAck(++seq, "s", input, true));
      emit(buildEvent(++seq, "s", "turn_started", null, { turn_id: `t${++turn}` }));
      emit(buildUserMessage(++seq, "s", input, message.text as string, message.author, `t${turn}`));
    },
    handleCallerEnd(): void { /* not under test */ },
  };
  overlay.install(driver);
  emit(buildSessionStarted(++seq, "s", null, {
    agent, model: null, model_served: null, model_served_source: null, model_alias: null, autonomy: "low", cwd: root,
    sandboxed: false, sandbox_trust: "standard", capabilities: nativeSessionCapabilities(agent), protocol: "1", private_home: null,
  } as never));
  return { events, prompts, lines, driver, complete };
}
const line = (type: string, text?: string, author?: string): string =>
  JSON.stringify({ type, ...(text === undefined ? {} : { text }), ...(author === undefined ? {} : { author }) });
const shape = (events: Event[]): string[] => events.map((event) =>
  `${event.type}${event["input_seq"] === undefined ? "" : `#${String(event["input_seq"])}`}${event.type === "turn_completed" ? `=${String(event["finish"])}` : ""}${event.type === "input_rejected" ? `=${String(event["reason"])}` : ""}`);

describe("steer by interrupt", () => {
  for (const agent of STEERED) {
    test(`${agent}: a steer interrupts the running turn and its text is the next turn`, async () => {
      const run = harness(agent);
      await settle();
      expect((run.events[0]!["capabilities"] as Record<string, unknown>)["steer"]).toBe("interrupt");
      expect(sessionCapabilities(agent).steer).toBe("interrupt");
      run.driver.handleCallerLine(line("user", "opening"));
      await settle();
      run.complete("end");
      await settle();
      run.driver.handleCallerLine(line("user", "first"));
      await settle();
      run.driver.handleCallerLine(line("steer", "turn left", "probe"));
      await settle(120);
      expect(run.prompts).toEqual(["opening", "first", "turn left"]);
      expect(run.lines.map((entry) => (JSON.parse(entry) as { type: string }).type)).toEqual(["user", "user", "interrupt", "user"]);
      expect(shape(run.events).slice(5)).toEqual(["input_accepted#2", "turn_started", "user_message#2",
        "input_accepted#3", "user_message#3", "turn_completed=interrupted", "turn_started"]);
      const echo = run.events[9]!;
      expect([echo["text"], echo["author"], echo["turn_id"]]).toEqual(["turn left", "probe", undefined]);
      expect(run.events.map((event) => event.seq)).toEqual(run.events.map((_, index) => index + 1));
    });
  }
  test.each(STEERED)("%s: a steer in the session's first turn interrupts only where a live session resumed after it", async (agent) => {
    const run = harness(agent);
    run.driver.handleCallerLine(line("user", "first"));
    await settle();
    run.driver.handleCallerLine(line("steer", "turn left"));
    await settle(120);
    const interrupts = STEER_FIRST_TURN_AGENTS.includes(agent);
    expect(run.lines.some((entry) => entry.includes("interrupt"))).toBe(interrupts);
    expect(run.prompts).toEqual(interrupts ? ["first", "turn left"] : ["first"]);
    if (interrupts) return;
    // The text runs when the first turn ends by itself.
    run.complete("end");
    await settle(120);
    expect(run.prompts).toEqual(["first", "turn left"]);
    expect(run.lines.some((entry) => entry.includes("interrupt"))).toBe(false);
  });
  test("the first-turn list names only agents codemux steers", () => {
    expect([...STEER_FIRST_TURN_AGENTS].sort()).toEqual(["aider", "claude", "goose", "pi", "zai"]);
  });
  test("Codex keeps its native steer: the line reaches the driver unchanged", async () => {
    const run = harness("codex");
    await settle();
    expect((run.events[0]!["capabilities"] as Record<string, unknown>)["steer"]).toBe(true);
    run.driver.handleCallerLine(line("user", "first"));
    run.driver.handleCallerLine(line("steer", "turn left"));
    await settle();
    expect(run.lines.map((entry) => (JSON.parse(entry) as { type: string }).type)).toEqual(["user", "steer"]);
  });
  test("without a running turn a steer is refused, and a malformed one too", async () => {
    const run = harness("aider");
    run.driver.handleCallerLine(line("steer", "nothing runs"));
    run.driver.handleCallerLine(line("user", "first"));
    await settle();
    run.driver.handleCallerLine(JSON.stringify({ type: "steer", text: "x", extra: 1 }));
    await settle();
    expect(shape(run.events).filter((entry) => entry.startsWith("input_rejected"))).toEqual(
      ["input_rejected#1=no_active_turn", "input_rejected#3=malformed"]);
    expect(run.lines).toHaveLength(1);
  });
  test("steers sent before the next turn starts join into one turn, ahead of queued user lines; one interrupt per turn", async () => {
    const run = harness("goose", true);
    run.driver.handleCallerLine(line("user", "first"));
    await settle();
    run.driver.handleCallerLine(line("user", "queued"));
    run.driver.handleCallerLine(line("steer", "one", "a"));
    run.driver.handleCallerLine(line("steer", "two", "b"));
    await settle(60);
    // The driver refused the interrupt: the caller is told, and the turn runs on.
    expect(run.lines.filter((entry) => entry.includes("interrupt"))).toHaveLength(1);
    const warning = run.events.find((event) => event.type === "warning");
    expect(String(warning?.["message"])).toContain("could not be interrupted for the steer (unsupported)");
    expect(run.prompts).toEqual(["first"]);
    run.complete("end");
    await settle(120);
    expect(run.prompts).toEqual(["first", "one\n\ntwo"]);
    run.complete("end");
    await settle(120);
    expect(run.prompts).toEqual(["first", "one\n\ntwo", "queued"]);
    // Each steer line has its own acknowledgement and echo, with its own author.
    const echoes = run.events.filter((event) => event.type === "user_message" && event["turn_id"] === undefined);
    expect(echoes.map((event) => [event["input_seq"], event["text"], event["author"]])).toEqual([[2, "queued", undefined], [3, "one", "a"], [4, "two", "b"]]);
  });
  test("a steer on the steered turn interrupts that turn too; after shutdown a steer goes to the driver's refusal", async () => {
    const run = harness("pi");
    run.driver.handleCallerLine(line("user", "first"));
    await settle();
    run.driver.handleCallerLine(line("steer", "one"));
    await settle(120);
    run.driver.handleCallerLine(line("steer", "two"));
    await settle(120);
    expect(run.prompts).toEqual(["first", "one", "two"]);
    expect(run.events.filter((event) => event.type === "turn_completed").map((event) => event["finish"])).toEqual(["interrupted", "interrupted"]);
    run.driver.handleCallerLine(line("shutdown"));
    run.driver.handleCallerLine(line("steer", "late"));
    await settle();
    expect(shape(run.events).at(-1)).toBe("input_rejected#5=unsupported");
  });
});
