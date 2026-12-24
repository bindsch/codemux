// The permission channel of a Cursor session over `cursor-agent acp`
// (src/session/cursor-acp.ts). The frames are the shapes read in the
// installed Cursor CLI 2026.12.23-045d656 (acp-decision-provider.ts in its
// bundle). No live session has run this: Cursor is not installed on the
// test host, so the path is taken only with CODEMUX_TRY_UNPROVEN=1.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpAskSessionDriver, acpAskLaunch } from "../src/session/acp-ask-launch.js";
import { buildCursorAcpCommand, CURSOR_ACP, CURSOR_ACP_DRIVER_PROFILE, cursorCommandAsks, cursorReadPath } from "../src/session/cursor-acp.js";
import { CURSOR_DRIVER_PROFILE } from "../src/session/cursor-driver.js";
import { cursorSessionCapabilities } from "../src/session/cursor-session.js";
import type { TurnAgentDriverOptions } from "../src/session/turn-driver-types.js";
import { TRY_UNPROVEN_ENV, UNPROVEN_CARRIERS } from "../src/unproven-carriers.js";
import { FakeAcpServer } from "./helpers/fake-acp-server.js";
import { assertSessionConformance } from "./helpers/session-conformance.js";
import { fakeTurnProcess, type FakeTurnProcess } from "./helpers/session-turn-engine.js";

type Event = Record<string, any>;
const ID = "0b6a3c1e-5d2f-4a8b-9c7d-1e2f3a4b5c6d";
const TRY = { [TRY_UNPROVEN_ENV]: "1" };
/** The options of every request Cursor sends (acp-decision-provider.ts). */
const OPTIONS = [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }, { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
  { optionId: "reject-once", name: "Reject", kind: "reject_once" }];
const selected = (optionId: string) => ({ outcome: { outcome: "selected", optionId } });

function rig(options: Partial<TurnAgentDriverOptions> = {}) {
  const asking = acpAskLaunch("cursor", { autonomy: "low" }, TRY)!;
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "codemux-cursor-ask-")));
  writeFileSync(join(cwd, "README.md"), "probe\n");
  const events: Event[] = [], children: (FakeTurnProcess & { ended: number; stopped: number })[] = [], commands: string[][] = [];
  const driver = new AcpAskSessionDriver({
    autonomy: "low", cwd, hermetic: false, sandboxed: true, sandboxTrust: "standard", sandboxNoNet: false,
    sandboxScrubEnv: false, passEnv: [], authorPrefix: false, sessionTimeoutMs: null, registryPath: null, providerBaseUrl: null, privateHome: null,
    final: false, resumeSessionId: null, harnessHome: join(tmpdir(), "codemux-cursor-ask-none"), ...options, profile: asking.profile, ask: asking.ask,
    meterTally: null,
    spawnTurn: async (build) => {
      commands.push(build({}));
      const child = Object.assign(fakeTurnProcess(), { ended: 0, stopped: 0 });
      child.endInput = () => { child.ended += 1; child.exit(0); };
      child.requestStop = () => { child.stopped += 1; child.exit(null, "SIGTERM"); };
      children.push(child);
      return child;
    },
    sink: (line) => { events.push(JSON.parse(line)); },
  });
  const code = driver.run();
  const tick = async () => { for (let pass = 0; pass < 40; pass++) await Promise.resolve(); await new Promise((done) => setTimeout(done, 2)); for (let pass = 0; pass < 40; pass++) await Promise.resolve(); };
  const send = (event: unknown) => driver.handleCallerLine(JSON.stringify(event));
  /** Sends a user line and answers the handshake up to the open prompt. */
  const open = async (text = "prompt text") => {
    send({ type: "user", text }); await tick();
    const acp = new FakeAcpServer(children.at(-1)!, (line) => driver.handleHarnessLine(line), ID, { loadSession: true, sessionCapabilities: { list: {} } });
    const methods: string[] = [];
    for (let round = 0; round < 8; round++) { methods.push(...acp.serve()); await tick(); }
    return { acp, methods };
  };
  return { driver, cwd, events, children, commands, tick, send, open,
    of: (type: string) => events.filter((event) => event.type === type),
    end: async () => { driver.handleCallerEnd(); await tick(); const exit = await code; driver.dispose(); rmSync(cwd, { recursive: true, force: true }); return exit; } };
}

describe("when a cursor turn runs over ACP", () => {
  test("only when the launch asks to try the unproven carrier, at --auto low without the deny policy or --tools none", () => {
    expect(UNPROVEN_CARRIERS["session.permission-channel"].cursor).toBe("CODEMUX_TRY_UNPROVEN=1 codemux session -a cursor --auto low");
    // Without the variable a low session keeps the print mode, as before the carrier existed.
    expect(acpAskLaunch("cursor", { autonomy: "low" }, {})).toBeNull();
    expect(acpAskLaunch("cursor", { autonomy: "low" }, TRY)).toEqual({ profile: CURSOR_ACP_DRIVER_PROFILE, ask: CURSOR_ACP });
    for (const mode of [{ autonomy: "medium" as const }, { autonomy: "high" as const }, { autonomy: "read-only" as const },
      { autonomy: "low" as const, denyPolicy: true }, { autonomy: "low" as const, tools: "none" as const }]) expect(acpAskLaunch("cursor", mode, TRY)).toBeNull();
    // The static table stays false, so the parity cell stays a gap; an asking session reports what it does.
    expect(cursorSessionCapabilities().permissions).toBe(false);
    expect(CURSOR_DRIVER_PROFILE.capabilities.permissions).toBe(false);
    expect(CURSOR_ACP_DRIVER_PROFILE.capabilities.permissions).toBe(true);
    expect(CURSOR_ACP_DRIVER_PROFILE.identity).toBe("deferred");
    expect(CURSOR_ACP_DRIVER_PROFILE.copyMove).toBeUndefined();
  });

  test("the command is the ACP server after the global options, under the private home's assignments", () => {
    expect(buildCursorAcpCommand({})).toEqual(["cursor-agent", "--trust", "acp"]);
    const hermetic = buildCursorAcpCommand({ hermeticHome: "/private/home", sandboxed: true });
    expect(hermetic.slice(0, 2)).toEqual(["env", "HOME=/private/home"]);
    expect(hermetic.slice(-5)).toEqual(["cursor-agent", "--trust", "--sandbox", "disabled", "acp"]);
    expect(cursorCommandAsks(hermetic)).toBe(true);
    expect(cursorCommandAsks(["cursor-agent", "--print", "--output-format", "stream-json", "--trust"])).toBe(false);
    const turn = CURSOR_ACP_DRIVER_PROFILE.buildTurnCommand({ text: "p", sessionId: null, firstTurn: true, hermeticHome: null, autonomy: "low", sandboxed: true });
    expect(turn).toEqual(["cursor-agent", "--trust", "--sandbox", "disabled", "acp"]);
  });

  test("a read approval names its path in the title", () => {
    expect(cursorReadPath({ kind: "read", title: "Read `/w/a b.txt`" })).toBe("/w/a b.txt");
    expect(cursorReadPath({ kind: "edit", title: "Read `/w/a.txt`" })).toBeNull();
    expect(cursorReadPath({ kind: "read", title: "Unknown operation" })).toBeNull();
  });
});

describe("the cursor driver asks the caller", () => {
  test("authenticate comes before session/new; a write and a shell command ask, a read inside the working directory does not; deny picks reject-once", async () => {
    const h = rig({ model: "gpt-5" });
    const { acp, methods } = await h.open();
    expect(h.commands[0]).toEqual(["cursor-agent", "--trust", "--sandbox", "disabled", "acp"]);
    expect(methods).toEqual(["initialize", "authenticate", "session/new", "session/set_mode", "session/set_config_option", "session/prompt"]);
    expect(acp.request("authenticate")!.params).toEqual({ methodId: "cursor_login" });
    expect(acp.request("session/new")!.params).toEqual({ cwd: h.cwd, mcpServers: [] });
    expect(acp.request("session/set_mode")!.params).toEqual({ sessionId: ID, modeId: "agent" });
    expect(acp.request("session/set_config_option")!.params).toEqual({ sessionId: ID, configId: "model", value: "gpt-5" });
    // The session's identity is the one session/new minted, and the session says it asks.
    const started = h.of("session_started")[0]!;
    expect(started.session_id).toBe(ID);
    expect(started.capabilities.permissions).toBe(true);

    // A write: kind `edit`, a diff as content, no rawInput.
    const write = acp.ask({ toolCallId: "tool_1", title: "Write alpha.txt", kind: "edit", status: "pending", content: [{ type: "diff", path: "alpha.txt", oldText: null, newText: "alpha" }] }, OPTIONS);
    await h.tick();
    expect(h.of("permission_request")[0]).toMatchObject({ request_id: "permission-1", tool: "edit", options: ["allow", "deny"], input: { title: "Write alpha.txt", kind: "edit" } });
    expect(acp.answer(write)).toBeUndefined();
    h.send({ type: "permission_decision", request_id: "permission-1", decision: "allow" }); await h.tick();
    expect(acp.answer(write)!.result).toEqual(selected("allow-once"));

    // A shell command: kind `execute`, the command as the title. The caller denies.
    const shell = acp.ask({ toolCallId: "tool_2", title: "`printf alpha > alpha.txt`", kind: "execute", status: "pending" }, OPTIONS);
    await h.tick();
    expect(h.of("permission_request")[1]).toMatchObject({ request_id: "permission-2", tool: "execute", input: { title: "`printf alpha > alpha.txt`" } });
    h.send({ type: "permission_decision", request_id: "permission-2", decision: "deny" }); await h.tick();
    expect(acp.answer(shell)!.result).toEqual(selected("reject-once"));

    // A read approval inside the working directory: codemux answers, and the caller sees no request.
    const inside = acp.ask({ toolCallId: "tool_3", title: `Read \`${join(h.cwd, "README.md")}\``, kind: "read", status: "pending" }, OPTIONS);
    await h.tick();
    expect(acp.answer(inside)!.result).toEqual(selected("allow-once"));
    expect(h.of("permission_request").length).toBe(2);
    // A read outside it, a web fetch and an MCP tool ask.
    const asked: [Event, string][] = [
      [{ toolCallId: "tool_4", title: "Read `/synthetic-elsewhere/secret`", kind: "read", status: "pending" }, "read"],
      [{ toolCallId: "web_fetch_1", title: "Fetch https://example.invalid", kind: "fetch", status: "pending" }, "fetch"],
      [{ toolCallId: "tool_5", title: "playwright: browser_tabs", kind: "other", status: "pending" }, "other"],
    ];
    for (const [index, [toolCall, tool]] of asked.entries()) {
      const id = acp.ask(toolCall, OPTIONS); await h.tick();
      const request = h.of("permission_request").at(-1)!;
      expect(request.tool).toBe(tool);
      expect(request.request_id).toBe(`permission-${index + 3}`);
      h.send({ type: "permission_decision", request_id: request.request_id, decision: "deny" }); await h.tick();
      expect(acp.answer(id)!.result).toEqual(selected("reject-once"));
    }

    acp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "DONE" } });
    acp.finish("end_turn"); await h.tick();
    expect(h.of("permission_resolved").map((event) => event.resolution)).toEqual(["allow", "deny", "deny", "deny", "deny"]);
    expect(h.of("assistant_message").map((event) => event.text)).toEqual(["DONE"]);
    expect(h.of("turn_completed")[0]).toMatchObject({ finish: "end" });
    assertSessionConformance(h.events);
    expect(await h.end()).toBe(0);
  });

  test("a later turn and a resumed session reopen the session with session/load, after authenticate", async () => {
    const h = rig();
    const first = await h.open();
    first.acp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ONE" } });
    first.acp.finish("end_turn"); await h.tick();
    const second = await h.open("again");
    expect(second.methods).toEqual(["initialize", "authenticate", "session/load", "session/set_mode", "session/prompt"]);
    expect(second.acp.request("session/load")!.params).toEqual({ cwd: h.cwd, mcpServers: [], sessionId: ID });
    second.acp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "TWO" } });
    second.acp.finish("end_turn"); await h.tick();
    expect(h.of("assistant_message").map((event) => event.text)).toEqual(["ONE", "TWO"]);
    expect(await h.end()).toBe(0);

    const resumed = rig({ resumeSessionId: ID });
    const { methods } = await resumed.open();
    expect(methods.slice(0, 3)).toEqual(["initialize", "authenticate", "session/load"]);
    expect(resumed.of("session_started")[0]!.session_id).toBe(ID);
    await resumed.end();
  });

  test("a server that refuses the login fails the first turn with its reason, and no session is opened", async () => {
    const h = rig();
    h.send({ type: "user", text: "p" }); await h.tick();
    const child = h.children[0]!;
    const frames = () => child.wrote.join("").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Event);
    const reply = (frame: Event) => h.driver.handleHarnessLine(JSON.stringify({ jsonrpc: "2.0", ...frame }));
    reply({ id: frames().find((frame) => frame.method === "initialize")!.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }); await h.tick();
    reply({ id: frames().find((frame) => frame.method === "authenticate")!.id, error: { code: -32000, message: "Authentication required" } }); await h.tick();
    expect(frames().some((frame) => frame.method === "session/new")).toBe(false);
    const done = h.of("turn_completed")[0]!;
    expect(done.finish).toBe("failed");
    expect(done.reason).toContain("Cursor ACP authenticate failed: Authentication required");
    // A first turn that named no session leaves nothing to record: the session ends, as on every deferred identity.
    expect(h.of("session_ended")[0]).toMatchObject({ resumable: false });
    await h.end();
  });
});
