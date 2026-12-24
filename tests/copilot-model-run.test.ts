import { expect, test } from "bun:test";
import { CopilotModelRun } from "../src/copilot-model-run.js";
import { CopilotRpcFramer, encodeCopilotRpc } from "../src/session/copilot-rpc-framing.js";
import type { JsonObject } from "../src/experiment-server.js";
import { CopilotAdapter } from "../src/adapters/copilot.js";
import type { CopilotRunContext } from "../src/copilot-usage.js";
import { tmpdir } from "node:os";
import { openRunMeter } from "../src/provider-meter/launch.js";
import { readProviderOverride } from "../src/provider-override.js";
import { buildCopilotRpcLaunch } from "../src/session/copilot-rpc-config.js";

test.each([true, false])("Copilot ordinary RPC run reports observed provider identity (model supplied=%p)", async (withModel) => {
  const run = new CopilotModelRun("prompt", { workingDirectory: "/synthetic", availableTools: ["builtin:*"] }, "medium", async () =>
    new Response(JSON.stringify({ id: "response", model: withModel ? "actual-provider-model" : undefined,
      choices: [{ index: 0, message: { content: "answer" }, finish_reason: "stop" }] })));
  let ended = false, aborted = false, id = 100, work: Promise<void> | undefined;
  const pending = new Map<number, (value: unknown) => void>(), writes: JsonObject[] = [];
  const feed = (message: JsonObject) => run.push(Buffer.from(encodeCopilotRpc({ jsonrpc: "2.0", ...message })).toString("utf8"));
  const native = (method: string, params: JsonObject) => new Promise((resolve) => { const next = id++; pending.set(next, resolve); feed({ id: next, method, params }); });
  run.start((text) => {
    const message = new CopilotRpcFramer().push(Buffer.from(text))[0] as JsonObject; writes.push(message);
    if (!message.method) { pending.get(message.id)!(message.result); pending.delete(message.id); return; }
    const result = message.method === "session.create" ? { sessionId: run.sessionId } : message.method === "session.usage.getMetrics"
      ? { modelMetrics: { model: { usage: { inputTokens: 2, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 } } } }
      : message.method.startsWith("llmInference.httpResponse") ? { accepted: true } : { success: true };
    queueMicrotask(() => feed({ id: message.id, result }));
    if (message.method === "session.send") work = (async () => {
      await native("llmInference.httpRequestStart", { requestId: "model", sessionId: run.sessionId, interactionType: "conversation-agent",
        method: "POST", url: "https://synthetic.invalid/chat/completions", headers: {} });
      await native("llmInference.httpRequestChunk", { requestId: "model", data: '{"model":"requested-model","messages":[]}', end: true });
    })();
    if (message.method === "llmInference.httpResponseChunk" && message.params.end) queueMicrotask(() => {
      for (const event of [{ type: "assistant.message", data: { content: "answer", model: "unproven-transcript-model" } }, { type: "session.idle", data: {} }]) {
        feed({ method: "session.event", params: { sessionId: run.sessionId, event } });
      }
    });
  }, () => { ended = true; }, () => { aborted = true; });
  for (let count = 0; count < 100 && !ended && !aborted; count++) await Bun.sleep(1);
  await work; expect([ended, aborted]).toEqual([true, false]);
  expect(writes.find((message) => message.method === "session.create")?.params.availableTools).toEqual(["builtin:*"]);
  if (withModel) await run.complete(); else await expect(run.complete()).rejects.toThrow("model identity");
  const adapter = new CopilotAdapter({}), context: CopilotRunContext = { copilotModelRun: run };
  const result = adapter.processRunResult({ stdout: run.finish(), stderr: "", exitCode: 0, success: true }, { agent: "copilot", prompt: "prompt", model: "requested-model", resultJson: true }, context);
  expect(JSON.parse(result.stdout).codemux.served_model).toBe(withModel ? "actual-provider-model" : null);
  expect(run.keptBytes()).toBeGreaterThan(0); adapter.cleanupRunSync(context);
});

test("Copilot model launch stays inactive until shared activation and fails incomplete transports", async () => {
  const adapter = new CopilotAdapter({}), request = { agent: "copilot" as const, prompt: "secret", resultJson: true }, context: CopilotRunContext = {};
  const denied: CopilotRunContext = {}; adapter.prepareCopilotModelRun({ ...request, sandboxNoNet: true }, denied); expect(denied.copilotModelRun).toBeUndefined();
  adapter.prepareCopilotModelRun(request, context);
  expect(adapter.buildRunCommand(request, context)).toContain("--headless");
  expect(adapter.buildRunCommand(request, context).join(" ")).not.toContain(request.prompt);
  await expect(context.copilotModelRun!.complete()).rejects.toThrow("terminal turn");
  let aborted = false;
  context.copilotModelRun!.start(() => {}, () => {}, () => { aborted = true; });
  context.copilotModelRun!.push("bad framing\r\n\r\n"); expect(aborted).toBe(true);
  context.copilotModelRun!.terminateProtocol(); context.copilotModelRun!.finish({ timedOut: true });
  await expect(context.copilotModelRun!.complete()).rejects.toThrow(); adapter.cleanupRunSync(context);
});

// Copilot 1.0.85 refuses llmInference.setProvider once a session exists
// ("Call llmInference.setProvider before creating any sessions", seen live
// on 2026-12-11): every --result-json run ended `protocol capture aborted`.
// The provider is registered first; a runtime that takes it only with a
// session open is asked again after session.create.
test.each(["before-session", "after-session"] as const)("Copilot model run registers its provider in the order the runtime accepts (%s)", async (accepts) => {
  const run = new CopilotModelRun("prompt", { workingDirectory: "/synthetic", availableTools: ["builtin:*"] }, "medium");
  const order: string[] = [];
  let created = false, aborted = false;
  const feed = (message: JsonObject) => run.push(Buffer.from(encodeCopilotRpc({ jsonrpc: "2.0", ...message })).toString("utf8"));
  run.start((text) => {
    const message = new CopilotRpcFramer().push(Buffer.from(text))[0] as JsonObject;
    order.push(message.method);
    if (message.method === "session.create") created = true;
    const refused = message.method === "llmInference.setProvider" && created !== (accepts === "after-session");
    queueMicrotask(() => feed(refused
      ? { id: message.id, error: { code: -32603, message: accepts === "before-session"
        ? "Cannot set LLM inference provider while sessions are active. Call llmInference.setProvider before creating any sessions."
        : "No active session" } }
      : { id: message.id, result: message.method === "session.create" ? { sessionId: run.sessionId } : { success: true } }));
  }, () => {}, () => { aborted = true; });
  for (let count = 0; count < 100 && !order.includes("session.send") && !aborted; count++) await Bun.sleep(1);
  expect(aborted).toBe(false);
  const calls = order.filter((method) => method === "llmInference.setProvider" || method === "session.create" || method === "session.send");
  expect(calls).toEqual(accepts === "before-session"
    ? ["llmInference.setProvider", "session.create", "session.send"]
    : ["llmInference.setProvider", "session.create", "llmInference.setProvider", "session.send"]);
  run.terminateProtocol();
});

test("Copilot result-JSON run names the provider meter's URL while the run's meter is up", async () => {
  const environment = { PATH: "", CODEMUX_COPILOT_PROVIDER_BASE_URL: "http://127.0.0.1:9/v1", CODEMUX_COPILOT_PROVIDER_API_KEY: "synthetic-key", CODEMUX_COPILOT_PROVIDER_MODEL: "asked" };
  const adapter = new CopilotAdapter(environment), request = { agent: "copilot" as const, prompt: "p", resultJson: true, cwd: tmpdir() };
  const named = () => (buildCopilotRpcLaunch({ adapter, request, harnessHome: tmpdir(),
    turn: { text: "p", sessionId: null, firstTurn: true, hermeticHome: null, autonomy: "read-only", model: undefined, effort: undefined } })
    .config as unknown as { providers: Array<{ baseUrl: string }> }).providers[0]!.baseUrl;
  // Without a meter the operator's own URL is named, as in a session.
  expect(named()).toBe("http://127.0.0.1:9/v1");
  const meter = openRunMeter(adapter, request, { networkRestricted: false, printOnly: true })!;
  // The runtime asks codemux to fetch this URL: the meter's, so the request is counted and capped.
  try {
    expect(named()).toBe("http://127.0.0.1:0/v1");
    expect(named()).toBe(readProviderOverride("copilot", environment)!.baseUrl!);
  } finally { await meter.close(); }
  expect(named()).toBe("http://127.0.0.1:9/v1");
});
