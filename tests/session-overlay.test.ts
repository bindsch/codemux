import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_IDS, type AgentId } from "../src/types.js";
import { nativeSessionCapabilities, sessionCapabilities, sessionOverlayFor } from "../src/session/capabilities.js";
import { OVERLAY_MAX_HELD_LINES } from "../src/session/overlay.js";
import { buildEvent, buildInputAck, buildSessionStarted, buildUserMessage } from "../src/session/protocol.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/session-overlay-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const settle = (ms = 30): Promise<void> => new Promise((done) => setTimeout(done, ms));
type Event = Record<string, unknown> & { seq: number; type: string };

/** A driver that keeps the native rule of every non-Codex driver: one turn
 * at a time, a `user` line during a turn is `busy`. `lagMs` keeps it busy
 * that long after it emitted `turn_completed`. */
function harness(agent: AgentId, cwd: string, lagMs = 0) {
  const events: Event[] = [];
  const overlay = sessionOverlayFor(agent, cwd, (line) => { events.push(JSON.parse(line) as Event); });
  let seq = 0, inputSeq = 0, turn = 0, busy = false, closing = false, ended: unknown[] | null = null;
  const prompts: string[] = [];
  const emit = (line: string): void => { void overlay.sink(line); };
  const driver = {
    handleCallerLine(line: string): void {
      const input = ++inputSeq;
      let message: { type?: string; text?: string; author?: string };
      try { message = JSON.parse(line) as typeof message; } catch { emit(buildInputAck(++seq, "s", input, false, "malformed")); return; }
      if (message.type === "shutdown") { emit(buildInputAck(++seq, "s", input, true)); return; }
      if (message.type !== "user") { emit(buildInputAck(++seq, "s", input, false, "unknown_type")); return; }
      if (closing) { emit(buildInputAck(++seq, "s", input, false, "shutting_down")); return; }
      if (busy) { emit(buildInputAck(++seq, "s", input, false, "busy")); return; }
      if ((message.text ?? "") === "") { emit(buildInputAck(++seq, "s", input, false, "unsupported")); return; }
      busy = true;
      prompts.push(message.text as string);
      emit(buildInputAck(++seq, "s", input, true));
      emit(buildEvent(++seq, "s", "turn_started", null, { turn_id: `t${++turn}` }));
      emit(buildUserMessage(++seq, "s", input, message.text as string, message.author, `t${turn}`));
    },
    handleCallerEnd(...args: unknown[]): void { ended = args; },
  };
  overlay.install(driver);
  return {
    events, prompts, driver,
    ended: () => ended,
    start: () => emit(buildSessionStarted(++seq, "s", null, {
      agent, model: null, model_served: null, model_served_source: null, model_alias: null, autonomy: "low", cwd,
      sandboxed: false, sandbox_trust: "standard", capabilities: nativeSessionCapabilities(agent), protocol: "1", private_home: null,
    } as never)),
    toolResult: () => emit(buildEvent(++seq, "s", "tool_result", "{}", { call_id: "c", output: null, is_error: false })),
    complete: (finish = "end") => {
      emit(buildEvent(++seq, "s", "assistant_message", null, { text: "ok", turn_id: `t${turn}` }));
      emit(buildEvent(++seq, "s", "turn_completed", null, { turn_id: `t${turn}`, finish }));
      if (lagMs === 0) busy = false; else setTimeout(() => { busy = false; }, lagMs);
    },
    close: () => { closing = true; },
    end: () => emit(buildEvent(++seq, "s", "session_ended", null, { reason: "shutdown" })),
  };
}
const user = (text: string, author?: string): string => JSON.stringify({ type: "user", text, ...(author === undefined ? {} : { author }) });
const overlaid = AGENT_IDS.filter((agent) => nativeSessionCapabilities(agent).user_during_turn === false);
const derived = AGENT_IDS.filter((agent) => nativeSessionCapabilities(agent).file_changes === false);

describe("a user line during a turn is queued for the next turn", () => {
  test("the overlay covers every agent but Codex, which queues natively", () => {
    expect(AGENT_IDS.filter((agent) => !overlaid.includes(agent))).toEqual(["codex"]);
    for (const agent of AGENT_IDS) expect(sessionCapabilities(agent).user_during_turn).toBe("queue");
  });

  test.each(overlaid)("%s: accepted and echoed at once, delivered when the turn completes, numbered for the caller", async (agent) => {
    const session = harness(agent, root);
    session.start();
    session.driver.handleCallerLine(user("first"));
    await settle();
    session.driver.handleCallerLine(user("second", "ada"));
    session.driver.handleCallerLine(JSON.stringify({ type: "poke" }));
    await settle();
    expect(session.prompts).toEqual(["first"]);
    const started = session.events.find((event) => event.type === "session_started") as Event;
    expect((started.capabilities as { user_during_turn: unknown }).user_during_turn).toBe("queue");
    // The held line's answer: accepted, echoed without a turn id, input_seq 2.
    const held = session.events.filter((event) => event.input_seq === 2);
    expect(held.map((event) => event.type)).toEqual(["input_accepted", "user_message"]);
    expect(held[1]).toMatchObject({ text: "second", author: "ada" });
    expect("turn_id" in (held[1] as Event)).toBe(false);
    // A later line keeps the caller's count although the driver saw it second.
    expect(session.events.find((event) => event.input_seq === 3)).toMatchObject({ type: "input_rejected", reason: "unknown_type" });
    session.complete();
    await settle();
    expect(session.prompts).toEqual(["first", "second"]);
    // The driver's own acknowledgement and echo of the delivered line are withheld.
    expect(session.events.filter((event) => event.input_seq === 2)).toHaveLength(2);
    expect(session.events.filter((event) => event.type === "turn_started")).toHaveLength(2);
    expect(session.events.map((event) => event.seq)).toEqual(session.events.map((_, index) => index + 1));
  });

  test("a driver still busy just after turn_completed gets the line again", async () => {
    const session = harness("kimi", root, 120);
    session.driver.handleCallerLine(user("first"));
    await settle();
    session.driver.handleCallerLine(user("second"));
    session.complete();
    await settle(400);
    expect(session.prompts).toEqual(["first", "second"]);
    expect(session.events.filter((event) => event.type === "input_rejected")).toEqual([]);
    expect(session.events.map((event) => event.seq)).toEqual(session.events.map((_, index) => index + 1));
  });

  test("a held line is judged before it is acknowledged, and the hold is bounded", async () => {
    const session = harness("aider", root);
    session.driver.handleCallerLine(user("first"));
    await settle();
    session.driver.handleCallerLine(user("x", "bad]author"));
    session.driver.handleCallerLine(JSON.stringify({ type: "user", text: "x", extra: 1 }));
    for (let index = 0; index < OVERLAY_MAX_HELD_LINES + 1; index += 1) session.driver.handleCallerLine(user(`q${index}`));
    await settle(100);
    const rejected = session.events.filter((event) => event.type === "input_rejected");
    expect(rejected.map((event) => [event.input_seq, event.reason])).toEqual([[2, "invalid_author"], [3, "malformed"], [OVERLAY_MAX_HELD_LINES + 4, "busy"]]);
  });

  test("a held line the driver refuses at delivery is reported, and the next one is delivered", async () => {
    const session = harness("pi", root);
    session.driver.handleCallerLine(user("first"));
    await settle();
    session.driver.handleCallerLine(user(""));
    session.driver.handleCallerLine(user("third"));
    session.complete();
    await settle(100);
    expect(session.prompts).toEqual(["first", "third"]);
    expect(session.events.find((event) => event.type === "error")).toMatchObject({ fatal: false, source: "codemux" });
    expect(String(session.events.find((event) => event.type === "error")?.message)).toContain("input_seq 2");
  });

  test("end of input waits for the held lines; shutdown and the session's end drop them with a warning", async () => {
    const waiting = harness("goose", root);
    waiting.driver.handleCallerLine(user("first"));
    await settle();
    waiting.driver.handleCallerLine(user("second"));
    waiting.driver.handleCallerEnd();
    await settle();
    expect(waiting.ended()).toBeNull();
    waiting.complete();
    await settle();
    expect(waiting.prompts).toEqual(["first", "second"]);
    expect(waiting.ended()).toEqual([undefined]);

    const stopped = harness("goose", root);
    stopped.driver.handleCallerLine(user("first"));
    await settle();
    stopped.driver.handleCallerLine(user("second"));
    stopped.driver.handleCallerLine(JSON.stringify({ type: "shutdown" }));
    stopped.complete();
    await settle();
    expect(stopped.prompts).toEqual(["first"]);
    expect(String(stopped.events.find((event) => event.type === "warning")?.message)).toContain("input_seq 2");

    const ended = harness("goose", root);
    ended.driver.handleCallerLine(user("first"));
    await settle();
    ended.driver.handleCallerLine(user("second"));
    ended.end();
    await settle();
    expect(ended.events.at(-1)?.type).toBe("session_ended");
    expect(ended.events.at(-2)).toMatchObject({ type: "warning" });

    // A failed turn that ends the session: the driver refuses the delivery.
    const failing = harness("agy", root);
    failing.driver.handleCallerLine(user("first"));
    await settle();
    failing.driver.handleCallerLine(user("second"));
    failing.close();
    failing.complete("failed");
    await settle();
    failing.end();
    await settle();
    expect(failing.events.filter((event) => event.type === "error")).toEqual([]);
    expect(String(failing.events.at(-2)?.message)).toContain("1 queued user input(s) were not delivered because the session ended (input_seq 2)");
  });

  test("Codex passes through: no hold, the same numbers", async () => {
    const session = harness("codex", root);
    session.driver.handleCallerLine(user("first"));
    session.driver.handleCallerLine(user("second"));
    await settle();
    expect(session.events.filter((event) => event.type === "input_rejected")).toMatchObject([{ input_seq: 2, reason: "busy" }]);
  });
});

describe("file changes are derived from the working directory", () => {
  const git = (cwd: string, ...args: string[]): void => {
    execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { stdio: "ignore" });
  };
  const changes = (events: Event[]): [string, unknown][] =>
    events.filter((event) => event.type === "file_change").map((event) => [String(event.path).split("/").slice(-1)[0] as string, event.action]);

  test("the overlay covers every agent without native or derived events of its own", () => {
    expect(AGENT_IDS.filter((agent) => !derived.includes(agent))).toEqual(["claude", "codex", "zai"]);
    for (const agent of derived) expect(sessionCapabilities(agent).file_changes).toBe("derived");
    expect(sessionCapabilities("codex").file_changes).toBe("native");
  });

  test.each(derived)("%s: a repository is walked like any directory: added, edited, deleted and committed files before turn_completed", async (agent) => {
    const cwd = mkdtempSync(join(root, `${agent}-git-`));
    git(cwd, "init", "-q");
    for (const name of ["keep.txt", "edit.txt", "gone.txt", "dirty.txt", "commit.txt"]) writeFileSync(join(cwd, name), "one\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-q", "-m", "base");
    writeFileSync(join(cwd, "dirty.txt"), "dirty before the turn\n");
    const session = harness(agent, cwd);
    session.driver.handleCallerLine(user("go"));
    await settle(300);
    writeFileSync(join(cwd, "edit.txt"), "two, longer\n");
    writeFileSync(join(cwd, "new.txt"), "new\n");
    unlinkSync(join(cwd, "gone.txt"));
    writeFileSync(join(cwd, "commit.txt"), "committed in the turn\n");
    git(cwd, "commit", "-q", "-m", "turn", "commit.txt");
    session.complete();
    await settle(900);
    expect(changes(session.events)).toEqual([["commit.txt", "edit"], ["edit.txt", "edit"], ["gone.txt", "delete"], ["new.txt", "add"]]);
    const types = session.events.map((event) => event.type);
    expect(types.lastIndexOf("file_change")).toBeLessThan(types.indexOf("turn_completed"));
    expect(session.events.filter((event) => event.type === "file_change").every((event) => event.derived === true && event.raw === null)).toBe(true);
    expect(session.events.map((event) => event.seq)).toEqual(session.events.map((_, index) => index + 1));
  });

  // Review a27, security 1: the scan ran `git status` in the session's
  // working directory as the operator, outside the sandbox, and git runs the
  // commands the repository's own configuration names.
  test("a scan starts nothing the repository's configuration names", async () => {
    const cwd = mkdtempSync(join(root, "hostile-"));
    const marker = join(root, "hostile-marker");
    const script = join(root, "hostile-hook.sh");
    writeFileSync(script, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\n`, { mode: 0o755 });
    git(cwd, "init", "-q");
    writeFileSync(join(cwd, ".gitattributes"), "* filter=mark\n");
    writeFileSync(join(cwd, "a.txt"), "one\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-q", "-m", "base");
    appendFileSync(join(cwd, ".git/config"),
      `[core]\n\tfsmonitor = ${script}\n\thooksPath = ${root}\n[filter "mark"]\n\tclean = ${script}\n\tsmudge = ${script}\n\tprocess = ${script}\n`);
    if (existsSync(marker)) unlinkSync(marker);
    // The planted configuration is live: git itself runs the script.
    try { git(cwd, "status"); } catch { /* the script is no fsmonitor; only its start matters */ }
    expect(existsSync(marker)).toBe(true);
    unlinkSync(marker);
    const session = harness("gemini", cwd);
    session.driver.handleCallerLine(user("go"));
    await settle(1100);
    writeFileSync(join(cwd, "a.txt"), "two, longer\n");
    session.toolResult();
    await settle(300);
    session.complete();
    await settle(400);
    expect(changes(session.events)).toEqual([["a.txt", "edit"]]);
    expect(existsSync(marker)).toBe(false);
  });

  test("an ignore file is not honored: an ignored file that changes is reported", async () => {
    const cwd = mkdtempSync(join(root, "ignored-"));
    git(cwd, "init", "-q");
    writeFileSync(join(cwd, ".gitignore"), "out.log\n");
    const session = harness("qwen", cwd);
    session.driver.handleCallerLine(user("go"));
    await settle(200);
    writeFileSync(join(cwd, "out.log"), "x\n");
    session.complete();
    await settle(300);
    expect(changes(session.events)).toEqual([["out.log", "add"]]);
  });

  test("a directory holds no git work tree: a walk compares size and time; a second turn starts from a new snapshot", async () => {
    const cwd = mkdtempSync(join(root, "walk-"));
    mkdirSync(join(cwd, "sub"));
    mkdirSync(join(cwd, "node_modules"));
    writeFileSync(join(cwd, "sub/a.txt"), "a\n");
    writeFileSync(join(cwd, "b.txt"), "b\n");
    const session = harness("opencode", cwd);
    session.driver.handleCallerLine(user("go"));
    await settle(200);
    writeFileSync(join(cwd, "sub/a.txt"), "a, edited\n");
    writeFileSync(join(cwd, "node_modules/skipped.txt"), "x\n");
    unlinkSync(join(cwd, "b.txt"));
    session.complete();
    await settle(300);
    expect(changes(session.events)).toEqual([["b.txt", "delete"], ["a.txt", "edit"]]);
    session.driver.handleCallerLine(user("again"));
    await settle(200);
    writeFileSync(join(cwd, "c.txt"), "c\n");
    session.complete();
    await settle(300);
    expect(changes(session.events).slice(2)).toEqual([["c.txt", "add"]]);
  });

  test("a change is reported once, after the tool result that follows it", async () => {
    const cwd = mkdtempSync(join(root, "mid-"));
    const session = harness("droid", cwd);
    session.driver.handleCallerLine(user("go"));
    await settle(1100);
    writeFileSync(join(cwd, "mid.txt"), "m\n");
    session.toolResult();
    await settle(300);
    expect(changes(session.events)).toEqual([["mid.txt", "add"]]);
    session.complete();
    await settle(300);
    expect(changes(session.events)).toEqual([["mid.txt", "add"]]);
  });
});
