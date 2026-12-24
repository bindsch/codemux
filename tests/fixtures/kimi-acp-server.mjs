// A fake `kimi acp` server for tests: newline-delimited JSON-RPC 2.0 over
// stdio in the dialect of Kimi Code's acp-server package. It records what
// it received in fake-log.json in its working directory and behaves per
// the word in fake-mode there (ok | auth | refusal | die | failed |
// background | steer-failed | linger | linger-failed). The
// working directory is the channel because codemux passes the child no
// arbitrary variables and a hermetic run replaces HOME. It never contacts
// a provider.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const SESSION = "session_12345678-1234-1234-1234-123456789abc";
const modeFile = join(process.cwd(), "fake-mode");
const mode = existsSync(modeFile) ? readFileSync(modeFile, "utf8").trim() : "ok";
const kimiHome = process.env.KIMI_CODE_HOME ?? join(process.env.HOME, ".kimi-code");
const optional = (path) => (existsSync(path) ? readFileSync(path, "utf8") : null);
// The home and its policy files as this process sees them at start.
const log = { argv: process.argv.slice(2), methods: [], permission: null, home: process.env.HOME,
  kimiHomeEnv: process.env.KIMI_CODE_HOME ?? null, config: optional(join(kimiHome, "config.toml")),
  mcp: optional(join(kimiHome, "mcp.json")), noAutoUpdate: process.env.KIMI_CODE_NO_AUTO_UPDATE ?? null };
const save = () => writeFileSync(join(process.cwd(), "fake-log.json"), JSON.stringify(log));
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const update = (body) => send({ method: "session/update", params: { sessionId: SESSION, update: body } });
const chunk = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
let promptId = null;

function finishTurn() {
  chunk("A\n"); chunk("B");
  const wire = join(kimiHome, "sessions", "workspace", SESSION, "agents", "main", "wire.jsonl");
  mkdirSync(dirname(wire), { recursive: true });
  // The two records codemux reads, in the shape Kimi 2.7.2 wrote them in a
  // live ACP session. A failed turn still ends the prompt with end_turn.
  const ended = mode === "failed"
    ? { reason: "failed", error: { code: "provider.rate_limited", message: "synthetic provider failure" } }
    : { reason: "completed" };
  const jsonl = (records) => records.map((record) => JSON.stringify(record) + "\n").join("");
  // A background task the first turn started and left running: the server
  // sends no update for the turn its completion steers, only the wire log
  // records it, as Kimi's ACP server behaves.
  const steerFails = mode === "steer-failed" || mode === "linger-failed";
  const background = mode === "background" || steerFails;
  writeFileSync(wire, jsonl([
    { type: "turn.prompt", agentId: "main", turnId: 0 },
    ...(background ? [{ type: "task.started", agentId: "main", info: { taskId: "bash-1", status: "running" } }] : []),
    { type: "usage.record", agentId: "main", usageScope: "turn",
      usage: { inputOther: 10, output: 4, inputCacheRead: 20, inputCacheCreation: 2 } },
    { type: "turn.ended", agentId: "main", turnId: 0, ...ended },
  ]));
  if (background) {
    setTimeout(() => {
      appendFileSync(wire, jsonl([{ type: "task.terminated", agentId: "main", info: { taskId: "bash-1", status: "completed" } }]));
      // The steered turn starts a moment after the task record.
      setTimeout(() => appendFileSync(wire, jsonl([{ type: "turn.prompt", agentId: "main", turnId: 1 }])), 40);
    }, 300);
    setTimeout(() => {
      appendFileSync(wire, jsonl([
        { type: "context.append_loop_event", agentId: "main", event: { type: "content.part", turnId: "1", step: 1, part: { type: "think", think: "hidden" } } },
        { type: "context.append_loop_event", agentId: "main", event: { type: "content.part", turnId: "1", step: 1, part: { type: "text", text: "steered " } } },
        { type: "context.append_loop_event", agentId: "main", event: { type: "content.part", turnId: "1", step: 1, part: { type: "text", text: "reply" } } },
        { type: "turn.ended", agentId: "main", turnId: 1, reason: steerFails ? "failed" : "completed" },
      ]));
      log.steered = true; save();
    }, 700);
  }
  // The response is written in two pieces: a client must reassemble lines.
  const response = JSON.stringify({ jsonrpc: "2.0", id: promptId, result: { stopReason: mode === "refusal" ? "refusal" : "end_turn" } });
  process.stdout.write(response.slice(0, 9));
  setTimeout(() => {
    process.stdout.write(response.slice(9) + "\n");
    update({ sessionUpdate: "usage_update", used: 36, size: 262144 });
  }, 5);
}

function handle(message) {
  if (message.method === undefined) {
    // The client's reply to session/request_permission.
    log.permission = message.result ?? message.error; save();
    finishTurn();
    return;
  }
  log.methods.push(message.method);
  const params = message.params ?? {};
  switch (message.method) {
    case "initialize":
      log.capabilities = params.clientCapabilities;
      send({ id: message.id, result: { protocolVersion: 1, agentInfo: { name: "Kimi Code CLI", version: "0.0.0-fake" },
        agentCapabilities: { loadSession: true }, authMethods: [{ id: "login", name: "Login" }] } });
      break;
    case "session/new":
      log.cwd = params.cwd; log.mcpServers = params.mcpServers;
      if (mode === "auth") { send({ id: message.id, error: { code: -32000, message: "Authentication required" } }); break; }
      send({ id: message.id, result: { sessionId: SESSION, configOptions: [],
        modes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "plan" }, { id: "auto" }, { id: "yolo" }] } } });
      break;
    case "session/set_mode":
      log.modeId = params.modeId;
      update({ sessionUpdate: "current_mode_update", currentModeId: params.modeId });
      send({ id: message.id, result: {} });
      break;
    case "session/set_model":
      log.modelId = params.modelId;
      send({ id: message.id, result: {} });
      break;
    case "session/prompt": {
      const text = (params.prompt ?? []).map((block) => block.text).join("");
      log.promptBlocks = params.prompt?.length; log.promptType = params.prompt?.[0]?.type;
      log.firstBlock = String(params.prompt?.[0]?.text).slice(0, 16);
      log.promptBytes = Buffer.byteLength(text);
      log.promptSha256 = createHash("sha256").update(text).digest("hex");
      save();
      if (mode === "die") process.exit(0);
      promptId = message.id;
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hidden reasoning" } });
      chunk("Work"); chunk("ing");
      update({ sessionUpdate: "tool_call", toolCallId: "1:call-1", title: "Shell", kind: "execute", status: "pending" });
      send({ id: 900, method: "session/request_permission", params: { sessionId: SESSION,
        toolCall: { toolCallId: "1:call-1" }, options: [
          { optionId: "approve_once", name: "Approve once", kind: "allow_once" },
          { optionId: "approve_always", name: "Approve for this session", kind: "allow_always" },
          { optionId: "reject", name: "Reject", kind: "reject_once" }] } });
      break;
    }
    case "session/cancel": break;
    default:
      if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: "Method not found" } });
  }
  save();
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (data) => {
  buffer += data;
  let newline;
  while ((newline = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
    if (line.trim() !== "") handle(JSON.parse(line));
  }
});
process.stdin.on("end", () => {
  log.stdinClosed = true; log.closedAfterSteer = log.steered === true; save();
  // Kimi 2.7.2 stayed alive on a closed stdin after a background task had run.
  if (mode === "linger" || mode === "linger-failed") setInterval(() => {}, 1000); else process.exit(0);
});
save();
