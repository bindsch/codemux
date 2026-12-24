// The permission channel of a qwen session (src/session/qwen-ask-driver.ts):
// at --auto low a turn runs on qwen's stream-json input wire, and each
// can_use_tool control request goes to the caller.
import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { QWEN_MAX_ASK_TIMEOUT_MS, QwenAskSessionDriver, parseQwenControl, qwenAskInput, qwenAskResponse, qwenCommandAsks } from "../src/session/qwen-ask-driver.js";
import { QWEN_DRIVER_PROFILE } from "../src/session/qwen-driver.js";
import { buildQwenSessionCommand, qwenSessionCapabilities } from "../src/session/qwen-session.js";
import type { TurnAgentDriverOptions } from "../src/session/turn-driver-types.js";
import type { AutonomyLevel } from "../src/types.js";
import { assertSessionConformance } from "./helpers/session-conformance.js";
import { fakeTurnProcess, type FakeTurnProcess } from "./helpers/session-turn-engine.js";

const ID = "11111111-1111-4111-8111-111111111111";
type Event = Record<string, any>;

function rig(options: Partial<TurnAgentDriverOptions> & { permissionTimeoutMs?: number } = {}) {
  const events: Event[] = [], children: (FakeTurnProcess & { ended: number })[] = [], commands: string[][] = [];
  const driver = new QwenAskSessionDriver({
    autonomy: "low", model: "synthetic", cwd: tmpdir(), hermetic: false, sandboxed: false, sandboxTrust: "standard", sandboxNoNet: false,
    sandboxScrubEnv: false, passEnv: [], authorPrefix: false, sessionTimeoutMs: null, registryPath: null, providerBaseUrl: null, privateHome: null,
    final: false, profile: QWEN_DRIVER_PROFILE, resumeSessionId: null, mintedSessionId: ID, harnessHome: "/synthetic/qwen", ...options,
    spawnTurn: async (build) => {
      commands.push(build({}));
      const child = Object.assign(fakeTurnProcess(), { ended: 0 });
      child.endInput = () => { child.ended += 1; child.exit(0); };
      child.requestStop = () => child.exit(null, "SIGTERM");
      children.push(child);
      return child;
    },
    sink: (line) => { events.push(JSON.parse(line)); },
  });
  const code = driver.run();
  const tick = async () => { for (let pass = 0; pass < 30; pass++) await Promise.resolve(); };
  const line = (event: unknown) => driver.handleHarnessLine(JSON.stringify(event));
  const send = (event: unknown) => driver.handleCallerLine(JSON.stringify(event));
  const wrote = () => children.at(-1)!.wrote.flatMap((chunk) => chunk.split("\n").filter(Boolean).map((text) => JSON.parse(text) as Event));
  const ask = (requestId: string, tool: string, input: unknown) => line({ type: "control_request", request_id: requestId,
    request: { subtype: "can_use_tool", tool_name: tool, tool_use_id: "call-1", input, permission_suggestions: null, blocked_path: null } });
  const result = async () => {
    line({ type: "assistant", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "answer" }] }, parent_tool_use_id: null, session_id: ID });
    line({ type: "result", subtype: "success", is_error: false, result: "answer", session_id: ID, usage: { input_tokens: 5, output_tokens: 2 } });
    await tick();
  };
  return { driver, events, children, commands, code, tick, line, send, wrote, ask, result,
    user: async () => { send({ type: "user", text: "prompt text" }); await tick(); },
    end: async () => { driver.handleCallerEnd(); await tick(); const exit = await code; driver.dispose(); return exit; } };
}

describe("the asking turn's wire", () => {
  test("only a low turn with tools runs on the stream-json input wire", () => {
    const command = (autonomy: AutonomyLevel, extra: Record<string, unknown> = {}) => buildQwenSessionCommand({ sessionId: ID, firstTurn: true, autonomy, ...extra } as never);
    const low = command("low");
    expect(qwenCommandAsks(low)).toBe(true);
    expect(low.join(" ")).toContain("--input-format stream-json --output-format stream-json");
    for (const other of [command("read-only"), command("medium"), command("high"), command("low", { tools: "none" }), command("low", { denyPolicy: true })]) {
      expect(qwenCommandAsks(other)).toBe(false);
      expect(other.join(" ")).toContain("--output-format json");
    }
    expect(qwenSessionCapabilities().permissions).toBe(true);
  });

  test("the input is the SDK handshake and the prompt; the harness's wait is bounded by its own maximum", () => {
    const [init, user] = qwenAskInput("do\nthis", 300_000).split("\n").filter(Boolean).map((text) => JSON.parse(text) as Event);
    expect(init).toEqual({ type: "control_request", request_id: "codemux-initialize", request: { subtype: "initialize", timeout: { canUseTool: 305_000 } } });
    expect(user).toEqual({ type: "user", message: { role: "user", content: "do\nthis" }, parent_tool_use_id: null });
    expect(JSON.parse(qwenAskInput("x", 3_600_000).split("\n")[0]!).request.timeout.canUseTool).toBe(QWEN_MAX_ASK_TIMEOUT_MS);
  });

  test("control lines: the request, other control lines, the result, and the turn's own messages", () => {
    expect(parseQwenControl(JSON.stringify({ type: "control_request", request_id: "r1", request: { subtype: "can_use_tool", tool_name: "run_shell_command", input: { command: "ls" } } })))
      .toEqual({ kind: "ask", requestId: "r1", tool: "run_shell_command", input: { command: "ls" } });
    expect(parseQwenControl(JSON.stringify({ type: "control_request", request_id: "r2", request: { subtype: "hook_callback" } }))).toEqual({ kind: "control" });
    expect(parseQwenControl(JSON.stringify({ type: "control_request", request_id: "r3", request: { subtype: "can_use_tool" } }))).toEqual({ kind: "control" });
    expect(parseQwenControl(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "codemux-initialize" } }))).toEqual({ kind: "control" });
    expect(parseQwenControl(JSON.stringify({ type: "result", subtype: "success" }))).toEqual({ kind: "result" });
    expect(parseQwenControl(JSON.stringify({ type: "assistant", message: {} }))).toBeNull();
    expect(parseQwenControl("not json")).toBeNull();
    expect(JSON.parse(qwenAskResponse("r1", "allow"))).toEqual({ type: "control_response", response: { subtype: "success", request_id: "r1", response: { behavior: "allow" } } });
    expect(JSON.parse(qwenAskResponse("r1", "deny")).response.response).toEqual({ behavior: "deny" });
  });
});

describe("the qwen driver asks the caller", () => {
  test("allow and deny answer the control request; the input closes at the result; a turn's end supersedes", async () => {
    const h = rig();
    await h.user();
    expect(qwenCommandAsks(h.commands[0]!)).toBe(true);
    expect(h.wrote().map((frame) => frame.type)).toEqual(["control_request", "user"]);
    expect(h.wrote()[1]!.message.content).toBe("prompt text");
    h.line({ type: "control_response", response: { subtype: "success", request_id: "codemux-initialize", response: {} } });
    h.ask("r1", "run_shell_command", { command: "ls" }); await h.tick();
    const request = h.events.find((event) => event.type === "permission_request")!;
    expect(request).toMatchObject({ request_id: "permission-1", tool: "run_shell_command", input: { command: "ls" }, options: ["allow", "deny"] });
    expect(JSON.parse(request.raw).request.subtype).toBe("can_use_tool");
    expect(h.wrote()).toHaveLength(2);
    h.send({ type: "permission_decision", request_id: "permission-1", decision: "allow" }); await h.tick();
    expect(h.wrote().at(-1)).toEqual({ type: "control_response", response: { subtype: "success", request_id: "r1", response: { behavior: "allow" } } });
    h.ask("r2", "write_file", { file_path: "a" }); await h.tick();
    h.send({ type: "permission_decision", request_id: "permission-2", decision: "deny", updated_input: { a: 1 } });
    h.send({ type: "permission_response", request_id: "permission-2", decision: "deny" }); await h.tick();
    expect(h.events.filter((event) => event.type === "input_rejected").map((event) => event.reason)).toEqual(["unsupported"]);
    expect(h.wrote().at(-1)!.response.response).toEqual({ behavior: "deny" });
    h.ask("r3", "run_shell_command", { command: "late" }); await h.tick();
    expect(h.children[0]!.ended).toBe(0);
    await h.result();
    expect(h.children[0]!.ended).toBe(1);
    expect(h.events.filter((event) => event.type === "permission_resolved").map((event) => event.resolution)).toEqual(["allow", "deny", "superseded"]);
    const completed = h.events.find((event) => event.type === "turn_completed")!;
    expect([completed.finish, completed.usage.input_tokens]).toEqual(["end", 5]);
    // The control lines are no part of the answer stream.
    expect(h.events.find((event) => event.type === "assistant_message")?.text).toBe("answer");
    assertSessionConformance(h.events);
    expect(await h.end()).toBe(0);
  });

  test("a read-only decision never grants, the timeout denies, and an interrupt supersedes", async () => {
    const h = rig({ permissionTimeoutMs: 20 });
    await h.user();
    h.ask("r1", "run_shell_command", {});
    await new Promise((done) => setTimeout(done, 60)); await h.tick();
    expect(h.events.find((event) => event.type === "permission_resolved")).toMatchObject({ resolution: "timeout" });
    expect(h.wrote().at(-1)!.response.response).toEqual({ behavior: "deny" });
    await h.result();
    expect(await h.end()).toBe(0);

    const stopped = rig();
    await stopped.user();
    stopped.ask("r1", "run_shell_command", {}); await stopped.tick();
    stopped.send({ type: "interrupt" }); await stopped.tick();
    expect(stopped.events.find((event) => event.type === "permission_resolved")).toMatchObject({ resolution: "superseded" });
    await stopped.end();
  });

  test("a turn outside low is the plain turn: the prompt goes in as text and control-shaped lines are the reader's", async () => {
    const h = rig({ autonomy: "medium" });
    await h.user();
    expect(qwenCommandAsks(h.commands[0]!)).toBe(false);
    expect(h.children[0]!.wrote.join("")).toBe("prompt text");
    expect(h.children[0]!.ended).toBe(1);
  });
});
