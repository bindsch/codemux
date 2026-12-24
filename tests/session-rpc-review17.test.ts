/** Review 17, the RPC and ACP session drivers: one regression test per
 * finding. Fake turn processes only; no harness is run.
 *
 * Edges 4 and 9: a driver that completes an interrupted turn itself owes
 * what every turn completion owes: a failed private-home rename ends the
 * session, and a move the turn made is recorded.
 * Edges 5: a harness that closes its stdout before its protocol finished
 * the turn, and stays alive, must not leave the turn open. */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { CopilotAdapter } from "../src/adapters/copilot.js";
import { ClineSessionDriver } from "../src/session/cline-driver.js";
import { CLINE_ACP_DRIVER_PROFILE } from "../src/session/cline-session.js";
import { COPILOT_DRIVER_PROFILE } from "../src/session/copilot-driver.js";
import { CopilotRpcSessionDriver } from "../src/session/copilot-rpc-driver.js";
import { CopilotRpcFramer, encodeCopilotRpc } from "../src/session/copilot-rpc-framing.js";
import { KIMI_ACP_EXIT_GRACE_MS, KimiAcpRun } from "../src/kimi-acp-run.js";
import { GEMINI_ACP_DRIVER_PROFILE, GeminiAcpSessionDriver } from "../src/session/gemini-acp-driver.js";
import { PI_DRIVER_PROFILE } from "../src/session/pi-driver.js";
import { PiRpcSessionDriver } from "../src/session/pi-rpc-driver.js";
import type { SessionPrivateHome } from "../src/session/private-home-types.js";
import { NATIVE_SESSION } from "../src/session/rebind-state.js";
import type { TurnAgentSessionDriver } from "../src/session/turn-driver.js";
import type { TurnAgentDriverOptions } from "../src/session/turn-driver-types.js";
import { fakeTurnProcess, type FakeTurnProcess } from "./helpers/session-turn-engine.js";

const ID = "11111111-1111-4111-8111-111111111111";
const CLINE_ID = "1794230000000_Ab-12_cli";
type Event = Record<string, any>;
const BASE = {
  autonomy: "low" as const, model: "synthetic", cwd: tmpdir(), hermetic: false, sandboxed: false,
  sandboxTrust: "standard" as const, sandboxNoNet: false, sandboxScrubEnv: false, passEnv: [], authorPrefix: false,
  sessionTimeoutMs: null, registryPath: null, providerBaseUrl: null, privateHome: null, final: false,
};

afterEach(() => { Object.assign(NATIVE_SESSION, { id: null, movePending: false, cwd: null }); });

/** The pieces every driver rig shares. A child that is asked to stop
 * exits on the signal, and the rig counts the requests; until then it
 * stays alive, as a harness that only closed its stdout does. */
function rig<D extends TurnAgentSessionDriver>(make: (spawnTurn: TurnAgentDriverOptions["spawnTurn"], sink: (line: string) => void) => D) {
  const events: Event[] = [], children: FakeTurnProcess[] = [];
  const stops = { count: 0 };
  const driver = make(async (build) => {
    build({});
    const child = fakeTurnProcess();
    child.endInput = () => child.exit(0);
    child.requestStop = () => { stops.count += 1; child.exit(null, "SIGTERM"); };
    children.push(child);
    return child;
  }, (line) => { events.push(JSON.parse(line)); });
  const code = driver.run();
  const tick = async () => { for (let pass = 0; pass < 30; pass++) await Promise.resolve(); };
  const line = (event: unknown) => driver.handleHarnessLine(JSON.stringify(event));
  const send = (event: unknown) => driver.handleCallerLine(JSON.stringify(event));
  const last = () => JSON.parse(children.at(-1)!.wrote.at(-1)!);
  const reply = async (result: unknown) => { line({ jsonrpc: "2.0", id: last().id, result }); await tick(); };
  return { driver, events, children, stops, code, tick, line, send, last, reply,
    user: async () => { send({ type: "user", text: "prompt" }); await tick(); },
    completions: () => events.filter((event) => event.type === "turn_completed"),
    end: async () => { driver.handleCallerEnd(); await tick(); const exit = await code; driver.dispose(); return exit; },
  };
}

function piRig(options: Partial<TurnAgentDriverOptions> = {}) {
  const h = rig((spawnTurn, sink) => new PiRpcSessionDriver({ ...BASE, profile: PI_DRIVER_PROFILE, resumeSessionId: null,
    mintedSessionId: ID, harnessHome: "/synthetic/pi", ...options, spawnTurn, sink }));
  const ready = () => {
    h.line({ id: "state", type: "response", command: "get_state", success: true, data: { sessionId: ID } });
    h.line({ id: "prompt", type: "response", command: "prompt", success: true });
  };
  const complete = async (stopReason = "stop") => {
    h.line({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "answer" }], stopReason, model: "pi-served",
      usage: { input: 12, output: 3, cacheRead: 2, cacheWrite: 0, totalTokens: 17, cost: { total: 0.02 } } } });
    h.line({ type: "agent_end" });
    h.line({ type: "agent_settled" });
    await h.tick();
  };
  /** One turn the caller interrupted and Pi reported as aborted. */
  const interrupted = async () => { await h.user(); h.send({ type: "interrupt" }); ready(); await complete("aborted"); };
  return { ...h, ready, complete, interrupted };
}

describe("an interrupted Pi turn settles like any other turn (edges 4 and 9)", () => {
  test("a private home that cannot be renamed fails the turn and ends the session", async () => {
    let failing = false;
    const home = { dir: "/synthetic/private", settled: false, resumed: false, blockedPaths: [],
      settle() { if (failing) throw new Error("rename refused"); }, remove() { return true; } } as unknown as SessionPrivateHome;
    const h = piRig({ privateHome: home, hermetic: true });
    await h.user(); h.send({ type: "interrupt" }); h.ready();
    failing = true;
    await h.complete("aborted");
    expect(h.events.find((event) => event.type === "error" && event.fatal === true)?.message).toContain("hermetic session home settlement failed: rename refused");
    // Before the fix the turn completed as interrupted and the session stayed open for the next turn.
    expect(h.completions().map((event) => event.finish)).not.toContain("interrupted");
    expect(await h.code).toBe(1);
    expect(h.events.at(-1)?.type).toBe("session_ended");
    h.driver.dispose();
  });

  test("a move the interrupted turn made is recorded, so it is not pending for the next turn", async () => {
    const landed: Array<[string, string]> = [];
    const spy = spyOn(PI_DRIVER_PROFILE, "moveLanded").mockImplementation((sessionId, cwd) => { landed.push([sessionId, cwd]); return true; });
    Object.assign(NATIVE_SESSION, { id: null, movePending: true, cwd: "/synthetic/old" });
    try {
      const h = piRig({ resumeSessionId: ID });
      await h.interrupted();
      expect(h.completions().map((event) => event.finish)).toEqual(["interrupted"]);
      expect(landed).toEqual([[ID, tmpdir()]]);
      // Recorded once: the next turn has no move left to check.
      await h.user(); h.ready(); await h.complete();
      expect(h.completions().map((event) => event.finish)).toEqual(["interrupted", "end"]);
      expect(landed).toHaveLength(1);
      expect(await h.end()).toBe(0);
    } finally { spy.mockRestore(); }
  });
});

describe("stdout closed before the protocol finished the turn fails that turn (edges 5)", () => {
  test("Pi: the child is stopped and the turn fails; the session takes the next turn", async () => {
    const h = piRig();
    await h.user(); h.ready();
    h.driver.handleHarnessEnd(); await h.tick();
    expect(h.stops.count).toBe(1);
    expect(h.completions()).toHaveLength(1);
    expect(h.completions()[0]).toMatchObject({ finish: "failed" });
    // A turn that settled is not touched by the end of its stdout.
    await h.user(); h.ready(); await h.complete(); h.driver.handleHarnessEnd(); await h.tick();
    expect(h.completions().map((event) => event.finish)).toEqual(["failed", "end"]);
    expect(h.stops.count).toBe(1);
    // The session stayed open; its exit code reports the process that had to be stopped.
    expect(await h.end()).toBe(1);
  });

  test("Gemini ACP: the child is stopped and the turn fails with the reason", async () => {
    const h = rig((spawnTurn, sink) => new GeminiAcpSessionDriver({ ...BASE, profile: GEMINI_ACP_DRIVER_PROFILE, resumeSessionId: null,
      harnessHome: "/synthetic/gemini", permissionPolicy: "deny", spawnTurn, sink }));
    await h.user();
    await h.reply({ protocolVersion: 1 });
    await h.reply({ sessionId: ID });
    expect(h.children[0]!.wrote.some((wire) => JSON.parse(wire).method === "session/prompt")).toBe(true);
    h.driver.handleHarnessEnd(); await h.tick();
    expect(h.stops.count).toBe(1);
    expect(h.completions()[0]).toMatchObject({ finish: "failed", reason: "Gemini ACP closed its output before the prompt response" });
    expect(await h.end()).toBe(1);
  });

  test("Cline ACP: the child is stopped and the turn fails with the reason", async () => {
    const usage = { input_tokens: 5, output_tokens: 3, cached_input_tokens: 3, total_tokens: 11, cost_usd: 0.25 };
    const h = rig((spawnTurn, sink) => new ClineSessionDriver({ ...BASE, profile: CLINE_ACP_DRIVER_PROFILE, resumeSessionId: null,
      harnessHome: "/synthetic/cline", readUsage: async () => usage, spawnTurn, sink }));
    await h.user();
    await h.reply({ protocolVersion: 1 });
    await h.reply({ sessionId: CLINE_ID });
    await h.reply({ configOptions: [] });
    await h.reply({});
    expect(h.last().method).toBe("session/prompt");
    h.driver.handleHarnessEnd(); await h.tick();
    expect(h.stops.count).toBe(1);
    expect(h.completions()[0]).toMatchObject({ finish: "failed", reason: "Cline ACP closed its output before the prompt response" });
    expect(await h.end()).toBe(1);
  });

  test("Copilot RPC: with no request pending the transport failure ends the session", async () => {
    const adapter = new CopilotAdapter({});
    const h = rig((spawnTurn, sink) => new CopilotRpcSessionDriver({ ...BASE, profile: COPILOT_DRIVER_PROFILE, resumeSessionId: null,
      mintedSessionId: ID, autonomy: "high", harnessHome: "/synthetic/copilot", rpcTimeoutMs: 1000, permissionPolicy: "default",
      adapter, request: { agent: "copilot", prompt: "", cwd: tmpdir(), hermetic: false }, context: () => undefined, spawnTurn, sink }));
    const driver = h.driver;
    const answered = new Set<unknown>();
    /** Answers every request the driver has written, until none is new. */
    const respond = async () => {
      for (let pass = 0; pass < 12; pass++) {
        await h.tick();
        for (const text of h.children.at(-1)?.wrote ?? []) {
          const packet = new CopilotRpcFramer().push(Buffer.from(text))[0] as Record<string, unknown>;
          if (answered.has(packet.id)) continue;
          answered.add(packet.id);
          const result = packet.method === "session.create" ? { sessionId: ID } : { success: true, messageId: "message" };
          driver.handleHarnessBytes(encodeCopilotRpc({ jsonrpc: "2.0", id: packet.id, result }));
        }
      }
    };
    await h.user(); await respond();
    // The prompt is accepted and no request is pending: only an event could end the turn.
    expect(h.children[0]!.wrote.some((wire) => wire.includes("session.send"))).toBe(true);
    driver.handleHarnessEnd(); await h.tick();
    expect(h.events.find((event) => event.type === "error" && event.fatal === true)?.message)
      .toBe("Copilot RPC closed its output before the session was detached");
    expect(await h.code).toBe(1);
    expect(h.events.at(-1)?.type).toBe("session_ended");
    driver.dispose();
  });

  test("Kimi ACP run: stdin is closed and the server gets the exit grace, not the run's timeout", () => {
    const written: Array<Record<string, unknown>> = [];
    let ended = 0;
    const sink = new KimiAcpRun("p");
    sink.start((text) => { written.push(JSON.parse(text) as Record<string, unknown>); }, () => { ended++; }, () => {}, "/work");
    const reply = (id: number, result: unknown) => sink.push(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
    reply(1, {}); reply(2, { sessionId: "kimi-session" }); reply(3, {});
    expect(written.at(-1)?.method).toBe("session/prompt");
    // The stream ended with the prompt unanswered.
    const lines = sink.finish({ timedOut: false }).trim().split("\n").map((text) => JSON.parse(text) as Record<string, unknown>);
    expect(lines).toEqual([{ type: "error", message: "kimi acp ended during session/prompt before the turn completed" }]);
    // Nothing more is written to a server that closed its output.
    expect(written.at(-1)?.method).toBe("session/prompt");
    expect(ended).toBe(1);
    expect(sink.failedAfterEndMs).toBe(KIMI_ACP_EXIT_GRACE_MS);
    expect(sink.completeAfterEndMs).toBeUndefined();
  });
});
