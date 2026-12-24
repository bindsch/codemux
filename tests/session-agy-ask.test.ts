// The permission channel of an agy (Antigravity) session over `agy acp`
// (src/session/agy-ask-driver.ts). The frames are ACP's; what Antigravity
// 1.6.3 sends was read from its binary and its `acp --help`, not recorded
// from a run: the test host's account is at its quota limit, so the path
// is taken only with CODEMUX_TRY_UNPROVEN=1.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgyAskSessionDriver } from "../src/session/agy-ask-driver.js";
import { agyAsks, agyCommandAsks } from "../src/session/agy-ask-mode.js";
import { agyResumeArgv, agySessionCapabilities, buildAgySessionCommand } from "../src/session/agy-session.js";
import { SessionStopSignals } from "../src/session/shutdown-kill.js";
import { TRY_UNPROVEN_ENV, UNPROVEN_CARRIERS } from "../src/unproven-carriers.js";
import { FakeAcpServer } from "./helpers/fake-acp-server.js";
import { fakeTurnProcess, type FakeTurnProcess } from "./helpers/session-turn-engine.js";

type Event = Record<string, any>;
const ID = "c0nv-7f3a2b";
const TRY = { [TRY_UNPROVEN_ENV]: "1" };
const OPTIONS = ["allow_once", "allow_always", "reject_once"].map((kind) => ({ optionId: kind, name: kind, kind }));
const selected = (optionId: string) => ({ outcome: { outcome: "selected", optionId } });

function rig(overrides: Record<string, unknown> = {}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "codemux-agy-ask-")));
  writeFileSync(join(cwd, "README.md"), "probe\n");
  const events: Event[] = [];
  const driver = new AgyAskSessionDriver({
    asks: true, resumeConversationId: null, autonomy: "low", cwd, sandboxed: true, sandboxTrust: "standard", sandboxNoNet: false, sandboxScrubEnv: false,
    passEnv: [], authorPrefix: false, sessionTimeoutMs: null, registryPath: null, harnessHome: join(cwd, "home"), providerBaseUrl: null,
    sink: (line) => { events.push(JSON.parse(line)); }, ...overrides,
  });
  const lines: string[] = [];
  const child = Object.assign(fakeTurnProcess(), { lines, stopSignals: new SessionStopSignals() }) as FakeTurnProcess & { lines: string[]; writeLine(line: string): { ok: true } };
  // The print mode writes whole lines; the ACP connection writes frames.
  child.writeLine = (line: string) => { lines.push(line); return { ok: true }; };
  child.endInput = () => { child.exit(0); };
  child.requestStop = () => { child.exit(null, "SIGTERM"); };
  driver.attach(child as never);
  const code = driver.run();
  const tick = async () => { for (let pass = 0; pass < 40; pass++) await Promise.resolve(); await new Promise((done) => setTimeout(done, 2)); for (let pass = 0; pass < 40; pass++) await Promise.resolve(); };
  const send = (event: unknown) => driver.handleCallerLine(JSON.stringify(event));
  const acp = new FakeAcpServer(child, (line) => driver.handleHarnessLine(line), ID, (overrides["agentCapabilities"] as Event | undefined) ?? { sessionCapabilities: { resume: {} } });
  const serve = async () => { const methods: string[] = []; for (let round = 0; round < 8; round++) { methods.push(...acp.serve()); await tick(); } return methods; };
  return { driver, cwd, events, child, acp, tick, send, serve,
    of: (type: string) => events.filter((event) => event.type === type),
    end: async () => { driver.handleCallerEnd(); await tick(); const exit = await code; driver.dispose(); rmSync(cwd, { recursive: true, force: true }); return exit; } };
}

describe("when an agy session runs over ACP", () => {
  test("only when the launch asks to try the unproven carrier, at --auto low without the deny policy, --tools none or a provider override", () => {
    expect(UNPROVEN_CARRIERS["session.permission-channel"].agy).toBe("CODEMUX_TRY_UNPROVEN=1 codemux session -a agy --auto low");
    expect(agyAsks({ autonomy: "low" }, {})).toBe(false);
    expect(agyAsks({ autonomy: "low" }, TRY)).toBe(true);
    for (const mode of [{ autonomy: "read-only" as const }, { autonomy: "medium" as const }, { autonomy: "high" as const }, { autonomy: "low" as const, denyPolicy: true },
      { autonomy: "low" as const, tools: "none" as const }, { autonomy: "low" as const, providerOverride: true }]) expect(agyAsks(mode, TRY)).toBe(false);
    // The static table stays false, so the parity cell stays a gap.
    expect(agySessionCapabilities().permissions).toBe(false);
  });

  test("the command is `agy acp` under the home's assignments, without the print mode's flags; a restart adds no --conversation", () => {
    const plain = buildAgySessionCommand({ autonomy: "low", acp: true, model: "gemini-3-pro", resumeConversationId: ID, effort: "high" });
    expect(plain).toEqual(["agy", "acp"]);
    const home = buildAgySessionCommand({ autonomy: "low", acp: true, privateHomeDir: "/private/home" });
    expect(home.slice(-2)).toEqual(["agy", "acp"]);
    expect(home.length).toBeGreaterThan(2);
    expect(agyCommandAsks(home)).toBe(true);
    expect(agyResumeArgv(home, ID)).toEqual(home);
    const print = buildAgySessionCommand({ autonomy: "low" });
    expect(print).toEqual(["agy", "--disable-slash-commands", "--input-format=stream-json", "--output-format=stream-json"]);
    expect(agyCommandAsks(print)).toBe(false);
    expect(agyResumeArgv(print, ID).at(-1)).toBe(`--conversation=${ID}`);
  });
});

describe("the agy driver asks the caller", () => {
  test("a user line is one prompt; a write and a shell command ask, a read inside the working directory does not; the result reads as a print turn", async () => {
    const h = rig({ model: "gemini-3-pro" });
    h.send({ type: "user", text: "prompt text" }); await h.tick();
    expect(await h.serve()).toEqual(["initialize", "session/new", "session/set_mode", "session/set_model", "session/prompt"]);
    expect(h.child.lines).toEqual([]);
    expect(h.acp.request("session/new")!.params).toEqual({ cwd: h.cwd, mcpServers: [] });
    expect(h.acp.request("session/set_mode")!.params).toEqual({ sessionId: ID, modeId: "default" });
    expect(h.acp.request("session/set_model")!.params).toEqual({ sessionId: ID, modelId: "gemini-3-pro" });
    expect(h.acp.request("session/prompt")!.params.prompt).toEqual([{ type: "text", text: "prompt text" }]);

    const write = h.acp.ask({ toolCallId: "call-1", kind: "edit", title: "Write alpha.txt", rawInput: { path: join(h.cwd, "alpha.txt"), content: "alpha" } }, OPTIONS);
    await h.tick();
    expect(h.of("permission_request")[0]).toMatchObject({ request_id: "permission-1", tool: "edit", options: ["allow", "deny"] });
    h.send({ type: "permission_decision", request_id: "permission-1", decision: "allow" }); await h.tick();
    expect(h.acp.answer(write)!.result).toEqual(selected("allow_once"));
    const shell = h.acp.ask({ toolCallId: "call-2", kind: "execute", title: "printf alpha > alpha.txt", rawInput: { command: "printf alpha > alpha.txt" } }, OPTIONS);
    await h.tick();
    expect(h.of("permission_request")[1]!.tool).toBe("execute");
    h.send({ type: "permission_decision", request_id: "permission-2", decision: "deny" }); await h.tick();
    expect(h.acp.answer(shell)!.result).toEqual(selected("reject_once"));
    // A read inside the working directory: codemux answers. A read outside it and a fetch ask.
    const inside = h.acp.ask({ toolCallId: "call-3", kind: "read", title: "Read README.md", rawInput: { path: join(h.cwd, "README.md") } }, OPTIONS);
    await h.tick();
    expect(h.acp.answer(inside)!.result).toEqual(selected("allow_once"));
    expect(h.of("permission_request").length).toBe(2);
    for (const toolCall of [{ toolCallId: "call-4", kind: "read", title: "Read", rawInput: { path: "/synthetic-elsewhere/x" } }, { toolCallId: "call-5", kind: "fetch", title: "Fetch", rawInput: { url: "https://example.invalid" } }]) {
      const id = h.acp.ask(toolCall, OPTIONS); await h.tick();
      const request = h.of("permission_request").at(-1)!;
      expect(request.tool).toBe(toolCall.kind);
      h.send({ type: "permission_decision", request_id: request.request_id, decision: "deny" }); await h.tick();
      expect(h.acp.answer(id)!.result).toEqual(selected("reject_once"));
    }

    h.acp.update({ sessionUpdate: "tool_call", toolCallId: "call-1", title: "Write alpha.txt", rawInput: { path: "alpha.txt" } });
    h.acp.update({ sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed", content: [] });
    h.acp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "DO" } });
    h.acp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "NE" } });
    h.acp.finish("end_turn"); await h.tick();
    // The session's identity is the id session/new named, and the session says it asks.
    const started = h.of("session_started")[0]!;
    expect(started.session_id).toBe(ID);
    expect(started.capabilities.permissions).toBe(true);
    expect(h.of("tool_call").map((event) => event.call_id)).toEqual(["call-1"]);
    expect(h.of("tool_result")[0]).toMatchObject({ call_id: "call-1", is_error: false });
    expect(h.of("assistant_message").map((event) => event.text)).toEqual(["DONE"]);
    expect(h.of("turn_completed")[0]).toMatchObject({ finish: "end" });
    expect(h.of("permission_resolved").map((event) => event.resolution)).toEqual(["allow", "deny", "deny", "deny"]);

    // The next user line is the next prompt on the same connection.
    h.send({ type: "user", text: "again" }); await h.tick();
    expect(await h.serve()).toEqual(["session/prompt"]);
    h.acp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "TWO" } });
    h.acp.finish("end_turn"); await h.tick();
    expect(h.of("assistant_message").map((event) => event.text)).toEqual(["DONE", "TWO"]);
    expect(h.of("error")).toEqual([]);
    expect(await h.end()).toBe(0);
  });

  test("a resumed session reopens its conversation with session/resume, and with session/load where the server offers no resume", async () => {
    const h = rig({ resumeConversationId: ID });
    h.send({ type: "user", text: "p" }); await h.tick();
    expect((await h.serve()).slice(0, 3)).toEqual(["initialize", "session/resume", "session/set_mode"]);
    expect(h.acp.request("session/resume")!.params).toEqual({ cwd: h.cwd, mcpServers: [], sessionId: ID });
    h.acp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } });
    h.acp.finish("end_turn"); await h.tick();
    expect(h.of("turn_completed")[0]).toMatchObject({ finish: "end" });
    await h.end();
    const load = rig({ resumeConversationId: ID, agentCapabilities: { loadSession: true } });
    load.send({ type: "user", text: "p" }); await load.tick();
    expect((await load.serve())[1]).toBe("session/load");
    await load.end();
  });

  test("a provider refusal of the prompt fails the turn with the server's text, and the session stays open", async () => {
    const h = rig();
    h.send({ type: "user", text: "p" }); await h.tick();
    await h.serve();
    const prompt = h.acp.request("session/prompt")!;
    h.driver.handleHarnessLine(JSON.stringify({ jsonrpc: "2.0", id: prompt.id, error: { code: -32603, message: "Internal error", data: { details: "Individual quota reached" } } }));
    await h.tick();
    const done = h.of("turn_completed")[0]!;
    expect(done.finish).toBe("failed");
    expect(done.reason).toContain("Antigravity ACP session/prompt failed: Internal error (Individual quota reached)");
    expect(h.of("session_started")[0]!.session_id).toBe(ID);
    expect(h.of("session_ended")).toEqual([]);
    expect(await h.end()).toBe(0);
  });

  test("a session that does not ask keeps the print wire: the user line is written as it was", async () => {
    const h = rig({ asks: false });
    h.send({ type: "user", text: "prompt text" }); await h.tick();
    expect(h.child.lines.map((line) => JSON.parse(line).event)).toEqual(["user"]);
    expect(h.child.wrote).toEqual([]);
    h.driver.handleHarnessLine(JSON.stringify({ event: "result", result: { conversation_id: ID, status: "SUCCESS", response: "DONE" } })); await h.tick();
    expect(h.of("session_started")[0]!.capabilities.permissions).toBe(false);
    h.send({ type: "permission_decision", request_id: "permission-1", decision: "allow" }); await h.tick();
    expect(h.of("input_rejected").map((event) => event.reason)).toEqual(["unsupported"]);
    await h.end();
  });
});
