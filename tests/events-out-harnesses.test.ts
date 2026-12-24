/** `--events-out` on every harness (agy, aider, claude, cline, codex, copilot,
 * cursor, droid, goose, gemini, kimi, opencode, openhands, pi, qwen, zai),
 * against lines of each harness's real output.
 *
 * tests/fixtures/events-out/<harness>.native is cut from the native file of
 * a live run through codemux on 2026-12-24 (the first line of every event
 * shape, long strings shortened, the host's paths replaced). Cursor's is cut
 * the same way from two live runs on macOS that day. Two use lines of
 * existing fixtures: claude
 * (tests/fixtures/claude-2.1.337-held-results.ndjson, whose frame shapes the
 * live Claude run of that day showed again) and codex
 * (tests/answer-complete-codex.test.ts), which has no live run. */
import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { EVENT_TYPES, lineClassifier, type EventType } from "../src/events-out-classify.js";
import { EVENTS_COVERAGE } from "../src/events-out-coverage.js";
import { EventsRecorder, NATIVE_SUFFIX } from "../src/events-out.js";
import { AGENT_IDS, type AgentId } from "../src/types.js";
import { launchWithEvents } from "./helpers/events-out-launch.js";
import { EXPECTED_COUNTS } from "./helpers/events-out-expected.js";

const fixture = (agent: AgentId): string => agent === "claude"
  ? join(import.meta.dir, "fixtures/claude-2.1.337-held-results.ndjson")
  : join(import.meta.dir, "fixtures/events-out", `${agent}.native`);
const events = (path: string): Record<string, unknown>[] =>
  readFileSync(path, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, unknown>);
const counts = (list: Record<string, unknown>[]): Partial<Record<EventType, number>> => {
  const out: Partial<Record<EventType, number>> = {};
  for (const event of list) out[event["type"] as EventType] = (out[event["type"] as EventType] ?? 0) + 1;
  return out;
};
const classified = (agent: AgentId): Record<string, unknown>[] => {
  const classify = lineClassifier(agent);
  return readFileSync(fixture(agent), "utf8").split("\n").filter((line) => line.trim() !== "").flatMap((line) => {
    let parsed: Record<string, unknown> | null = null;
    try { const value: unknown = JSON.parse(line); if (typeof value === "object" && value !== null && !Array.isArray(value)) parsed = value as Record<string, unknown>; } catch { /* text */ }
    return parsed === null ? [{ type: "output" }] : classify(line, parsed) as unknown as Record<string, unknown>[];
  });
};

describe("the classifier on each harness's real lines", () => {
  test("every harness has a fixture and an expected count", () => {
    expect(Object.keys(EXPECTED_COUNTS).sort()).toEqual([...AGENT_IDS].sort());
  });

  for (const agent of AGENT_IDS) test(`${agent}: event types, call ids and names`, () => {
    const facts = classified(agent);
    expect(counts(facts), agent).toEqual(EXPECTED_COUNTS[agent]);
    for (const fact of facts) expect(EVENT_TYPES as readonly string[]).toContain(fact["type"] as string);
    const calls = facts.filter((fact) => fact["type"] === "tool_call");
    const results = facts.filter((fact) => fact["type"] === "tool_result");
    if (EVENTS_COVERAGE[agent].contents !== "full") {
      expect(calls.length + results.length, agent).toBe(0);
      return;
    }
    // The agy run of the fixture was refused for quota before any tool step; the test below reads the step shapes.
    if (agent === "agy") return;
    expect(results.length, `${agent}: a tool result`).toBeGreaterThan(0);
    for (const result of results) expect(typeof result["is_error"] === "boolean" || result["is_error"] === undefined, agent).toBe(true);
    expect(calls.length, `${agent}: a tool call`).toBeGreaterThan(0);
    for (const call of calls) {
      expect(typeof call["call_id"], `${agent}: call id`).toBe("string");
      expect(typeof call["name"], `${agent}: tool name`).toBe("string");
      expect(results.some((result) => result["call_id"] === call["call_id"]), `${agent}: the result of ${String(call["call_id"])}`).toBe(true);
    }
    const messages = facts.filter((fact) => fact["type"] === "message");
    expect(messages.length, `${agent}: a message`).toBeGreaterThan(0);
    for (const message of messages) expect(typeof message["text"], agent).toBe("string");
  });

  test("cursor tool lines: the tool's name, its args as the input, its result as the output, and a refused write as an error", () => {
    // Live on 2026-12-24 the payload was carried whole in `input` and `output`, with no name and no is_error.
    const tools = classified("cursor").filter((fact) => fact["type"] === "tool_call" || fact["type"] === "tool_result");
    expect(tools.map((fact) => [fact["type"], fact["name"], fact["is_error"]])).toEqual([
      ["tool_call", "editToolCall", undefined], ["tool_result", "editToolCall", true],
      ["tool_call", "shellToolCall", undefined], ["tool_result", "shellToolCall", false],
      ["tool_call", "editToolCall", undefined], ["tool_result", "editToolCall", false],
    ]);
    expect(tools[0]!["input"]).toEqual({ path: "/work/alpha.txt", streamContent: "alpha" });
    expect(Object.keys(tools[1]!["output"] as object)).toEqual(["writePermissionDenied"]);
    expect((tools[2]!["input"] as { command: string }).command).toContain("alpha.txt");
    expect((tools[3]!["output"] as { success: { exitCode: number; stdout: string } }).success).toMatchObject({ exitCode: 0, stdout: "alpha\n" });
    // A payload of another shape is carried whole, with no name; the usage line of a model call is a usage event.
    const classify = lineClassifier("cursor");
    const started = { type: "tool_call", subtype: "started", call_id: "c1", tool_call: { function: { name: "x" } } };
    expect(classify(JSON.stringify(started), started)).toEqual([{ type: "tool_call", call_id: "c1", input: { function: { name: "x" } } }]);
    const bare = { type: "tool_call", subtype: "completed", call_id: "c1" };
    expect(classify(JSON.stringify(bare), bare)).toEqual([{ type: "tool_result", call_id: "c1", output: undefined }]);
    const usage = { type: "usage", subtype: "model_call", usage: { inputTokens: 10, outputTokens: 2 } };
    expect(classify(JSON.stringify(usage), usage)).toEqual([{ type: "usage", usage: { inputTokens: 10, outputTokens: 2 } }]);
  });

  test("agy tool steps: a running step is the call, the finished step is the result, paired by the step's index", () => {
    const classify = lineClassifier("agy");
    const step = (update: Record<string, unknown>) => { const value = { event: "step_update", step_update: { conversation_id: "c", ...update } }; return classify(JSON.stringify(value), value); };
    expect(step({ step_index: 2, state: "RUNNING", step_type: "tool", tool_info: { name: "read_file" } })).toEqual([{ type: "tool_call", call_id: "step-2", name: "read_file", input: { name: "read_file" } }]);
    expect(step({ step_index: 2, state: "DONE", step_type: "tool", tool_info: { name: "read_file", output: "ok" } })).toEqual([{ type: "tool_result", call_id: "step-2", name: "read_file", output: "ok", is_error: false }]);
    expect(step({ step_index: 6, state: "ERROR", step_type: "unsandboxed", tool_info: { error: { message: "refused" } } })).toEqual([{ type: "tool_result", call_id: "step-6", name: "unsandboxed", output: { message: "refused" }, is_error: true }]);
    expect(step({ step_index: 3, state: "DONE", step_type: "agent_response", text_delta: "hello" })).toEqual([{ type: "message", role: "assistant", text: "hello", delta: true }]);
    const done = { event: "result", result: { status: "SUCCESS", response: "hello", usage: { total_tokens: 3 } } };
    expect(classify(JSON.stringify(done), done).map((fact) => fact.type)).toEqual(["message", "usage"]);
  });

  test("claude frames of another session id (a subagent's) keep their real type", () => {
    const classify = lineClassifier("claude");
    const feed = (value: Record<string, unknown>) => classify(JSON.stringify(value), value);
    expect(feed({ type: "system", subtype: "init", session_id: "main", model: "m", tools: [] })[0]!.type).toBe("other");
    const text = (session: string, said: string) => ({ type: "assistant", session_id: session, message: { role: "assistant", content: [{ type: "text", text: said }] } });
    expect(feed(text("main", "from the run"))).toEqual([{ type: "message", role: "assistant", text: "from the run" }]);
    expect(feed(text("subagent", "from a subagent"))).toEqual([{ type: "message", role: "assistant", text: "from a subagent" }]);
    expect(feed({ type: "assistant", session_id: "subagent", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "a" } }] } }))
      .toEqual([{ type: "tool_call", call_id: "toolu_1", name: "Read", input: { file_path: "a" } }]);
    expect(feed({ type: "user", session_id: "subagent", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] } })[0])
      .toMatchObject({ type: "tool_result", call_id: "toolu_1" });
    expect(feed(text("main", "again"))[0]!.type).toBe("message");
  });

  test("copilot: a JSON-RPC frame's session event is read like the line of the same event", () => {
    const classify = lineClassifier("copilot");
    const event = { type: "tool.execution_start", data: { toolCallId: "c1", toolName: "create", arguments: { path: "a" } } };
    const frame = { jsonrpc: "2.0", method: "session.event", params: { sessionId: "s", event } };
    expect(classify(JSON.stringify(frame), frame)).toEqual(classify(JSON.stringify(event), event));
    expect(classify(JSON.stringify(frame), frame)).toEqual([{ type: "tool_call", call_id: "c1", name: "create", input: { path: "a" } }]);
    const empty = { type: "assistant.message", data: { content: "", toolRequests: [{}] } };
    expect(classify(JSON.stringify(empty), empty)).toEqual([{ type: "other" }]);
  });

  test("pi: a request that failed is an error event", () => {
    const classify = lineClassifier("pi");
    const end = { type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Connection error." } };
    expect(classify(JSON.stringify(end), end)).toEqual([{ type: "error", message: "Connection error." }]);
  });
});

describe("a launch with --events-out, per harness", () => {
  for (const agent of AGENT_IDS) test(`${agent}: the native file is the child's stdout, and the run's result is what it is without the option`, async () => {
    const bytes = readFileSync(fixture(agent));
    const plain = await launchWithEvents(agent, fixture(agent), { events: false });
    const launch = await launchWithEvents(agent, fixture(agent));
    try {
      expect(readFileSync(launch.path + NATIVE_SUFFIX).equals(bytes), `${agent}: native bytes`).toBe(true);
      const written = events(launch.path);
      for (const event of written) {
        expect(EVENT_TYPES as readonly string[]).toContain(event["type"] as string);
        expect(event["harness"]).toBe(agent);
        expect(Number.isNaN(Date.parse(event["timestamp"] as string))).toBe(false);
        expect("raw" in event).toBe(true);
      }
      // The stream's own events, then at most the final message codemux adds for a stream that named none.
      const fromStream = written.filter((event) => event["source"] !== "codemux");
      expect(counts(fromStream), agent).toEqual(EXPECTED_COUNTS[agent]);
      // The sink in front of the runner changes nothing the launch returns (no adapter sink is set here:
      // the recorder's whole-capture sink stands where the runner's own capture was).
      expect(launch.thrown === null, `${agent}: ${String(launch.thrown)}`).toBe(plain.thrown === null);
      if (launch.result !== null && plain.result !== null) {
        expect(launch.result.stdout).toBe(plain.result.stdout);
        expect(launch.result.exitCode).toBe(plain.result.exitCode);
        // Each launch has a directory of its own, which a diagnostic may name (Kimi's missing wire log).
        const before = plain.result.stderr.replaceAll(dirname(dirname(plain.path)), dirname(dirname(launch.path)));
        expect(launch.result.stderr).toBe(`${before}${before !== "" && !before.endsWith("\n") ? "\n" : ""}codemux: events written to ${launch.path} and ${launch.path}${NATIVE_SUFFIX} (${EVENTS_COVERAGE[agent].contents})\n`);
      }
    } finally { launch.cleanup(); plain.cleanup(); }
  });

  test("with --result-json the envelope names the files and the counts", async () => {
    for (const agent of ["claude", "codex", "droid", "pi"] as const) {
      const launch = await launchWithEvents(agent, fixture(agent), { resultJson: true });
      try {
        expect(launch.thrown, agent).toBeNull();
        const envelope = JSON.parse(launch.result!.stdout) as { codemux: { events?: Record<string, unknown> } };
        expect(envelope.codemux.events, agent).toMatchObject({ path: launch.path, native_path: launch.path + NATIVE_SUFFIX,
          contents: "full", counts: counts(events(launch.path)), native_bytes: readFileSync(fixture(agent)).byteLength });
      } finally { launch.cleanup(); }
    }
  });

  test("a harness that is killed in the middle of a line leaves every finished line, and the cut one, on disk", async () => {
    const lines = readFileSync(fixture("droid"), "utf8").split("\n");
    const head = `${lines[0]}\n${lines[1]}\n`;
    const cut = lines[2]!.slice(0, 25);
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    const launch = await launchWithEvents("droid", fixture("droid"), { body: `printf '%s' ${quote(head + cut)}\nkill -KILL $$` });
    try {
      expect(readFileSync(launch.path + NATIVE_SUFFIX, "utf8")).toBe(head + cut);
      const written = events(launch.path).filter((event) => event["source"] !== "codemux");
      expect(written.length).toBe(3);
      expect(written[2]).toMatchObject({ type: "output", raw: cut });
      expect(launch.result === null || launch.result.exitCode !== 0).toBe(true);
    } finally { launch.cleanup(); }
  });

  test("a launch that throws after the run closes both files and keeps their lines", async () => {
    const closed = spyOn(EventsRecorder.prototype, "close");
    const launch = await launchWithEvents("codex", fixture("codex"), { failResultReader: true });
    try {
      expect(String(launch.thrown)).toContain("synthetic result reader failure");
      expect(closed).toHaveBeenCalled();
      const recorder = closed.mock.contexts.at(-1) as unknown as { nativeFd: number | null; normalizedFd: number | null };
      expect(recorder.nativeFd).toBeNull();
      expect(recorder.normalizedFd).toBeNull();
      expect(readFileSync(launch.path + NATIVE_SUFFIX).equals(readFileSync(fixture("codex")))).toBe(true);
      expect(counts(events(launch.path))).toEqual(EXPECTED_COUNTS.codex);
    } finally { closed.mockRestore(); launch.cleanup(); }
  });
});
