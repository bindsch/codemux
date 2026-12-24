// The session's provider meter (src/session/meter.ts): `usage` and
// `assistant_delta` events read from the model responses of a session on
// a provider override, for the agents whose driver emits neither.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { meterRouteOpen, routedBaseUrl } from "../src/provider-meter/route.js";
import { nativeSessionCapabilities, ownLoginSessionCapabilities, sessionCapabilities, sessionOverlayFor } from "../src/session/capabilities.js";
import { SESSION_METER_STREAMS, meterUsageBlock, offersTools, streamedText, type SessionMeterEvents, type SessionStreamSource } from "../src/session/meter.js";
import { openSessionMeter, sessionMeterCaps, type SessionMeterInput } from "../src/session/session-meter.js";
import { getAdapter } from "../src/adapters/index.js";
import { buildEvent, buildSessionStarted } from "../src/session/protocol.js";
import { AGENT_IDS, type AgentId, type RunRequest } from "../src/types.js";
import { runSessionCommand } from "./helpers/session-command.js";

const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/session-meter-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const settle = (ms = 40): Promise<void> => new Promise((done) => setTimeout(done, ms));
function environment(agent: AgentId, baseUrl: string): NodeJS.ProcessEnv {
  const prefix = `CODEMUX_${agent.toUpperCase()}_PROVIDER_`;
  return { PATH: "", HOME: join(root, "no-home"), [`${prefix}BASE_URL`]: baseUrl, [`${prefix}API_KEY`]: "synthetic-key", [`${prefix}MODEL`]: "selected-model" };
}
/** The session's one meter (src/session/session-meter.ts) over a real adapter and a synthetic environment. */
function open(agent: AgentId, env: NodeJS.ProcessEnv, extra: Partial<SessionMeterInput> = {}) {
  const adapter = getAdapter(agent, env), override = adapter.providerOverride();
  const meter = openSessionMeter(adapter, { model: undefined, maxBudgetUsd: undefined, overrides: [override], networkRestricted: false, printOnly: false,
    registryPath: join(root, "state", "live-sessions.json"), resumeId: undefined, ...extra });
  return { meter, override, adapter };
}
const METERED = Object.keys(SESSION_METER_STREAMS) as AgentId[];

/** A chat-completions endpoint that streams "al", "pha" and a usage chunk. */
function upstream(): { url: string; stop: () => void } {
  const frames = [
    { choices: [{ index: 0, delta: { role: "assistant", content: "al" } }] },
    { choices: [{ index: 0, delta: { content: "pha" } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_tokens_details: { cached_tokens: 4 } } },
  ];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(
    `${frames.map((frame) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "m", ...frame })}\n\n`).join("")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } }) });
  return { url: `http://127.0.0.1:${server.port}/v1`, stop: () => { void server.stop(true); } };
}
async function ask(base: string, tools: unknown[] | undefined): Promise<void> {
  const response = await fetch(`${base}/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer k" },
    body: JSON.stringify({ model: "m", stream: true, stream_options: { include_usage: true }, messages: [{ role: "user", content: "hi" }], ...(tools === undefined ? {} : { tools }) }) });
  await response.text();
}
const TOOLS = [{ type: "function", function: { name: "write", parameters: { type: "object" } } }];

describe("what the meter reads", () => {
  test("answer text on the four wires, and nothing from reasoning, tool arguments or a whole completion", () => {
    expect(streamedText({ type: "response.output_text.delta", delta: "a" })).toBe("a");
    expect(streamedText({ type: "response.reasoning_summary_text.delta", delta: "a" })).toBeNull();
    expect(streamedText({ type: "content_block_delta", delta: { type: "text_delta", text: "b" } })).toBe("b");
    expect(streamedText({ type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "{" } })).toBeNull();
    expect(streamedText({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "t" } })).toBeNull();
    expect(streamedText({ choices: [{ delta: { content: "c" } }] })).toBe("c");
    expect(streamedText({ choices: [{ delta: { tool_calls: [{ function: { arguments: "{" } }] } }] })).toBeNull();
    expect(streamedText({ choices: [{ message: { content: "whole" } }] })).toBeNull();
    expect(streamedText({ candidates: [{ content: { parts: [{ text: "hidden", thought: true }, { text: "d" }] } }] })).toBe("d");
    expect(streamedText({ usageMetadata: {} })).toBeNull();
    expect(streamedText("text")).toBeNull();
  });
  test("one response's counts in the session's usage shape: input excludes the cache", () => {
    const block = meterUsageBlock({ input: 8, cacheRead: 3, cacheWrite: 1, output: 5 } as never);
    expect(block).toMatchObject({ input_tokens: 8, output_tokens: 5, cached_input_tokens: 4, total_tokens: 17 });
  });
  test("a request offers tools only with a non-empty list", () => {
    expect(offersTools({ tools: TOOLS })).toBe(true);
    expect(offersTools({ tools: [] })).toBe(false);
    expect(offersTools({ messages: [] })).toBe(false);
    expect(offersTools(null)).toBe(false);
  });
});

describe("when a session gets a meter for its events", () => {
  test("none without an override, behind a network restriction, with a cap no session has proven, or for an agent outside the table", () => {
    expect(open("qwen", { PATH: "", HOME: join(root, "no-home") }).meter).toBeNull();
    expect(open("qwen", environment("qwen", "http://127.0.0.1:9/v1"), { networkRestricted: true }).meter).toBeNull();
    // Kimi's output cap is the meter's on a run and unproven on a session: no meter opens that would let it pass.
    const capped = open("kimi", { ...environment("kimi", "http://127.0.0.1:9/v1"), CODEMUX_KIMI_PROVIDER_MAX_OUTPUT_TOKENS: "100" });
    if (sessionMeterCaps(capped.adapter).length > 0) expect(capped.meter).toBeNull();
    for (const agent of AGENT_IDS.filter((id) => !METERED.includes(id) && id !== "cursor")) expect(open(agent, environment(agent, "http://127.0.0.1:9/v1")).meter).toBeNull();
  });
  test("--tools none leaves usage and drops deltas; an agent with deltas only gets no meter", async () => {
    const tools = { runLike: { agent: "qwen", prompt: "", tools: "none" } as RunRequest };
    const { meter } = open("qwen", environment("qwen", "http://127.0.0.1:9/v1"), tools);
    expect(meter?.streams).toEqual({ usage: true, deltas: false });
    await meter?.end();
    expect(open("opencode", environment("opencode", "http://127.0.0.1:9/v1"), { runLike: { agent: "opencode", prompt: "", tools: "none" } as RunRequest }).meter).toBeNull();
  });
  test("a print-only launch routes and listens nowhere; ending the meter frees the route for the next launch", async () => {
    const env = environment("droid", "http://127.0.0.1:9/v1");
    const first = open("droid", env, { printOnly: true });
    const local = first.override!.baseUrl as string;
    expect(new URL(local).hostname).toBe("127.0.0.1");
    expect(meterRouteOpen(first.adapter.meterRouteKey(), "droid")).toBe(true);
    await expect(fetch(`${local}/models`)).rejects.toBeDefined();
    expect(await first.meter!.end()).toEqual([]);
    expect(meterRouteOpen(first.adapter.meterRouteKey(), "droid")).toBe(false);
    const again = open("droid", env);
    expect(again.meter).not.toBeNull();
    expect(await again.meter!.end()).toEqual([]);
  });
  test("a spend limit and the events share the one meter", async () => {
    const server = upstream(), seen: unknown[] = [];
    const { meter, override } = open("droid", { ...environment("droid", server.url), CODEMUX_DROID_PROVIDER_INPUT_USD_PER_MTOK: "1", CODEMUX_DROID_PROVIDER_OUTPUT_USD_PER_MTOK: "1" }, { maxBudgetUsd: 2 });
    try {
      expect(meter!.streams).toEqual({ usage: true, deltas: true });
      meter!.attach!({ usage: (usage) => { seen.push(usage); }, delta: () => {} });
      await ask(override!.baseUrl as string, TOOLS);
      await settle();
      expect(seen).toHaveLength(1);
    } finally {
      // The limit's meter still reports its spend; the events add no line of their own.
      expect((await meter!.end()).join("\n")).toContain("USD");
      server.stop();
    }
  });
  for (const agent of METERED) {
    test(`${agent}: the launch gets the meter's address, and its events match the table`, async () => {
      const server = upstream(), seen = { usage: [] as unknown[], delta: [] as string[] };
      const { meter, override, adapter } = open(agent, environment(agent, server.url));
      try {
        expect(meter!.streams).toEqual(SESSION_METER_STREAMS[agent]!);
        meter!.attach!({ usage: (usage) => { seen.usage.push(usage); }, delta: (text) => { seen.delta.push(text); } });
        const local = override!.baseUrl as string;
        expect(local).not.toBe(server.url);
        expect(new URL(local).hostname).toBe("127.0.0.1");
        expect(routedBaseUrl(adapter.meterRouteKey(), agent, server.url)).toBe(local);
        await ask(local, undefined); // The harness's own side request (a title): no tools.
        await ask(local, TOOLS);
        await settle();
        const streams = SESSION_METER_STREAMS[agent]!;
        expect(seen.delta).toEqual(streams.deltas ? ["al", "pha"] : []);
        expect(seen.usage).toHaveLength(streams.usage ? 2 : 0);
        if (streams.usage) expect(seen.usage[0]).toMatchObject({ input_tokens: 8, cached_input_tokens: 4, output_tokens: 3, total_tokens: 15 });
      } finally {
        // A meter opened for the events alone prints nothing when the session ends.
        expect(await meter!.end()).toEqual([]);
        server.stop();
      }
      expect(meterRouteOpen(adapter.meterRouteKey(), agent)).toBe(false);
    });
  }
});

describe("the session command gives the route back", () => {
  // A route left open refused the next launch over the same environment in
  // this process: "already has a provider-override run with a provider meter".
  test("a print-only session with a provider override leaves no open route", async () => {
    const home = join(root, "print-only"), cwd = join(home, "project");
    mkdirSync(join(cwd, ".git"), { recursive: true });
    const binaries = { qwen: 'case "$1" in --version) echo 0.24.0; exit 0;; esac\nexit 99',
      scode: 'if [ "$1" = "--help" ]; then echo --keep-env; exit 0; fi\nexit 99' };
    const result = await runSessionCommand(["-a", "qwen", "--sandbox", "--print-sandbox", "--cwd", cwd], binaries, { env: {
      HOME: home, QWEN_HOME: join(home, ".qwen"), XDG_CONFIG_HOME: join(home, ".config"),
      CODEMUX_QWEN_PROVIDER_BASE_URL: "http://127.0.0.1:9/v1", CODEMUX_QWEN_PROVIDER_API_KEY: "synthetic", CODEMUX_QWEN_PROVIDER_MODEL: "synthetic-model" } });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(meterRouteOpen(process.env, "qwen")).toBe(false);
  });
});

describe("the overlay carries the meter's events", () => {
  type Event = Record<string, unknown> & { seq: number; type: string };
  function session(agent: AgentId, streams: { usage: boolean; deltas: boolean }) {
    const events: Event[] = [];
    let sink: SessionMeterEvents | null = null, closed = 0;
    const meter: SessionStreamSource = { streams, attach: (to) => { if (to === null) closed += 1; else sink = to; } };
    const overlay = sessionOverlayFor(agent, root, (line) => { events.push(JSON.parse(line) as Event); }, meter);
    let seq = 0;
    const emit = (line: string): void => { void overlay.sink(line); };
    return {
      events, closed: () => closed, meter: () => sink as unknown as SessionMeterEvents,
      start: () => emit(buildSessionStarted(++seq, "s", null, {
        agent, model: null, model_served: null, model_served_source: null, model_alias: null, autonomy: "low", cwd: root,
        sandboxed: false, sandbox_trust: "standard", capabilities: nativeSessionCapabilities(agent), protocol: "1", private_home: null,
      } as never)),
      turn: (id: string) => emit(buildEvent(++seq, "s", "turn_started", null, { turn_id: id })),
      done: (id: string) => emit(buildEvent(++seq, "s", "turn_completed", null, { turn_id: id, finish: "end" })),
      end: () => emit(buildEvent(++seq, "s", "session_ended", null, { reason: "shutdown" })),
    };
  }
  test("usage and deltas carry the open turn's id, in one gapless sequence; a delta outside a turn is dropped", async () => {
    const run = session("qwen", { usage: true, deltas: true });
    run.start();
    await settle();
    expect(run.events[0]!["capabilities"]).toMatchObject({ usage_stream: true, deltas: true });
    run.meter().delta("early");
    run.turn("t1");
    await settle();
    run.meter().delta("al");
    run.meter().delta("pha");
    run.meter().usage(meterUsageBlock({ input: 1, cacheRead: 0, cacheWrite: 0, output: 2 } as never));
    await settle();
    run.done("t1");
    await settle();
    run.meter().delta("late");
    run.meter().usage(meterUsageBlock({ input: 3, cacheRead: 0, cacheWrite: 0, output: 4 } as never));
    await settle();
    run.end();
    await settle();
    expect(run.events.map((event) => event.seq)).toEqual(run.events.map((_, index) => index + 1));
    const deltas = run.events.filter((event) => event.type === "assistant_delta");
    expect(deltas.map((event) => [event["delta"], event["turn_id"], event["raw"]])).toEqual([["al", "t1", null], ["pha", "t1", null]]);
    const usage = run.events.filter((event) => event.type === "usage");
    expect(usage.map((event) => event["turn_id"])).toEqual(["t1", null]);
    expect(usage[0]!["usage"]).toMatchObject({ input_tokens: 1, output_tokens: 2 });
    expect(run.closed()).toBe(1);
  });
  test("session_started reports only what the meter of this session provides", async () => {
    const run = session("qwen", { usage: true, deltas: false });
    run.start();
    await settle();
    expect(run.events[0]!["capabilities"]).toMatchObject({ usage_stream: true, deltas: false });
  });
});

describe("capabilities by route", () => {
  for (const agent of METERED) {
    test(`${agent}: the override route adds what the table names; the own login adds nothing`, () => {
      const native = nativeSessionCapabilities(agent), streams = SESSION_METER_STREAMS[agent]!;
      expect(sessionCapabilities(agent).usage_stream).toBe(native.usage_stream || streams.usage);
      expect(sessionCapabilities(agent).deltas).toBe(native.deltas || streams.deltas);
      expect(ownLoginSessionCapabilities(agent).usage_stream).toBe(native.usage_stream);
      expect(ownLoginSessionCapabilities(agent).deltas).toBe(native.deltas);
      // The table lists an agent only for what its driver lacks.
      if (streams.usage) expect(native.usage_stream).toBe(false);
      if (streams.deltas) expect(native.deltas).toBe(false);
    });
  }
});
