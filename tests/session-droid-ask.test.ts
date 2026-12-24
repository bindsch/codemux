// The permission channel of a droid session (src/session/droid-ask-driver.ts):
// at --auto low a turn runs on Droid's JSON-RPC wire, and each
// droid.request_permission goes to the caller. The frames are the shapes of
// Droid 0.221.0, recorded live on 2026-12-24
// (scratch/parity/review26/perm2/evidence, droid-*.raw.jsonl).
import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { DROID_ASK_AUTONOMY, DroidStreamRenderer, droidAskPlan, droidCommandAsks, droidCompletionUsage, droidPermissionResponse, parseDroidRpcLine } from "../src/session/droid-ask.js";
import { DroidAskSessionDriver, droidAsks } from "../src/session/droid-ask-driver.js";
import { createDroidDriverProfile } from "../src/session/droid-driver.js";
import { buildDroidSessionCommand, droidSessionCapabilities, parseDroidSessionTurn } from "../src/session/droid-session.js";
import type { TurnAgentDriverOptions } from "../src/session/turn-driver-types.js";
import { assertSessionConformance } from "./helpers/session-conformance.js";
import { fakeTurnProcess, type FakeTurnProcess } from "./helpers/session-turn-engine.js";

const ID = "b26bc2e3-e391-4b56-9821-6a8e50308a56";
type Event = Record<string, any>;
const WIRE = { jsonrpc: "2.0", factoryApiVersion: "1.0.0", factoryProtocolVersion: "1.214.0" };
const note = (notification: Event) => ({ ...WIRE, type: "notification", method: "droid.session_notification", params: { sessionId: ID, notification } });
const USAGE = { inputTokens: 10, outputTokens: 6, cacheCreationTokens: 0, cacheReadTokens: 0, thinkingTokens: 0, factoryCredits: 0 };

function rig(options: Partial<TurnAgentDriverOptions> & { permissionTimeoutMs?: number; permissionPolicy?: "default" | "deny"; stays?: boolean } = {}) {
  const events: Event[] = [], children: (FakeTurnProcess & { ended: number; stopped: number })[] = [], commands: string[][] = [];
  const driver = new DroidAskSessionDriver({
    autonomy: "low", model: "synthetic", cwd: tmpdir(), hermetic: false, sandboxed: false, sandboxTrust: "standard", sandboxNoNet: false,
    sandboxScrubEnv: false, passEnv: [], authorPrefix: false, sessionTimeoutMs: null, registryPath: null, providerBaseUrl: null, privateHome: null,
    final: false, profile: createDroidDriverProfile(), resumeSessionId: null, harnessHome: "/synthetic/droid-home", ...options,
    spawnTurn: async (build) => {
      commands.push(build({ model: "synthetic", ...(options.permissionPolicy === "deny" ? { denyPolicy: true } : {}) } as never));
      const child = Object.assign(fakeTurnProcess(), { ended: 0, stopped: 0 });
      child.endInput = () => { child.ended += 1; if (options.stays !== true) child.exit(0); };
      child.requestStop = () => { child.stopped += 1; child.exit(null, "SIGTERM"); };
      children.push(child);
      return child;
    },
    sink: (line) => { events.push(JSON.parse(line)); },
  });
  const code = driver.run();
  const tick = async () => { for (let pass = 0; pass < 40; pass++) await Promise.resolve(); };
  const line = (frame: unknown) => driver.handleHarnessLine(JSON.stringify(frame));
  const send = (event: unknown) => driver.handleCallerLine(JSON.stringify(event));
  const wrote = () => children.at(-1)!.wrote.flatMap((chunk) => chunk.split("\n").filter(Boolean).map((text) => JSON.parse(text) as Event));
  const answer = (index: number, result: Event) => line({ ...WIRE, type: "response", id: wrote()[index]!.id, result });
  /** Sends the user line and answers the two opening requests. */
  const open = async (text = "prompt text") => {
    send({ type: "user", text }); await tick();
    answer(0, { sessionId: ID, session: { messages: [] } }); await tick();
    answer(1, {}); await tick();
  };
  const ask = (id: string, uses: { name: string; input: Event; confirmationType: string }[]) => line({ ...WIRE, type: "request", method: "droid.request_permission", id,
    params: { toolUses: uses.map((use, index) => ({ toolUse: { type: "tool_use", id: `call-${index}`, name: use.name, input: use.input }, confirmationType: use.confirmationType, details: {} })),
      options: [{ label: "Yes, allow", value: "proceed_once" }, { label: "Yes, and always allow", value: "proceed_always" }, { label: "No, cancel", value: "cancel" }] } });
  const finish = async (text: string | null) => {
    if (text !== null) line(note({ type: "create_message", message: { id: "m2", role: "assistant", content: [{ type: "text", text }] } }));
    line(note({ type: "agent_turn_completed", reason: "completed", turnId: "t", tokenUsage: USAGE }));
    await tick();
  };
  return { driver, events, children, commands, code, tick, line, send, wrote, open, ask, finish,
    of: (type: string) => events.filter((event) => event.type === type),
    end: async () => { driver.handleCallerEnd(); await tick(); const exit = await code; driver.dispose(); return exit; } };
}

describe("the JSON-RPC form of a turn's command", () => {
  test("only a low turn with tools and without the deny policy asks", () => {
    expect(droidAsks({ autonomy: "low" })).toBe(true);
    for (const autonomy of ["read-only", "medium", "high"]) expect(droidAsks({ autonomy })).toBe(false);
    expect(droidAsks({ autonomy: "low", denyPolicy: true })).toBe(false);
    expect(droidAsks({ autonomy: "low", tools: "none" })).toBe(false);
    expect(droidSessionCapabilities().permissions).toBe(true);
  });

  test("the format flags change, the session flags leave the command, and model and effort go into the plan", () => {
    const print = buildDroidSessionCommand({ model: "gpt-5.6", providerModelId: "custom:codemux:m-0", autonomy: "low", effort: "high", settingsPath: "/s/settings.json",
      hermeticEnvAssignments: ["HOME=/private"], resumeSessionId: ID, fork: true, resumeCwd: "/work" });
    const plan = droidAskPlan(print)!;
    expect(plan.argv).toEqual(["env", "HOME=/private", "droid", "--settings", "/s/settings.json", "exec", "-m", "custom:codemux:m-0",
      "--input-format", "stream-jsonrpc", "--output-format", "stream-jsonrpc", "--auto", "low", "--reasoning-effort", plan.reasoningEffort!]);
    expect(plan).toMatchObject({ resumeId: ID, modelId: "custom:codemux:m-0" });
    expect(droidCommandAsks(plan.argv)).toBe(true);
    expect(droidCommandAsks(print)).toBe(false);
    const fresh = droidAskPlan(buildDroidSessionCommand({ autonomy: "low" }))!;
    expect(fresh.argv).toEqual(["droid", "exec", "--input-format", "stream-jsonrpc", "--output-format", "stream-jsonrpc", "--auto", "low"]);
    expect(fresh.resumeId).toBeUndefined();
    expect(droidAskPlan(["droid", "exec", "--output-format", "json"])).toBeNull();
  });

  test("the wire's lines: responses, the permission request, notifications, and what is no frame", () => {
    expect(parseDroidRpcLine("Droid banner")).toBeNull();
    expect(parseDroidRpcLine(JSON.stringify({ type: "completion" }))).toBeNull();
    expect(parseDroidRpcLine(JSON.stringify({ ...WIRE, type: "response", id: "codemux-1", result: { sessionId: ID } }))).toEqual({ kind: "response", id: "codemux-1", result: { sessionId: ID }, error: null });
    expect(parseDroidRpcLine(JSON.stringify({ ...WIRE, type: "response", id: "codemux-1", error: { code: -32000, message: "no such session" } }))).toMatchObject({ kind: "response", error: "no such session" });
    expect(parseDroidRpcLine(JSON.stringify({ ...WIRE, type: "request", method: "droid.request_permission", id: "r1",
      params: { toolUses: [{ toolUse: { type: "tool_use", id: "c1", name: "Create", input: { file_path: "alpha.txt" } }, confirmationType: "create" }, { toolUse: { name: "" } }], options: [] } })))
      .toEqual({ kind: "ask", id: "r1", toolUses: [{ id: "c1", name: "Create", input: { file_path: "alpha.txt" }, confirmationType: "create" }] });
    expect(parseDroidRpcLine(JSON.stringify(note({ type: "droid_working_state_changed", newState: "thinking" })))).toMatchObject({ kind: "notification" });
    expect(parseDroidRpcLine(JSON.stringify({ ...WIRE, type: "request", method: "droid.other", id: "x" }))).toEqual({ kind: "other" });
    expect(JSON.parse(droidPermissionResponse("r1", "allow"))).toMatchObject({ type: "response", id: "r1", result: { selectedOption: "proceed_once" } });
    expect(JSON.parse(droidPermissionResponse("r1", "deny")).result).toEqual({ selectedOption: "cancel" });
    expect(droidCompletionUsage(USAGE)).toEqual({ input_tokens: 10, output_tokens: 6, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, thinking_tokens: 0 });
    expect(droidCompletionUsage(null)).toEqual({});
  });

  test("a rendered turn reads as a stream-json turn: the answer, the usage and the session id", () => {
    const renderer = new DroidStreamRenderer(ID);
    const lines = [renderer.init("/work")];
    const use = { type: "tool_use", id: "c1", name: "Create", input: { file_path: "alpha.txt", content: "alpha" } };
    for (const notification of [
      { type: "tool_call", toolUse: { ...use, input: {} } },
      { type: "create_message", message: { id: "u", role: "user", content: [{ type: "text", text: "prompt" }] } },
      { type: "create_message", message: { id: "m1", role: "assistant", content: [use] } },
      { type: "create_message", message: { id: "m1", role: "assistant", content: [use] } },
      { type: "tool_result", toolUseId: "c1", content: "{\"success\":true}", isError: false },
      { type: "create_message", message: { id: "m2", role: "assistant", content: [{ type: "text", text: "DONE" }] } },
    ]) lines.push(...renderer.render(notification).lines);
    const end = renderer.render({ type: "agent_turn_completed", reason: "completed", tokenUsage: USAGE });
    expect(end.done).toBe(true);
    lines.push(...end.lines);
    // One tool_call line per call, with the finished arguments; the user's own message is not rendered.
    expect(lines.map((line) => JSON.parse(line).type)).toEqual(["system", "tool_call", "tool_result", "message", "completion"]);
    expect(JSON.parse(lines[1]!).parameters).toEqual(use.input);
    const parsed = parseDroidSessionTurn(lines.join("\n"), { knownSessionId: ID, forked: false });
    expect(parsed).toMatchObject({ answer: "DONE", failed: false, sessionId: ID, wrongSession: false, noWire: false });
    expect(parsed.usage).toMatchObject({ input_tokens: 10, output_tokens: 6, total_tokens: 16 });
  });
});

describe("the droid driver asks the caller", () => {
  test("the session opens at the level that asks; allow answers proceed_once, and the turn ends at agent_turn_completed", async () => {
    const h = rig();
    await h.open();
    expect(droidCommandAsks(h.commands[0]!)).toBe(true);
    const [opened, prompt] = h.wrote();
    expect(opened).toMatchObject({ ...{ jsonrpc: "2.0", factoryApiVersion: "1.0.0" }, type: "request", method: "droid.initialize_session",
      params: { machineId: "codemux", cwd: tmpdir(), interactionMode: "auto", autonomyLevel: DROID_ASK_AUTONOMY, modelId: "synthetic" } });
    expect(prompt).toMatchObject({ method: "droid.add_user_message", params: { text: "prompt text" } });
    expect(typeof prompt!.params.messageId).toBe("string");
    h.ask("req-1", [{ name: "Create", input: { file_path: "alpha.txt", content: "alpha" }, confirmationType: "create" }]); await h.tick();
    expect(h.of("permission_request")[0]).toMatchObject({ tool: "Create", input: { file_path: "alpha.txt", content: "alpha" }, options: ["allow", "deny"] });
    expect(JSON.parse(h.of("permission_request")[0]!.raw).method).toBe("droid.request_permission");
    expect(h.wrote().length).toBe(2);
    h.send({ type: "permission_decision", request_id: h.of("permission_request")[0]!.request_id, decision: "allow" }); await h.tick();
    expect(h.wrote()[2]).toMatchObject({ type: "response", id: "req-1", result: { selectedOption: "proceed_once" } });
    expect(h.children[0]!.ended).toBe(0);
    await h.finish("DONE");
    expect(h.children[0]!.ended).toBe(1);
    expect(h.of("permission_resolved").map((event) => event.resolution)).toEqual(["allow"]);
    expect(h.of("turn_completed")[0]).toMatchObject({ finish: "end", usage: { input_tokens: 10, output_tokens: 6, total_tokens: 16 } });
    expect(h.of("assistant_message").map((event) => event.text)).toEqual(["DONE"]);
    expect(h.of("session_started")[0]!.capabilities.permissions).toBe(true);
    assertSessionConformance(h.events);
    expect(await h.end()).toBe(0);
  });

  test("a deny answers cancel; one request with two calls asks about each, and one deny declines the request", async () => {
    const h = rig();
    await h.open();
    h.ask("req-1", [{ name: "Edit", input: { file_path: "a" }, confirmationType: "edit" }, { name: "Execute", input: { command: "ls" }, confirmationType: "exec" }]); await h.tick();
    const [first, second] = h.of("permission_request");
    expect([first!.tool, second!.tool]).toEqual(["Edit", "Execute"]);
    h.send({ type: "permission_decision", request_id: first!.request_id, decision: "allow" }); await h.tick();
    expect(h.wrote().length).toBe(2);
    h.send({ type: "permission_decision", request_id: second!.request_id, decision: "deny" }); await h.tick();
    expect(h.wrote()[2]).toMatchObject({ id: "req-1", result: { selectedOption: "cancel" } });
    // Droid ends the turn at a canceled request without a model answer.
    await h.finish(null);
    expect(h.of("turn_completed")[0]).toMatchObject({ finish: "failed", reason: "empty answer" });
    expect(await h.end()).toBe(0);
  });

  test("a later turn reopens the session with droid.load_session and sets the level again; it answers under the id it resumed", async () => {
    const h = rig({ resumeSessionId: ID });
    h.send({ type: "user", text: "again" }); await h.tick();
    expect(h.commands[0]).not.toContain("--fork");
    expect(h.commands[0]).not.toContain("-s");
    expect(h.wrote()[0]).toMatchObject({ method: "droid.load_session", params: { sessionId: ID } });
    h.line({ ...WIRE, type: "response", id: h.wrote()[0]!.id, result: { session: { messages: [] } } }); await h.tick();
    expect(h.wrote()[1]).toMatchObject({ method: "droid.update_session_settings", params: { interactionMode: "auto", autonomyLevel: DROID_ASK_AUTONOMY } });
    h.line({ ...WIRE, type: "response", id: h.wrote()[1]!.id, result: {} }); await h.tick();
    expect(h.wrote()[2]).toMatchObject({ method: "droid.add_user_message", params: { text: "again" } });
    await h.finish("SECOND");
    expect(h.of("turn_completed")[0]).toMatchObject({ finish: "end" });
    expect(h.of("error")).toEqual([]);
    expect(await h.end()).toBe(0);
  });

  test("a session Droid cannot open fails the turn with its reason; a worker that stays after the turn is stopped, and that stop is not a failure", async () => {
    const failing = rig();
    failing.send({ type: "user", text: "prompt" }); await failing.tick();
    failing.line({ ...WIRE, type: "response", id: failing.wrote()[0]!.id, error: { code: -32000, message: "no such session" } }); await failing.tick();
    expect(failing.of("turn_completed")[0]).toMatchObject({ finish: "failed" });
    expect(failing.of("error")[0]).toMatchObject({ fatal: false, source: "harness", message: "Droid could not open the session: no such session" });
    // A first turn that names no session ends the session, as on the print wire.
    expect(await failing.end()).toBe(1);
    const staying = rig({ stays: true });
    await staying.open();
    await staying.finish("DONE");
    expect(staying.children[0]!.ended).toBe(1);
    await new Promise((done) => setTimeout(done, 3_200));
    await staying.tick();
    expect(staying.children[0]!.stopped).toBe(1);
    expect(staying.of("turn_completed")[0]).toMatchObject({ finish: "end" });
    expect(await staying.end()).toBe(0);
  });

  test("the timeout denies, an interrupt supersedes, and a deny session keeps the print wire and asks nothing", async () => {
    const timed = rig({ permissionTimeoutMs: 5 });
    await timed.open();
    timed.ask("req-1", [{ name: "Execute", input: { command: "ls" }, confirmationType: "exec" }]);
    await new Promise((done) => setTimeout(done, 30)); await timed.tick();
    expect(timed.of("permission_resolved").map((event) => event.resolution)).toEqual(["timeout"]);
    expect(timed.wrote()[2]).toMatchObject({ id: "req-1", result: { selectedOption: "cancel" } });
    await timed.finish(null);
    expect(await timed.end()).toBe(0);
    const interrupted = rig();
    await interrupted.open();
    interrupted.ask("req-2", [{ name: "Execute", input: { command: "ls" }, confirmationType: "exec" }]); await interrupted.tick();
    interrupted.send({ type: "interrupt" }); await interrupted.tick();
    expect(interrupted.of("permission_resolved").map((event) => event.resolution)).toEqual(["superseded"]);
    expect(await interrupted.end()).toBe(0);
    const denying = rig({ permissionPolicy: "deny" });
    denying.send({ type: "user", text: "prompt" }); await denying.tick();
    expect(droidCommandAsks(denying.commands[0]!)).toBe(false);
    expect(denying.commands[0]!.join(" ")).toContain("--output-format stream-json --auto low --only-tools ToolSearch");
    expect(denying.children[0]!.wrote.join("")).toBe("prompt");
    denying.children[0]!.exit(0);
    expect(await denying.end()).toBeDefined();
  });
});
