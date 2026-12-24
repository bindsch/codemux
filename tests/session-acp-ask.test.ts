// The permission channel of Goose and OpenHands sessions
// (src/session/acp-ask-driver.ts): at --auto low a turn runs over the
// harness's ACP server, and each session/request_permission goes to the
// caller. The frames are the shapes of Goose 1.50.1 and OpenHands CLI
// 1.16.0, recorded live on 2026-12-24 (scratch/parity/review26/perm/evidence).
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunContext } from "../src/adapters/base.js";
import { AcpAskSessionDriver, acpAskLaunch, prepareOpenhandsAcpSettings } from "../src/session/acp-ask-launch.js";
import { acpAsks } from "../src/session/acp-ask-mode.js";
import { GOOSE_DRIVER_PROFILE } from "../src/session/goose-driver.js";
import { gooseTurnUsage, readGooseStoreUsage } from "../src/session/goose-acp.js";
import { gooseCommandAsks, gooseSessionCapabilities } from "../src/session/goose-session.js";
import { openhandsAgentWithLlm, openhandsEnvLlm } from "../src/session/openhands-acp-settings.js";
import { buildOpenhandsAcpCommand, openhandsCommandAsks, openhandsSessionCapabilities } from "../src/session/openhands-session.js";
import { tallyMeter } from "../src/session/meter-tally.js";
import type { SessionMeterEvents } from "../src/session/meter.js";
import type { TurnAgentDriverOptions } from "../src/session/turn-driver-types.js";
import type { AutonomyLevel } from "../src/types.js";
import { FakeAcpServer } from "./helpers/fake-acp-server.js";
import { assertSessionConformance } from "./helpers/session-conformance.js";
import { fakeTurnProcess, type FakeTurnProcess } from "./helpers/session-turn-engine.js";

type Event = Record<string, any>;
const GOOSE_ID = "20261224_22", OPENHANDS_ID = "a0261607-4726-405f-9196-dda82b9b3ec9";
const USAGE = (total: number) => ({ input_tokens: total - 3, output_tokens: 3, cached_input_tokens: 0, total_tokens: total, cost_usd: null });

function rig(agent: "goose" | "openhands", options: Partial<TurnAgentDriverOptions> & { permissionTimeoutMs?: number; metered?: number; staysAfterEof?: boolean } = {}) {
  const asking = acpAskLaunch(agent, { autonomy: options.autonomy ?? "low" })!;
  const events: Event[] = [], children: (FakeTurnProcess & { ended: number; stopped: number })[] = [], commands: string[][] = [];
  const metered: number | undefined = options.metered;
  let takes = 0;
  const driver = new AcpAskSessionDriver({
    autonomy: "low", model: "synthetic", cwd: tmpdir(), hermetic: false, sandboxed: false, sandboxTrust: "standard", sandboxNoNet: false,
    sandboxScrubEnv: false, passEnv: [], authorPrefix: false, sessionTimeoutMs: null, registryPath: null, providerBaseUrl: null, privateHome: null,
    final: false, resumeSessionId: null, harnessHome: join(tmpdir(), "codemux-acp-ask-none"), ...options, profile: asking.profile, ask: asking.ask,
    // The first take is the turn's start, which clears what an earlier turn left; the second is the turn's sum.
    meterTally: metered === undefined ? null : { streams: { usage: true, deltas: false }, take: () => (++takes === 2 ? USAGE(metered!) : null) },
    spawnTurn: async (build) => {
      commands.push(build({}));
      const child = Object.assign(fakeTurnProcess(), { ended: 0, stopped: 0 });
      child.endInput = () => { child.ended += 1; if (options.staysAfterEof !== true) child.exit(0); };
      child.requestStop = () => { child.stopped += 1; child.exit(null, "SIGTERM"); };
      children.push(child);
      return child;
    },
    sink: (line) => { events.push(JSON.parse(line)); },
  });
  const code = driver.run();
  const tick = async () => { for (let pass = 0; pass < 40; pass++) await Promise.resolve(); await new Promise((done) => setTimeout(done, 2)); for (let pass = 0; pass < 40; pass++) await Promise.resolve(); };
  const send = (event: unknown) => driver.handleCallerLine(JSON.stringify(event));
  const server = (id: string, capabilities: Event = {}) => new FakeAcpServer(children.at(-1)!, (text) => driver.handleHarnessLine(text), id, capabilities);
  /** Sends the user line and answers the handshake up to the open prompt. */
  const open = async (id: string, capabilities: Event = {}) => {
    send({ type: "user", text: "prompt text" }); await tick();
    const acp = server(id, capabilities);
    const methods: string[] = [];
    for (let round = 0; round < 6; round++) { methods.push(...acp.serve()); await tick(); }
    return { acp, methods };
  };
  return { driver, events, children, commands, code, tick, send, open,
    of: (type: string) => events.filter((event) => event.type === type),
    end: async () => { driver.handleCallerEnd(); await tick(); const exit = await code; driver.dispose(); return exit; } };
}

describe("when a turn runs over ACP", () => {
  test("every low session without the deny policy or --tools none, a session with the Playwright server too", () => {
    expect(acpAsks({ autonomy: "low" })).toBe(true);
    for (const autonomy of ["read-only", "medium", "high"] as AutonomyLevel[]) expect(acpAsks({ autonomy })).toBe(false);
    expect(acpAsks({ autonomy: "low", denyPolicy: true })).toBe(false);
    expect(acpAsks({ autonomy: "low", tools: "none" })).toBe(false);
    // --enable-playwright-mcp no longer keeps the print mode (session.permission-channel.every-low-session).
    expect(acpAskLaunch("goose", { autonomy: "low" })!.ask.mcpServers!({ playwrightMcp: false, autonomy: "low", cwd: tmpdir() } as never)).toEqual([]);
    for (const agent of ["goose", "openhands"] as const) expect(acpAskLaunch(agent, { autonomy: "medium" })).toBeNull();
    expect(acpAskLaunch("droid", { autonomy: "low" })).toBeNull();
    expect(gooseSessionCapabilities().permissions && openhandsSessionCapabilities().permissions).toBe(true);
  });

  test("goose: the command is the ACP server under the private home's assignments; every other turn is `goose run`", () => {
    const command = (autonomy: AutonomyLevel, extra: Record<string, unknown> = {}) =>
      GOOSE_DRIVER_PROFILE.buildTurnCommand({ text: "p", sessionId: null, firstTurn: true, hermeticHome: null, autonomy, ...extra });
    expect(command("low")).toEqual(["goose", "acp"]);
    const hermetic = command("low", { hermeticHome: "/private/home" });
    expect(hermetic.slice(-2)).toEqual(["goose", "acp"]);
    expect(hermetic).toContain("GOOSE_PATH_ROOT=/private/home");
    expect(gooseCommandAsks(hermetic)).toBe(true);
    expect(command("low", { playwrightMcp: true, sandboxed: true })).toEqual(["goose", "acp"]);
    for (const other of [command("medium"), command("low", { tools: "none" }), command("low", { denyPolicy: true })]) {
      expect(gooseCommandAsks(other)).toBe(false);
      expect(other).toContain("run");
    }
  });

  test("openhands: the ACP server takes the home assignments of a headless turn, and no task file", () => {
    expect(buildOpenhandsAcpCommand({})).toEqual(["env", "OPENHANDS_SUPPRESS_BANNER=1", "openhands", "acp"]);
    const hermetic = buildOpenhandsAcpCommand({ hermeticHome: "/h", overrideWithEnv: true });
    expect(hermetic).toEqual(["env", "HOME=/h", "OPENHANDS_PERSISTENCE_DIR=/h/.openhands", "OPENHANDS_CONVERSATIONS_DIR=/h/.openhands/conversations",
      "OPENHANDS_SUPPRESS_BANNER=1", "openhands", "acp", "--override-with-envs"]);
    expect(openhandsCommandAsks(hermetic)).toBe(true);
    expect(openhandsCommandAsks(["openhands", "--headless", "--json", "--file", "acp"])).toBe(false);
  });
});

describe("the goose driver asks the caller", () => {
  test("allow and deny answer with the request's own options; the turn ends with the prompt's result and the meter's usage", async () => {
    const h = rig("goose", { metered: 16 });
    const { acp, methods } = await h.open(GOOSE_ID);
    expect(h.commands[0]).toEqual(["goose", "acp"]);
    expect(methods).toEqual(["initialize", "session/new", "session/set_mode", "session/prompt"]);
    expect(acp.request("session/set_mode")!.params).toEqual({ sessionId: GOOSE_ID, modeId: "approve" });
    expect(acp.request("session/prompt")!.params.prompt).toEqual([{ type: "text", text: "prompt text" }]);
    expect(h.of("session_started")[0]!.session_id).toEndWith(`--${GOOSE_ID}`);
    acp.update({ sessionUpdate: "tool_call", toolCallId: "call-1", title: "write · alpha.txt", rawInput: { path: "alpha.txt" }, _meta: { goose: { toolCall: { toolName: "write", extensionName: "developer" } } } });
    const options = ["allow_always", "allow_once", "reject_once", "reject_always"].map((kind) => ({ optionId: kind, name: kind, kind }));
    const first = acp.ask({ toolCallId: "call-1", kind: "other", status: "pending", title: "write · alpha.txt", rawInput: { path: "alpha.txt" } }, options);
    await h.tick();
    const request = h.of("permission_request")[0]!;
    // Goose's request names every call `other`: the tool's name comes from the call's announcement.
    expect(request).toMatchObject({ request_id: "permission-1", tool: "write", options: ["allow", "deny"], input: { toolCallId: "call-1", rawInput: { path: "alpha.txt" } } });
    expect(JSON.parse(request.raw).method).toBe("session/request_permission");
    expect(acp.answer(first)).toBeUndefined();
    h.send({ type: "permission_decision", request_id: "permission-1", decision: "allow" }); await h.tick();
    expect(acp.answer(first)!.result).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });
    acp.update({ sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed", content: [{ type: "content", content: { type: "text", text: "Created alpha.txt" } }] });
    const second = acp.ask({ toolCallId: "call-2", kind: "other", title: "shell" }, options); await h.tick();
    h.send({ type: "permission_decision", request_id: "permission-2", decision: "deny", message: "no" });
    h.send({ type: "permission_response", request_id: "permission-2", decision: "deny" }); await h.tick();
    expect(h.of("input_rejected").map((event) => event.reason)).toEqual(["unsupported"]);
    expect(acp.answer(second)!.result).toEqual({ outcome: { outcome: "selected", optionId: "reject_once" } });
    acp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "DO" } });
    acp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "NE" } });
    expect(h.children[0]!.ended).toBe(0);
    acp.finish("end_turn", { usage: { totalTokens: 8 } }); await h.tick();
    expect(h.children[0]!.ended).toBe(1);
    expect(h.of("permission_resolved").map((event) => event.resolution)).toEqual(["allow", "deny"]);
    expect(h.of("tool_call").map((event) => [event.call_id, event.name])).toEqual([["call-1", "write · alpha.txt"]]);
    expect(h.of("tool_result")[0]).toMatchObject({ call_id: "call-1", is_error: false });
    // Goose is listed for the meter's deltas: the chunks are the answer, never a second delta source.
    expect(h.of("assistant_delta")).toEqual([]);
    expect(h.of("assistant_message").map((event) => event.text)).toEqual(["DONE"]);
    expect(h.of("turn_completed")[0]).toMatchObject({ finish: "end", usage: USAGE(16) });
    assertSessionConformance(h.events);
    expect(await h.end()).toBe(0);
  });

  test("a later turn reopens the session by its native id; a failed dialogue fails the turn and keeps the session", async () => {
    const h = rig("goose", { resumeSessionId: `goose-11111111-1111-4111-8111-111111111111--${GOOSE_ID}` });
    const { acp, methods } = await h.open(GOOSE_ID);
    expect(methods).toEqual(["initialize", "session/load", "session/set_mode", "session/prompt"]);
    expect(acp.request("session/load")!.params.sessionId).toBe(GOOSE_ID);
    h.driver.handleHarnessLine(JSON.stringify({ jsonrpc: "2.0", id: acp.request("session/prompt")!.id, error: { code: -32603, message: "No provider configured" } }));
    await h.tick();
    expect(h.of("turn_completed")[0]).toMatchObject({ finish: "failed", reason: "Goose ACP session/prompt failed: No provider configured" });
    expect(h.of("session_ended")).toEqual([]);
    expect(await h.end()).toBe(0);
  });

  test("the timeout denies, and an interrupt supersedes and completes the turn as interrupted", async () => {
    const h = rig("goose", { permissionTimeoutMs: 20 });
    const { acp } = await h.open(GOOSE_ID);
    const asked = acp.ask({ toolCallId: "call-1", kind: "other", title: "shell" });
    await new Promise((done) => setTimeout(done, 60)); await h.tick();
    expect(h.of("permission_resolved")[0]).toMatchObject({ resolution: "timeout" });
    expect(acp.answer(asked)!.result.outcome).toEqual({ outcome: "selected", optionId: "no" });
    acp.ask({ toolCallId: "call-2", kind: "other", title: "shell" }); await h.tick();
    h.send({ type: "interrupt" }); await h.tick();
    expect(h.of("permission_resolved").map((event) => event.resolution)).toEqual(["timeout", "superseded"]);
    expect(h.of("turn_completed")[0]).toMatchObject({ finish: "interrupted" });
    await h.end();
  });

  test("when the session ends, a pending request is superseded and answered with the reject option", async () => {
    const h = rig("goose");
    const { acp } = await h.open(GOOSE_ID);
    const first = acp.ask({ toolCallId: "call-1", kind: "other", title: "shell" }); await h.tick();
    h.driver.handleCallerEnd(); await h.tick();
    expect(h.of("permission_resolved").map((event) => event.resolution)).toEqual(["superseded"]);
    expect(acp.answer(first)!.result.outcome).toEqual({ outcome: "selected", optionId: "no" });
    await h.end();
  });

  test("usage on goose's own login is the difference of its session store's counts", () => {
    const directory = mkdtempSync(join(tmpdir(), "codemux-goose-store-"));
    try {
      mkdirSync(join(directory, "sessions"));
      const database = new Database(join(directory, "sessions", "sessions.db"));
      database.run("CREATE TABLE sessions (id TEXT PRIMARY KEY, accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER, accumulated_total_tokens INTEGER, accumulated_cache_read_tokens INTEGER, accumulated_cache_write_tokens INTEGER)");
      database.run("INSERT INTO sessions VALUES (?, 100, 20, 120, 40, 0)", [GOOSE_ID]);
      database.close();
      const after = readGooseStoreUsage(directory, GOOSE_ID)!;
      expect(after).toMatchObject({ input_tokens: 60, output_tokens: 20, cached_input_tokens: 40, total_tokens: 120 });
      expect(readGooseStoreUsage(directory, "20261224_99")).toBeNull();
      expect(readGooseStoreUsage(join(directory, "missing"), GOOSE_ID)).toBeNull();
      expect(gooseTurnUsage({ ...after, input_tokens: 50, output_tokens: 5, cached_input_tokens: 40, total_tokens: 95 }, after)).toMatchObject({ input_tokens: 10, output_tokens: 15, cached_input_tokens: 0, total_tokens: 25 });
      expect(gooseTurnUsage(null, after).total_tokens).toBe(120);
      expect(gooseTurnUsage(after, null).total_tokens).toBeNull();
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});

describe("the openhands driver asks the caller", () => {
  test("the request names the pending action; the server is stopped after the result, and that stop is not the turn's failure", async () => {
    const conversations = mkdtempSync(join(tmpdir(), "codemux-openhands-conversations-"));
    try {
      const h = rig("openhands", { harnessHome: conversations, staysAfterEof: true });
      const { acp, methods } = await h.open(OPENHANDS_ID);
      expect(h.commands[0]).toEqual(["env", "OPENHANDS_SUPPRESS_BANNER=1", "openhands", "acp", "--override-with-envs"]);
      expect(methods).toEqual(["initialize", "session/new", "session/prompt"]);
      // A line that is no frame (a warning the CLI prints) is skipped.
      h.driver.handleHarnessLine("It will be compatible before version 2.0.0.");
      acp.update({ sessionUpdate: "tool_call", toolCallId: "call-1", kind: "execute", status: "in_progress", title: "terminal: {\"command\": \"ls\"}: $ ls", rawInput: { command: "ls", kind: "TerminalAction" } });
      const asked = acp.ask({ toolCallId: `confirmation-${OPENHANDS_ID}`, kind: "other", status: "pending", title: "Confirm Agent Actions" },
        [{ optionId: "accept", kind: "allow_once", name: "Yes, proceed" }, { optionId: "reject", kind: "reject_once", name: "Reject" }, { optionId: "always_proceed", kind: "allow_always", name: "Always" }, { optionId: "risk_based", kind: "allow_once", name: "Risk" }]);
      await h.tick();
      expect(h.of("permission_request")[0]).toMatchObject({ tool: "terminal", input: { command: "ls", kind: "TerminalAction" } });
      h.send({ type: "permission_decision", request_id: "permission-1", decision: "allow" }); await h.tick();
      expect(acp.answer(asked)!.result.outcome).toEqual({ outcome: "selected", optionId: "accept" });
      acp.update({ sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed", rawOutput: { exit_code: 0 } });
      acp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "DONE" } });
      mkdirSync(join(conversations, OPENHANDS_ID.replaceAll("-", "")));
      writeFileSync(join(conversations, OPENHANDS_ID.replaceAll("-", ""), "base_state.json"), JSON.stringify({ stats: { usage_to_metrics: { agent: { accumulated_token_usage:
        { prompt_tokens: 10, completion_tokens: 6, cache_read_tokens: 0, cache_write_tokens: 0 } } } } }));
      acp.finish(); await h.tick();
      expect([h.children[0]!.ended, h.children[0]!.stopped]).toEqual([1, 1]);
      expect(h.of("turn_completed")[0]).toMatchObject({ finish: "end", usage: { input_tokens: 10, output_tokens: 6, total_tokens: 16 } });
      expect(h.of("assistant_message").map((event) => event.text)).toEqual(["DONE"]);
      assertSessionConformance(h.events);
      expect(await h.end()).toBe(0);
    } finally { rmSync(conversations, { recursive: true, force: true }); }
  });

  test("several pending actions are named together; a server that refuses the session fails the turn with its reason", async () => {
    const h = rig("openhands", { staysAfterEof: true });
    const { acp } = await h.open(OPENHANDS_ID);
    acp.update({ sessionUpdate: "tool_call", toolCallId: "a", title: "terminal: ls", rawInput: { command: "ls" } });
    acp.update({ sessionUpdate: "tool_call", toolCallId: "b", title: "file_editor: create", rawInput: { path: "x" } });
    acp.ask({ toolCallId: "confirmation-x", kind: "other", title: "Confirm Agent Actions" }); await h.tick();
    expect(h.of("permission_request")[0]).toMatchObject({ tool: "terminal", input: { actions: [{ tool: "terminal", input: { command: "ls" } }, { tool: "file_editor", input: { path: "x" } }] } });
    acp.finish(); await h.tick();
    await h.end();

    const refused = rig("openhands", { staysAfterEof: true });
    refused.send({ type: "user", text: "prompt text" }); await refused.tick();
    const server = new FakeAcpServer(refused.children[0]!, (text) => refused.driver.handleHarnessLine(text), OPENHANDS_ID);
    server.serve(); await refused.tick();
    refused.driver.handleHarnessLine(JSON.stringify({ jsonrpc: "2.0", id: server.request("session/new")!.id, error: { code: -32000, message: "Authentication required" } }));
    await refused.tick();
    expect(refused.of("turn_completed")[0]).toMatchObject({ finish: "failed", reason: "OpenHands ACP session/new failed: Authentication required" });
    await refused.end();
  });

  test("the model and the endpoint of the turn's environment go into the settings file the ACP agent reads", () => {
    expect(openhandsEnvLlm({ LLM_MODEL: "openai/m", LLM_BASE_URL: "http://127.0.0.1:1/v1", LLM_API_KEY: "synthetic-key", OTHER: "x" }))
      .toEqual({ model: "openai/m", base_url: "http://127.0.0.1:1/v1", api_key: "synthetic-key" });
    expect(openhandsEnvLlm({})).toEqual({});
    expect(JSON.parse(openhandsAgentWithLlm(null, { model: "openai/m" }))).toEqual({ llm: { usage_id: "agent", model: "openai/m" } });
    const merged = JSON.parse(openhandsAgentWithLlm({ llm: { model: "old", api_key: "stored", reasoning_effort: "high" }, condenser: { llm: { model: "old" } }, tools: [] }, { model: "new", api_key: "synthetic-key" }));
    expect(merged).toEqual({ llm: { usage_id: "agent", model: "new", api_key: "synthetic-key", reasoning_effort: "high" }, condenser: { llm: { model: "new", api_key: "synthetic-key" } }, tools: [] });

    const home = mkdtempSync(join(tmpdir(), "codemux-openhands-acp-home-"));
    try {
      mkdirSync(join(home, ".openhands"), { mode: 0o700 });
      const extras = {};
      prepareOpenhandsAcpSettings({ prepared: {}, extras, env: { LLM_MODEL: "openai/m", LLM_API_KEY: "synthetic-key" }, privateHome: home, callerHome: null });
      expect(JSON.parse(readFileSync(join(home, ".openhands", "agent_settings.json"), "utf8")).llm).toEqual({ usage_id: "agent", model: "openai/m", api_key: "synthetic-key" });
      expect(extras).toEqual({});
      // Nothing named: the stored agent is the ACP agent's own to read.
      const untouched = {};
      prepareOpenhandsAcpSettings({ prepared: {}, extras: untouched, env: {}, privateHome: null, callerHome: null });
      expect(untouched).toEqual({});
      // A caller-owned home: a private persistence directory beside it, removed with the turn's context.
      const prepared: RunContext = {}, own: { openhandsPersistenceDir?: string } = {};
      prepareOpenhandsAcpSettings({ prepared, extras: own, env: { LLM_MODEL: "openai/m", LLM_BASE_URL: "http://127.0.0.1:1/v1", LLM_API_KEY: "synthetic-key" }, privateHome: null, callerHome: home });
      expect(own.openhandsPersistenceDir).toBe(prepared.openhandsPlainPersistence!.dir);
      expect(own.openhandsPersistenceDir!.startsWith(join(home, ".openhands", ".codemux-run"))).toBe(true);
      expect(JSON.parse(readFileSync(join(own.openhandsPersistenceDir!, "agent_settings.json"), "utf8")).llm.base_url).toBe("http://127.0.0.1:1/v1");
      prepared.openhandsPlainPersistence!.finalize();
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

describe("a goose session with --enable-playwright-mcp", () => {
  test("the server goes in as mcpServers of session/new and of session/load: its command is the tool filter in front of the binary", async () => {
    const bin = mkdtempSync(join(tmpdir(), "codemux-goose-acp-pw-"));
    const binary = join(bin, "playwright-mcp");
    writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const saved = process.env.PATH;
    process.env.PATH = bin;
    try {
      // The server's binary may not sit inside the working directory.
      const h = rig("goose", { playwrightMcp: true, cwd: mkdtempSync(join(bin, "..", "codemux-goose-acp-cwd-")) });
      const { acp } = await h.open(GOOSE_ID);
      expect(h.commands[0]).toEqual(["goose", "acp"]);
      const servers = acp.request("session/new")!.params.mcpServers as { name: string; command: string; args: string[]; env: unknown[] }[];
      expect(servers.map((server) => [server.name, server.env])).toEqual([["playwright", []]]);
      // Below medium the command is codemux's tool filter, with the server's binary as its last word.
      expect([servers[0]!.command, ...servers[0]!.args].at(-1)).toBe(realpathSync(binary));
      expect([servers[0]!.command, ...servers[0]!.args].length).toBeGreaterThan(1);
      // An MCP tool call is asked about like every other call.
      acp.update({ sessionUpdate: "tool_call", toolCallId: "call-1", title: "browser_tabs", rawInput: { action: "list" }, _meta: { goose: { toolCall: { toolName: "browser_tabs", extensionName: "playwright" } } } });
      const asked = acp.ask({ toolCallId: "call-1", kind: "other", title: "browser_tabs", rawInput: { action: "list" } }, ["allow_once", "reject_once"].map((kind) => ({ optionId: kind, name: kind, kind })));
      await h.tick();
      expect(h.of("permission_request").map((event) => event.tool)).toEqual(["browser_tabs"]);
      h.send({ type: "permission_decision", request_id: h.of("permission_request")[0]!.request_id, decision: "allow" }); await h.tick();
      expect(acp.answer(asked)!.result).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });
      acp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "DONE" } });
      acp.finish("end_turn"); await h.tick();
      // The next turn reopens the session, and the server is named again.
      h.send({ type: "user", text: "again" }); await h.tick();
      const second = new FakeAcpServer(h.children.at(-1)!, (text) => h.driver.handleHarnessLine(text), GOOSE_ID, {});
      for (let round = 0; round < 6; round++) { second.serve(); await h.tick(); }
      expect((second.request("session/load")!.params.mcpServers as { name: string }[]).map((server) => server.name)).toEqual(["playwright"]);
      second.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "DONE" } });
      second.finish("end_turn"); await h.tick();
      expect(await h.end()).toBe(0);
    } finally { process.env.PATH = saved; rmSync(bin, { recursive: true, force: true }); }
  });
});

describe("the asking rule: a read inside the working directory is answered by codemux", () => {
  const options = ["allow_once", "reject_once"].map((kind) => ({ optionId: kind, name: kind, kind }));

  test("goose: `tree` inside the working directory gets the allow option and no permission_request; outside it the caller is asked", async () => {
    const h = rig("goose");
    const { acp } = await h.open(GOOSE_ID);
    const tree = (id: string, path: string) => {
      acp.update({ sessionUpdate: "tool_call", toolCallId: id, title: `tree · ${path}`, rawInput: { path }, _meta: { goose: { toolCall: { toolName: "tree", extensionName: "developer" } } } });
      return acp.ask({ toolCallId: id, kind: "other", status: "pending", title: `tree · ${path}`, rawInput: { path } }, options);
    };
    const inside = tree("call-1", tmpdir()); await h.tick();
    expect(acp.answer(inside)!.result).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });
    expect(h.of("permission_request")).toEqual([]);
    const outside = tree("call-2", "/synthetic-elsewhere"); await h.tick();
    expect(h.of("permission_request").map((event) => event.tool)).toEqual(["tree"]);
    h.send({ type: "permission_decision", request_id: h.of("permission_request")[0]!.request_id, decision: "deny" }); await h.tick();
    expect(acp.answer(outside)!.result).toEqual({ outcome: { outcome: "selected", optionId: "reject_once" } });
    acp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "DONE" } });
    acp.finish("end_turn"); await h.tick();
    assertSessionConformance(h.events);
    expect(await h.end()).toBe(0);
  });

  test("openhands: a request whose one pending action is a view inside the working directory is answered; a create asks", async () => {
    const h = rig("openhands");
    const { acp } = await h.open(OPENHANDS_ID);
    const confirm = { toolCallId: `confirmation-${OPENHANDS_ID}`, kind: "other", title: "Confirm Agent Actions" };
    const choices = ["accept", "reject"].map((optionId, index) => ({ optionId, name: optionId, kind: index === 0 ? "allow_once" : "reject_once" }));
    acp.update({ sessionUpdate: "tool_call", toolCallId: "call-1", kind: "read", title: "file_editor: view", rawInput: { command: "view", path: join(tmpdir(), "README.md") } });
    const view = acp.ask(confirm, choices); await h.tick();
    expect(acp.answer(view)!.result).toEqual({ outcome: { outcome: "selected", optionId: "accept" } });
    expect(h.of("permission_request")).toEqual([]);
    acp.update({ sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed", content: [] });
    acp.update({ sessionUpdate: "tool_call", toolCallId: "call-2", kind: "edit", title: "file_editor: create", rawInput: { command: "create", path: join(tmpdir(), "alpha.txt") } });
    const create = acp.ask(confirm, choices); await h.tick();
    expect(h.of("permission_request").map((event) => event.tool)).toEqual(["file_editor"]);
    h.send({ type: "permission_decision", request_id: h.of("permission_request")[0]!.request_id, decision: "allow" }); await h.tick();
    expect(acp.answer(create)!.result).toEqual({ outcome: { outcome: "selected", optionId: "accept" } });
    acp.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "DONE" } });
    acp.finish("end_turn"); await h.tick();
    assertSessionConformance(h.events);
    expect(await h.end()).toBe(0);
  });
});

test("the meter tally passes every event on and keeps the sum since the last take", () => {
  let sink: SessionMeterEvents | null = null;
  const seen: unknown[] = [];
  const tally = tallyMeter({ streams: { usage: true, deltas: true }, attach: (events) => { sink = events; } })!;
  tally.attach!({ usage: (usage) => seen.push(usage.total_tokens), delta: (text) => seen.push(text) });
  sink!.usage(USAGE(8)); sink!.delta("x"); sink!.usage(USAGE(10));
  expect(seen).toEqual([8, "x", 10]);
  expect(tally.take()).toMatchObject({ input_tokens: 12, output_tokens: 6, total_tokens: 18 });
  expect(tally.take()).toBeNull();
  expect(tallyMeter(null)).toBeNull();
  expect(tallyMeter({ streams: { usage: false, deltas: true }, attach: () => {} })).toBeNull();
});
