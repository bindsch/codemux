import type { AgentId } from "../../src/types.js";
import { parseCopilotResultEnvelope } from "../../src/result-envelope/copilot.js";
import { parseCopilotUsageMetrics } from "../../src/copilot-usage.js";
import { CopilotModelEvidence } from "../../src/copilot-model-evidence.js";
import { piSessionCapabilities, parsePiSessionTurn } from "../../src/session/pi-session.js";
import { copilotSessionCapabilities } from "../../src/session/copilot-session.js";

export const w3SessionCaps = { pi: piSessionCapabilities, copilot: copilotSessionCapabilities };

export function w3Reporting(agent: AgentId, sessionId: string) {
  if (agent === "copilot") {
    // A --result-json run's served model is read from the provider response
    // bytes the observed RPC session relays (src/copilot-model-evidence.ts).
    const evidence = new CopilotModelEvidence();
    const delivery = evidence.request(new TextEncoder().encode('{"model":"requested-model","messages":[]}'),
      { interactionType: "conversation-agent", url: "https://synthetic.invalid/chat/completions" });
    evidence.commit(delivery, new TextEncoder().encode(JSON.stringify({ id: "parity", model: "parity-served",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "parity" } }] })));
    return { ...copilotJsonlReporting(sessionId), servedModel: evidence.servedModel };
  }
  return undefined;
}

function copilotJsonlReporting(sessionId: string) {
  return {
    ...parseCopilotResultEnvelope([
      { type: "assistant.message", data: { content: "parity", model: "configured-model" } },
      { type: "result", sessionId, exitCode: 0 },
    ].map((frame) => JSON.stringify(frame)).join("\n"))!,
    usage: parseCopilotUsageMetrics({ modelMetrics: { "configured-model": {
      usage: { inputTokens: 13, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 0 },
    } } }),
  };
}

export function w3SessionUsage(agent: AgentId, sessionId: string) {
  if (agent === "copilot") return parseCopilotUsageMetrics({ modelMetrics: { "configured-model": {
    usage: { inputTokens: 13, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 0 },
  } } });
  if (agent !== "pi") return undefined;
  return parsePiSessionTurn([
    { type: "session", version: 3, id: sessionId, timestamp: "synthetic", cwd: "/synthetic" },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "parity" }],
      model: "parity-served", stopReason: "stop", usage: { input: 10, output: 2, cacheRead: 3,
        cacheWrite: 0, cost: { total: 0.25 } } } },
  ].map((frame) => JSON.stringify(frame)).join("\n"), { knownSessionId: sessionId }).usage;
}
