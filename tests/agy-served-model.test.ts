import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgyAdapter } from "../src/adapters/agy.js";
import { agyConversationId, agyModelMismatch, agyServedModel } from "../src/agy-served-model.js";
import { agyModelRequestBytes, writeAgyConversation } from "./helpers/agy-conversation.js";

// A synthetic agy conversation record: no harness and no model is started.
const root = realpathSync(mkdtempSync(join(tmpdir(), "codemux-agy-served-test-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const ID = "5e14ec83-a7a4-4bfc-b3fc-a0c1d2e3f405";
const homeWith = (name: string, models: Array<string | null>, id = ID): string => {
  const home = join(root, name), conversations = join(home, ".gemini", "antigravity-cli", "conversations");
  mkdirSync(conversations, { recursive: true });
  writeAgyConversation(join(conversations, `${id}.db`), models.map((model) => agyModelRequestBytes([], [], model)));
  return home;
};
const stream = (id: string) => [
  JSON.stringify({ event: "init", conversation_id: id }),
  JSON.stringify({ event: "result", result: { conversation_id: id, status: "SUCCESS", response: "OK",
    usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } } }),
].join("\n");

test("the conversation id comes from the stream, and only when its frames agree", () => {
  expect(agyConversationId(stream(ID))).toBe(ID);
  expect(agyConversationId(`${stream(ID)}\n${JSON.stringify({ event: "step_update", step_update: { conversation_id: "another" } })}`)).toBeNull();
  expect(agyConversationId('{"event":"result","result":{"status":"ERROR","conversation_id":""}}')).toBeNull();
  expect(agyConversationId(stream("../../etc"))).toBeNull();
  expect(agyConversationId("not json conversation_id")).toBeNull();
});

test("the served model is the one model every recorded request names", () => {
  expect(agyServedModel(homeWith("one", ["gemini-4-carbon"]), ID)).toBe("gemini-4-carbon");
  expect(agyServedModel(homeWith("same", ["gemini-4-neon", "gemini-4-neon"]), ID)).toBe("gemini-4-neon");
  // Two models, a request without a model, no request, no record: unknown.
  expect(agyServedModel(homeWith("two", ["gemini-4-neon", "gemini-4-carbon"]), ID)).toBeNull();
  expect(agyServedModel(homeWith("gap", ["gemini-4-neon", null]), ID)).toBeNull();
  expect(agyServedModel(homeWith("empty", []), ID)).toBeNull();
  expect(agyServedModel(homeWith("other", ["gemini-4-neon"], "another-id"), ID)).toBeNull();
  expect(agyServedModel(join(root, "absent"), ID)).toBeNull();
  expect(agyServedModel(undefined, ID)).toBeNull();
  expect(agyServedModel(homeWith("badid", ["gemini-4-neon"]), "../x")).toBeNull();
});

test("a linked conversation directory or database is not followed, and garbage is unknown", () => {
  const real = homeWith("real", ["gemini-4-neon"]);
  const linked = join(root, "linked");
  mkdirSync(join(linked, ".gemini", "antigravity-cli"), { recursive: true });
  symlinkSync(join(real, ".gemini", "antigravity-cli", "conversations"), join(linked, ".gemini", "antigravity-cli", "conversations"));
  expect(agyServedModel(linked, ID)).toBeNull();
  const file = join(root, "filelink"), conversations = join(file, ".gemini", "antigravity-cli", "conversations");
  mkdirSync(conversations, { recursive: true });
  symlinkSync(join(real, ".gemini", "antigravity-cli", "conversations", `${ID}.db`), join(conversations, `${ID}.db`));
  expect(agyServedModel(file, ID)).toBeNull();
  const garbage = join(root, "garbage"), dir = join(garbage, ".gemini", "antigravity-cli", "conversations");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${ID}.db`), "not a database");
  expect(agyServedModel(garbage, ID)).toBeNull();
});

test("a request that names or extends the served model matches; another model does not", () => {
  expect(agyModelMismatch("gemini-4-neon", "gemini-4-neon")).toBe(false);
  expect(agyModelMismatch("gemini-4-neon-high", "gemini-4-neon")).toBe(false);
  expect(agyModelMismatch("Gemini 4 Hydrogen (Low)", "gemini-4-hydrogen")).toBe(false);
  expect(agyModelMismatch("gemini-4-argon", "gemini-4-neon")).toBe(true);
  expect(agyModelMismatch("gemini-4-neon", "gemini-4-neon-preview")).toBe(false);
  expect(agyModelMismatch(undefined, "gemini-4-neon")).toBe(false);
  expect(agyModelMismatch("gemini-4-neon", null)).toBe(false);
});

test("review a34: a request that extends the served name with a word that is no effort level is another model", () => {
  for (const [requested, served] of [["gpt-4o-mini", "gpt-4o"], ["gemini-2.5-flash-lite", "gemini-2.5-flash"],
    ["claude-sonnet-4-5", "claude-sonnet-4"], ["gemini-4-neon-high-lite", "gemini-4-neon"], ["gemini-4-neon-high-high", "gemini-4-neon"]] as const) {
    expect(agyModelMismatch(requested, served)).toBe(true);
  }
  for (const effort of ["minimal", "low", "medium", "high", "xhigh", "max"]) {
    expect(agyModelMismatch(`gemini-4-neon-${effort}`, "gemini-4-neon")).toBe(false);
  }
  expect(agyModelMismatch("Gemini 4 Neon (High)", "gemini-4-neon")).toBe(false);
  // The served name's own effort word is not stripped: only the request carries one.
  expect(agyModelMismatch("gemini-4-neon", "gemini-4-neon-high")).toBe(true);
  // Through the adapter: the provider override's warning names both models.
  const home = homeWith("a34", ["gpt-4o"]);
  const raw = { stdout: stream(ID), stderr: "", exitCode: 0, success: true };
  const run = new AgyAdapter({ HOME: home, PATH: "" }).processRunResult(raw, { agent: "agy", prompt: "p", model: "gpt-4o-mini", resultJson: true });
  expect(run.stderr).toContain("served gpt-4o, not the requested model gpt-4o-mini");
});

test("a run reports the served model on the result and the envelope, and warns on another model", () => {
  const home = homeWith("run", ["gemini-4-neon"]);
  const adapter = new AgyAdapter({ HOME: home, PATH: "" });
  const raw = { stdout: stream(ID), stderr: "", exitCode: 0, success: true };
  const json = adapter.processRunResult(raw, { agent: "agy", prompt: "p", model: "gemini-4-neon-high", resultJson: true });
  expect(json.servedModel).toBe("gemini-4-neon");
  expect(JSON.parse(json.stdout).codemux.served_model).toBe("gemini-4-neon");
  expect(json.stderr).not.toContain("codemux: agy served");
  const plain = adapter.processRunResult(raw, { agent: "agy", prompt: "p" });
  expect(plain.servedModel).toBe("gemini-4-neon");
  expect(plain.stdout.trim()).toBe("OK");
  const other = adapter.processRunResult(raw, { agent: "agy", prompt: "p", model: "gemini-4-carbon", resultJson: true });
  expect(other.stderr).toContain("codemux: agy served gemini-4-neon, not the requested model gemini-4-carbon");
  // No record: the envelope keeps null, as before.
  const none = new AgyAdapter({ HOME: join(root, "absent"), PATH: "" }).processRunResult(raw, { agent: "agy", prompt: "p", resultJson: true });
  expect(JSON.parse(none.stdout).codemux.served_model).toBeNull();
});
