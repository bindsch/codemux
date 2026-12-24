// Synthetic openhands 1.16.0 peer for hermetic session tests. It reads only
// the directories its launch names: the private HOME, the persistence and
// conversation dirs, the task file, and the working directory.
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const args = process.argv.slice(2);
const flag = (name: string) => args[args.indexOf(name) + 1];
const state = process.env.FAKE_STATE_DIR!;
const home = process.env.HOME!;
const persistence = process.env.OPENHANDS_PERSISTENCE_DIR!;
const conversations = process.env.OPENHANDS_CONVERSATIONS_DIR!;
const readOrNull = (path: string) => existsSync(path) ? readFileSync(path, "utf8") : null;
// `openhands acp`: the ACP server a session turn at --auto low runs over
// (src/session/openhands-acp.ts). One prompt per process; like the real
// server it stays until it is stopped.
if (args[0] === "acp") {
  if (!state || !home || !persistence || !conversations) throw new Error("missing fixture launch configuration");
  mkdirSync(conversations, { recursive: true });
  const reply = (frame: unknown) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...(frame as object) }) + "\n");
  let session = "", turns = 0, buffer = "";
  process.stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      const frame = JSON.parse(buffer.slice(0, end)) as { id?: number | string; method?: string; params?: { sessionId?: string; prompt?: { text: string }[] } };
      buffer = buffer.slice(end + 1);
      if (frame.method === "initialize") reply({ id: frame.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      else if (frame.method === "session/new" || frame.method === "session/load") {
        session = frame.method === "session/new" ? randomUUID() : frame.params!.sessionId!;
        const transcript = join(conversations, `${session}.json`);
        if (frame.method === "session/load" && !existsSync(transcript)) { reply({ id: frame.id, error: { code: -32603, message: "fixture load did not find its conversation" } }); continue; }
        turns = frame.method === "session/load" ? JSON.parse(readFileSync(transcript, "utf8")).turns + 1 : 1;
        reply({ id: frame.id, result: frame.method === "session/new" ? { sessionId: session } : {} });
      } else if (frame.method === "session/prompt") {
        appendFileSync(join(state, "observations.jsonl"), JSON.stringify({
          home, persistence, conversations, args, task: null, prompt: frame.params!.prompt![0]!.text, acp: true,
          homeMode: statSync(home).mode & 0o777,
          homeHooks: readOrNull(join(home, ".openhands", "hooks.json")),
          cwdHooks: readOrNull(join(process.cwd(), ".openhands", "hooks.json")),
          settings: readOrNull(join(persistence, "agent_settings.json")),
          auth: typeof process.env.LLM_API_KEY === "string", id: session, turns,
        }) + "\n");
        writeFileSync(join(conversations, `${session}.json`), JSON.stringify({ id: session, turns }));
        reply({ method: "session/update", params: { sessionId: session, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `done ${turns}` } } } });
        reply({ id: frame.id, result: { stopReason: "end_turn" } });
      }
    }
  });
  await new Promise(() => {});
}
if (!state || !home || !persistence || !conversations || !args.includes("--headless") ||
    !args.includes("--json") || !args.includes("--override-with-envs")) throw new Error("missing fixture launch configuration");
const resumed = args.includes("--resume");
const id = resumed ? flag("--resume")! : randomUUID();
mkdirSync(conversations, { recursive: true });
const transcript = join(conversations, `${id}.json`);
if (resumed && !existsSync(transcript)) throw new Error("fixture resume did not find its conversation");
const turns = resumed ? JSON.parse(readFileSync(transcript, "utf8")).turns + 1 : 1;
const task = flag("--file")!;
appendFileSync(join(state, "observations.jsonl"), JSON.stringify({
  home, persistence, conversations, args, task, prompt: readFileSync(task, "utf8"),
  homeMode: statSync(home).mode & 0o777,
  homeHooks: readOrNull(join(home, ".openhands", "hooks.json")),
  cwdHooks: readOrNull(join(process.cwd(), ".openhands", "hooks.json")),
  auth: typeof process.env.LLM_API_KEY === "string", id, turns,
}) + "\n");
writeFileSync(transcript, JSON.stringify({ id, turns }));
process.stdout.write(JSON.stringify({ kind: "MessageEvent", source: "agent",
  llm_message: { role: "assistant", content: [{ type: "text", text: `done ${turns}` }] } }) + "\n");
process.stdout.write(`Conversation ID: ${id.replaceAll("-", "")}\n`);
