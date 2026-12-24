// The permission channel of a pi session (src/session/pi-ask.ts): an
// extension asks through pi's RPC dialog, and the driver bridges it to
// permission_request and permission_decision.
import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { PI_ASK_EXTENSION_NAME, PI_ASK_MARK, PI_UNASKED_TOOLS, parsePiUiRequest, piAskExtension, piCommandAsks, piCommandsNameAsk, piUiResponse } from "../src/session/pi-ask.js";
import { PI_DENY_REASON } from "../src/session/pi-deny.js";
import { PI_DRIVER_PROFILE } from "../src/session/pi-driver.js";
import { PiRpcSessionDriver } from "../src/session/pi-rpc-driver.js";
import { buildPiSessionCommand, piSessionAutonomyFlags, piSessionCapabilities } from "../src/session/pi-session.js";
import type { TurnAgentDriverOptions } from "../src/session/turn-driver-types.js";
import { assertSessionConformance } from "./helpers/session-conformance.js";
import { fakeTurnProcess, type FakeTurnProcess } from "./helpers/session-turn-engine.js";

const ID = "11111111-1111-4111-8111-111111111111";
const ASK_PATH = `/synthetic/pi-deny/session-x/.codemux/${PI_ASK_EXTENSION_NAME}`;
type Event = Record<string, any>;

function rig(options: Partial<TurnAgentDriverOptions> & { permissionTimeoutMs?: number; extension?: string | null } = {}) {
  const events: Event[] = [], children: FakeTurnProcess[] = [], commands: string[][] = [];
  const driver = new PiRpcSessionDriver({
    autonomy: "low", model: "synthetic", cwd: tmpdir(), hermetic: false, sandboxed: false, sandboxTrust: "standard", sandboxNoNet: false,
    sandboxScrubEnv: false, passEnv: [], authorPrefix: false, sessionTimeoutMs: null, registryPath: null, providerBaseUrl: null, privateHome: null,
    final: false, profile: PI_DRIVER_PROFILE, resumeSessionId: null, mintedSessionId: ID, harnessHome: "/synthetic/pi", ...options,
    spawnTurn: async (build) => {
      commands.push(build(options.extension === null ? {} : { denyExtensionPath: options.extension ?? ASK_PATH }));
      const child = fakeTurnProcess();
      child.endInput = () => child.exit(0);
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
  const loaded = (present = true) => {
    line({ id: "state", type: "response", command: "get_state", success: true, data: { sessionId: ID } });
    line({ id: "commands", type: "response", command: "get_commands", success: true,
      data: { commands: present ? [{ name: PI_ASK_MARK, source: "extension", path: ASK_PATH }] : [{ name: PI_ASK_MARK, source: "prompt" }] } });
  };
  const ask = (id: string, tool: string, input: unknown) => line({ type: "extension_ui_request", id, method: "confirm", title: PI_ASK_MARK, message: JSON.stringify({ tool, input }) });
  const complete = async () => {
    line({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "answer" }], stopReason: "stop", model: "pi-served",
      usage: { input: 12, output: 3, cacheRead: 2, cacheWrite: 0, totalTokens: 17, cost: { total: 0.02 } } } });
    line({ type: "agent_end" });
    line({ type: "agent_settled" });
    await tick();
  };
  return { driver, events, children, commands, code, tick, line, send, wrote, loaded, ask, complete,
    user: async () => { send({ type: "user", text: "prompt" }); await tick(); },
    end: async () => { driver.handleCallerEnd(); await tick(); const exit = await code; driver.dispose(); return exit; } };
}

describe("the ask extension", () => {
  test("runs pi's reading tools unasked and asks for every other call: edit, write, the shell, and the Playwright extension's tools", () => {
    // The unasked list is the tool list of read-only: nothing that writes, executes or reaches the network.
    expect(piSessionAutonomyFlags("read-only").at(-1)).toBe(PI_UNASKED_TOOLS.join(","));
    const calls: { title: string; message: string }[] = [];
    const load = (source: string) => {
      let handler: (event: unknown, ctx: unknown) => Promise<unknown> = async () => undefined;
      const names: string[] = [];
      const factory = new Function(`${source.replace("export default function", "return function")}`)() as (pi: unknown) => void;
      factory({ registerCommand: (name: string) => { names.push(name); }, on: (_event: string, fn: typeof handler) => { handler = fn; } });
      return { names, call: (toolName: string, answer: boolean | Error) => handler({ toolName, input: { x: 1 } },
        { ui: { confirm: async (title: string, message: string) => { calls.push({ title, message }); if (answer instanceof Error) throw answer; return answer; } } }) };
    };
    const plain = load(piAskExtension());
    expect(plain.names).toEqual([PI_ASK_MARK]);
    return (async () => {
      for (const tool of PI_UNASKED_TOOLS) expect(await plain.call(tool, false)).toBeUndefined();
      expect(calls).toEqual([]);
      expect(await plain.call("bash", true)).toBeUndefined();
      expect(calls).toEqual([{ title: PI_ASK_MARK, message: JSON.stringify({ tool: "bash", input: { x: 1 } }) }]);
      expect(await plain.call("bash", false)).toEqual({ block: true, reason: PI_DENY_REASON });
      // A dialog that fails is a deny, and an unknown tool asks.
      expect(await plain.call("some_new_tool", new Error("no ui"))).toEqual({ block: true, reason: PI_DENY_REASON });
      calls.length = 0;
      for (const tool of ["edit", "write", "powershell", "browser_run_code"]) expect(await plain.call(tool, false), tool).toEqual({ block: true, reason: PI_DENY_REASON });
      expect(calls.length).toBe(4);
    })();
  });

  test("the low turn's command offers the whole tool set only beside the extension; other levels and the deny extension keep their flags", () => {
    const base = { sessionId: ID, autonomy: "low" as const, hermetic: false };
    const asking = buildPiSessionCommand({ ...base, denyExtensionPath: ASK_PATH } as never);
    expect(piCommandAsks(asking)).toBe(true);
    expect(asking).toContain("--no-extensions");
    expect(asking).not.toContain("--tools");
    const plain = buildPiSessionCommand(base as never);
    expect(piCommandAsks(plain)).toBe(false);
    expect(plain.join(" ")).toContain("--tools read,grep,find,ls,edit,write");
    const denying = buildPiSessionCommand({ ...base, denyExtensionPath: "/synthetic/.codemux/codemux-deny.js" } as never);
    expect(denying.join(" ")).toContain("--tools read,grep,find,ls,edit,write");
    // A read-only turn never grants, so it keeps its tool list even beside the extension.
    expect(buildPiSessionCommand({ ...base, autonomy: "read-only", denyExtensionPath: ASK_PATH } as never).join(" ")).toContain("--tools read,grep,find,ls");
    expect(piSessionCapabilities().permissions).toBe(true);
  });

  test("the dialog lines: the extension's question, other dialogs, notices, and the answers", () => {
    expect(parsePiUiRequest({ type: "message_end" })).toBeNull();
    expect(parsePiUiRequest({ type: "extension_ui_request", id: "a", method: "confirm", title: PI_ASK_MARK, message: JSON.stringify({ tool: "bash", input: { command: "ls" } }) }))
      .toEqual({ kind: "ask", id: "a", tool: "bash", input: { command: "ls" } });
    expect(parsePiUiRequest({ type: "extension_ui_request", id: "b", method: "confirm", title: "Clear session?", message: "x" })).toEqual({ kind: "dialog", id: "b" });
    expect(parsePiUiRequest({ type: "extension_ui_request", id: "c", method: "confirm", title: PI_ASK_MARK, message: "not json" })).toEqual({ kind: "dialog", id: "c" });
    expect(parsePiUiRequest({ type: "extension_ui_request", id: "d", method: "select", title: PI_ASK_MARK, options: [] })).toEqual({ kind: "dialog", id: "d" });
    expect(parsePiUiRequest({ type: "extension_ui_request", id: "e", method: "notify", message: "x" })).toEqual({ kind: "notice" });
    expect(JSON.parse(piUiResponse("a", "allow"))).toEqual({ type: "extension_ui_response", id: "a", confirmed: true });
    expect(JSON.parse(piUiResponse("a", "deny"))).toEqual({ type: "extension_ui_response", id: "a", confirmed: false });
    expect(JSON.parse(piUiResponse("a", "cancel"))).toEqual({ type: "extension_ui_response", id: "a", cancelled: true }); // allow-british: pi's own field name
    expect(piCommandsNameAsk({ commands: [{ name: PI_ASK_MARK, source: "extension" }] })).toBe(true);
    expect(piCommandsNameAsk({ commands: [{ name: PI_ASK_MARK, source: "prompt" }] })).toBe(false);
    expect(piCommandsNameAsk(null)).toBe(false);
  });
});

describe("the pi driver asks the caller", () => {
  test("the prompt waits for the extension; allow confirms, deny refuses, a turn's end supersedes", async () => {
    const h = rig();
    await h.user();
    expect(piCommandAsks(h.commands[0]!)).toBe(true);
    expect(h.wrote().map((frame) => frame.type)).toEqual(["get_state", "get_commands"]);
    h.loaded(); await h.tick();
    expect(h.wrote().map((frame) => frame.type)).toEqual(["get_state", "get_commands", "prompt"]);
    h.line({ id: "prompt", type: "response", command: "prompt", success: true });
    h.ask("u1", "bash", { command: "ls" }); await h.tick();
    const request = h.events.find((event) => event.type === "permission_request")!;
    expect(request).toMatchObject({ request_id: "permission-1", tool: "bash", input: { command: "ls" }, options: ["allow", "deny"] });
    expect(JSON.parse(request.raw).type).toBe("extension_ui_request");
    expect(h.wrote().some((frame) => frame.type === "extension_ui_response")).toBe(false);
    h.send({ type: "permission_decision", request_id: "permission-1", decision: "allow" }); await h.tick();
    expect(h.wrote().at(-1)).toEqual({ type: "extension_ui_response", id: "u1", confirmed: true });
    h.ask("u2", "bash", { command: "rm x" }); await h.tick();
    h.send({ type: "permission_decision", request_id: "permission-2", decision: "deny", message: "no" });
    h.send({ type: "permission_response", request_id: "permission-2", decision: "deny" }); await h.tick();
    expect(h.events.filter((event) => event.type === "input_rejected").map((event) => event.reason)).toEqual(["unsupported"]);
    expect(h.wrote().at(-1)).toEqual({ type: "extension_ui_response", id: "u2", confirmed: false });
    // A dialog that is not the extension's is canceled, and a notice gets no answer.
    h.line({ type: "extension_ui_request", id: "u3", method: "input", title: "Enter a value" });
    h.line({ type: "extension_ui_request", id: "u4", method: "notify", message: "x" }); await h.tick();
    expect(h.wrote().at(-1)).toEqual({ type: "extension_ui_response", id: "u3", cancelled: true }); // allow-british: pi's own field name
    h.ask("u5", "bash", { command: "late" }); await h.tick();
    await h.complete();
    expect(h.events.filter((event) => event.type === "permission_resolved").map((event) => [event.resolution, event.message]))
      .toEqual([["allow", undefined], ["deny", PI_DENY_REASON], ["superseded", PI_DENY_REASON]]);
    expect(h.events.find((event) => event.type === "turn_completed")?.finish).toBe("end");
    assertSessionConformance(h.events);
    expect(await h.end()).toBe(0);
  });

  test("a turn whose extension is not loaded is not started", async () => {
    const h = rig();
    await h.user();
    h.loaded(false); await h.tick();
    expect(h.wrote().map((frame) => frame.type)).toEqual(["get_state", "get_commands"]);
    expect(h.events.find((event) => event.type === "error" && event.fatal === true)?.message).toContain("did not load codemux's permission extension");
    expect(await h.end()).toBe(1);
  });

  test("a turn without the extension sends its prompt at once and cancels a stray question", async () => {
    const h = rig({ extension: null, autonomy: "medium" });
    await h.user();
    expect(h.wrote().map((frame) => frame.type)).toEqual(["get_state", "prompt"]);
    h.line({ id: "state", type: "response", command: "get_state", success: true, data: { sessionId: ID } });
    h.line({ id: "prompt", type: "response", command: "prompt", success: true });
    h.ask("u1", "bash", {}); await h.tick();
    expect(h.wrote().at(-1)).toEqual({ type: "extension_ui_response", id: "u1", cancelled: true }); // allow-british: pi's own field name
    expect(h.events.some((event) => event.type === "permission_request")).toBe(false);
    await h.complete();
    expect(await h.end()).toBe(0);
  });

  test("the timeout denies", async () => {
    const h = rig({ permissionTimeoutMs: 20 });
    await h.user(); h.loaded(); await h.tick();
    h.line({ id: "prompt", type: "response", command: "prompt", success: true });
    h.ask("u1", "bash", {});
    await new Promise((done) => setTimeout(done, 60)); await h.tick();
    expect(h.events.find((event) => event.type === "permission_resolved")).toMatchObject({ resolution: "timeout" });
    expect(h.wrote().at(-1)).toEqual({ type: "extension_ui_response", id: "u1", confirmed: false });
    await h.complete();
    expect(await h.end()).toBe(0);
  });
});
