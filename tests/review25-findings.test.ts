/** Review 25: a Pi session turn whose last message did not end an answer
 * (src/session/pi-session.ts), an error event stream cut before its end
 * (src/provider-meter/proxy.ts), the backup of an unreadable
 * native-session file on a filesystem without links
 * (src/session/registry/native-ids.ts), and a streamed experiment
 * response with more than one choice (src/experiment-meter-capture.ts).
 * Fixture files and in-process senders only. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { settledChatResponse } from "../src/experiment-meter-capture.js";
import { ProviderMeter } from "../src/provider-meter/proxy.js";
import { parsePiResultEnvelope } from "../src/result-envelope/pi.js";
import { parsePiSessionTurn } from "../src/session/pi-session.js";
import { nativeIdsFileOps, readNativeSession, writeNativeSession } from "../src/session/registry/native-ids.js";
import { nativeIdsFile } from "./helpers/session-registry.js";

mkdirSync(join(import.meta.dir, "../scratch"), { recursive: true });
const root = realpathSync(mkdtempSync(join(import.meta.dir, "../scratch/review25-findings-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("review 25: a Pi session turn that did not end an answer", () => {
  const ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
  const wire = (message: Record<string, unknown>): string => [
    JSON.stringify({ type: "session", version: 3, id: ID, timestamp: "2026-11-09T00:00:00.000Z", cwd: "/repo" }),
    JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "partial" }],
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, model: "m", ...message } }),
  ].join("\n");

  test.each([["no stopReason", {}], ["a toolUse stopReason", { stopReason: "toolUse" }]])("%s fails the turn, as it fails a run", (_name, message) => {
    const run = parsePiResultEnvelope(wire(message));
    expect(run?.stopDefect).not.toBeNull();
    const turn = parsePiSessionTurn(wire(message), { knownSessionId: ID });
    expect(turn.errorText).toBe(`Pi printed ${run!.stopDefect}`);
  });

  test("a finished answer, an error stop and an aborted stop keep their verdicts", () => {
    expect(parsePiSessionTurn(wire({ stopReason: "stop" }), { knownSessionId: ID }).errorText).toBeNull();
    expect(parsePiSessionTurn(wire({ stopReason: "error", errorMessage: "refused" }), { knownSessionId: ID }).errorText).toBe("refused");
    const aborted = parsePiSessionTurn(wire({ stopReason: "aborted" }), { knownSessionId: ID });
    expect(aborted.stopReason).toBe("aborted");
    expect(aborted.errorText ?? "").not.toContain("Pi printed");
  });
});

describe("review 25: an error response whose event stream was cut", () => {
  const meters: ProviderMeter[] = [];
  afterEach(async () => { for (const made of meters.splice(0)) await made.finish(0); });
  const usageEvent = `data: ${JSON.stringify({ id: "x", model: "served", choices: [], usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 } })}\n\n`;

  async function record(body: string): Promise<Record<string, unknown>> {
    const meter = new ProviderMeter("http://endpoint.invalid/v1", { note: () => undefined },
      async () => new Response(body, { status: 429, headers: { "content-type": "text/event-stream" } }));
    meters.push(meter);
    const response = await fetch(`${meter.start()}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "asked", stream: true, messages: [{ role: "user", content: "hi" }] }) });
    expect(response.status).toBe(429);
    await response.text();
    return (await meter.finish()).records[0] as unknown as Record<string, unknown>;
  }

  test("usage stated before the cut is not a full report: the spend is unknown", async () => {
    expect(await record(usageEvent)).toMatchObject({ status: 429, complete: false });
  });

  test("the same usage in a stream that reaches its end is a full report", async () => {
    expect(await record(`${usageEvent}data: [DONE]\n\n`)).toMatchObject({ status: 429, complete: true });
  });
});

describe("review 25: the backup of an unreadable native-session file where a hard link fails", () => {
  let count = 0;
  const registry = (): string => { const directory = join(root, `native-${count += 1}`); mkdirSync(directory); return join(directory, "live-sessions.json"); };
  const backups = (path: string): string[] => readdirSync(dirname(path)).filter((name) => name.startsWith("session-native-ids.json.corrupt-"));
  const link = nativeIdsFileOps.link;
  afterEach(() => { nativeIdsFileOps.link = link; });
  const noLinks = (): void => { nativeIdsFileOps.link = () => { throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" }); }; };
  // More session ids than the file may hold: the write of the new file fails.
  const tooMany = new Set(Array.from({ length: 5000 }, (_, index) => `${"s".repeat(990)}-${index}`));

  test("the file is copied, so a failed write of its replacement leaves it under its name", () => {
    const path = registry();
    writeFileSync(nativeIdsFile(path), "{not json");
    noLinks();
    expect(writeNativeSession(path, "fresh", { cwd: "/work" }, tooMany)).toContain("would exceed");
    // Before the fix the file was renamed here and the name was left absent:
    // a moved session then read "never moved".
    expect(readFileSync(nativeIdsFile(path), "utf8")).toBe("{not json");
    expect(readNativeSession(path, "moved").ok).toBe(false);
  });

  test("a write that succeeds keeps the copy and lists the other sessions as unrecovered", () => {
    const path = registry();
    writeFileSync(nativeIdsFile(path), "{not json");
    noLinks();
    expect(writeNativeSession(path, "fresh", { cwd: "/work" }, new Set(["fresh", "moved"]))).toBeNull();
    expect(backups(path)).toHaveLength(1);
    expect(readFileSync(join(dirname(path), backups(path)[0]!), "utf8")).toBe("{not json");
    expect(readNativeSession(path, "moved").ok).toBe(false);
    expect(readNativeSession(path, "fresh")).toEqual({ ok: true, entry: { cwd: "/work" } });
  });

  test("a file too large to copy is renamed, and a failed write puts it back", () => {
    const path = registry();
    writeFileSync(nativeIdsFile(path), "{not json");
    // A sparse file past the copy bound (16 times the file limit of 4 MiB).
    truncateSync(nativeIdsFile(path), 64 * 1024 * 1024 + 1);
    noLinks();
    expect(writeNativeSession(path, "fresh", { cwd: "/work" }, tooMany)).toContain("would exceed");
    expect(existsSync(nativeIdsFile(path))).toBe(true);
    expect(backups(path)).toEqual([]);
    expect(readNativeSession(path, "moved").ok).toBe(false);
  });
});

describe("review 25: a streamed experiment response with more than one choice is not folded", () => {
  const stream = (events: unknown[]): string => `${events.map((event) => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\ndata: [DONE]\n\n`;
  const delta = (index: number, content: string, finish: string | null = null) => ({ index, delta: { content }, finish_reason: finish });

  test("one choice folds as before", () => {
    const settled = settledChatResponse(stream([{ id: "c", model: "m", choices: [delta(0, "a")] }, { choices: [delta(0, "b", "stop")] }]), "text/event-stream");
    expect((settled as { choices: Array<{ message: { content: string } }> }).choices[0]!.message.content).toBe("ab");
  });

  test("an event with two choices, or a choice with another index, yields no response", () => {
    expect(settledChatResponse(stream([{ id: "c", model: "m", choices: [delta(0, "a", "stop"), delta(1, "other", "stop")] }]), "text/event-stream")).toBeNull();
    expect(settledChatResponse(stream([{ id: "c", model: "m", choices: [delta(0, "a", "stop")] }, { choices: [delta(1, "other", "stop")] }]), "text/event-stream")).toBeNull();
    const call = { index: 1, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "write", arguments: "{}" } }] }, finish_reason: "tool_calls" };
    expect(settledChatResponse(stream([{ id: "c", model: "m", choices: [delta(0, "a", "stop")] }, { choices: [call] }]), "text/event-stream")).toBeNull();
  });
});
